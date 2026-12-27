/**
 * 에이전트 루프 통합 테스트 — 실제 Guard · ToolRegistry · Agent 를 쓰고 LLM 과 MCP 서버만 가짜로 바꾼다.
 * MVP 완료 기준: "[승인] 버튼을 누르기 전에는 절대 실행되지 않음"
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent, ApprovalRequest } from '../src/shared/types'
import { Agent, asksWhereToLook, endsWithUnfulfilledIntent, isRepeating, writesToolCallAsText, type AgentOptions } from '../src/main/agent'
import { AuditLog } from '../src/main/audit'
import { Guard, normalizeAllowedDirectories, type GuardPolicy } from '../src/main/guard'
import type { LlmChunk, LlmClient, LlmMessage } from '../src/main/llm'
import type { McpManager, McpTool } from '../src/main/mcpManager'
import { ToolRegistry, createBuiltinTools } from '../src/main/tools'

let root: string
let allowed: string
let outside: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-agent-')))
  allowed = path.join(root, 'allowed')
  outside = path.join(root, 'outside')
  fs.mkdirSync(allowed)
  fs.mkdirSync(outside)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

/** 미리 정해 둔 응답을 차례로 내놓는 가짜 LLM */
function scriptedLlm(turns: LlmChunk[][]): LlmClient & { seen: LlmMessage[][] } {
  let index = 0
  const seen: LlmMessage[][] = []
  return {
    seen,
    async *chat(messages, _tools, signal) {
      seen.push(messages.map((message) => ({ ...message })))
      for (const chunk of turns[Math.min(index++, turns.length - 1)]) {
        signal.throwIfAborted()
        yield chunk
      }
    },
    health: async () => ({ ok: true, modelAvailable: true, model: 'fake', baseUrl: 'http://localhost' }),
    describeError: (error) => String(error)
  }
}

interface Harness {
  agent: Agent
  guard: Guard
  events: AgentEvent[]
  approvals: ApprovalRequest[]
  executed: { name: string; args: Record<string, unknown> }[]
  trashed: string[]
  auditLines: () => Record<string, unknown>[]
  llm: ReturnType<typeof scriptedLlm>
}

function harness(
  turns: LlmChunk[][],
  onApproval?: (request: ApprovalRequest, guard: Guard) => void,
  maxToolIterations = 5,
  scopes: Partial<GuardPolicy> = {},
  extra: Partial<AgentOptions> = {}
): Harness {
  const guard = new Guard(
    {
      allowedDirectories: normalizeAllowedDirectories([allowed], root),
      requireApprovalFor: ['write_file', 'copy_file', 'move_file', 'delete_file', 'run_shell'],
      blockedCommands: ['rm -rf'],
      ...scopes
    },
    root
  )
  const executed: Harness['executed'] = []
  const trashed: string[] = []
  const mcpTools: McpTool[] = [
    { server: 'fake', name: 'directory_tree', description: '', inputSchema: {}, traits: { readOnly: true, destructive: false } },
    { server: 'fake', name: 'write_file', description: '', inputSchema: {}, traits: { readOnly: false, destructive: true } }
  ]
  const mcp = {
    start: async () => undefined,
    listTools: () => mcpTools,
    getTool: (name: string) => mcpTools.find((tool) => tool.name === name),
    callTool: async (name: string, args: Record<string, unknown>) => {
      executed.push({ name, args })
      if (name === 'write_file') fs.writeFileSync(String(args.path), String(args.content))
      return { text: name === 'directory_tree' ? 'size: 3' : 'ok', isError: false }
    }
  } as unknown as McpManager

  const tools = new ToolRegistry(
    guard,
    mcp,
    createBuiltinTools({
      platform: process.platform,
      allowedDirectories: [allowed],
      outputDirectories: scopes.outputDirectories,
      canRead: (target) => guard.canRead(target),
      trash: async (target) => void trashed.push(target)
    })
  )
  const auditPath = path.join(root, 'logs', 'audit.log')
  const events: AgentEvent[] = []
  const approvals: ApprovalRequest[] = []
  const llm = scriptedLlm(turns)
  const agent = new Agent({
    llm,
    tools,
    guard,
    audit: new AuditLog(auditPath),
    emit: (event) => events.push(event),
    requestApproval: (request) => {
      approvals.push(request)
      onApproval?.(request, guard)
    },
    systemPrompt: () => 'system',
    maxToolIterations,
    historyCharBudget: 10_000,
    home: root,
    ...extra
  })
  const auditLines = (): Record<string, unknown>[] =>
    fs.existsSync(auditPath)
      ? fs.readFileSync(auditPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
  return { agent, guard, events, approvals, executed, trashed, auditLines, llm }
}

const call = (name: string, args: Record<string, unknown>): LlmChunk => ({ toolCalls: [{ name, arguments: args }] })
const until = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
  expect(condition()).toBe(true)
}

describe('에이전트 HITL 플로우', () => {
  it('쓰기 작업은 승인 전까지 실행되지 않고, 승인하면 실행된다', async () => {
    const target = path.join(allowed, 'memo.txt')
    const h = harness([[call('write_file', { path: 'memo.txt', content: '안녕' })], [{ content: '메모를 만들었어요.' }]])

    const running = h.agent.run('메모 만들어줘')
    await until(() => h.approvals.length === 1)

    // 승인 카드가 떠 있는 동안: 아무것도 실행되지 않았다
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.executed).toEqual([])
    expect(fs.existsSync(target)).toBe(false)
    expect(h.approvals[0]).toMatchObject({ tool: 'write_file', title: '파일 쓰기' })
    expect(h.events.some((event) => event.type === 'tool-start' && event.status === 'awaiting')).toBe(true)

    h.guard.respond(h.approvals[0].requestId, true)
    await running

    expect(h.executed).toEqual([{ name: 'write_file', args: { path: target, content: '안녕' } }])
    expect(fs.readFileSync(target, 'utf8')).toBe('안녕')
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
    expect(h.auditLines()).toMatchObject([{ tool: 'write_file', decision: 'approved', outcome: 'ok' }])
  })

  it('거절하면 실행하지 않고, 모델에게 거절 사실을 알린다', async () => {
    const h = harness(
      [[call('write_file', { path: 'memo.txt', content: 'x' })], [{ content: '알겠어요, 만들지 않을게요.' }]],
      (request, guard) => guard.respond(request.requestId, false)
    )
    await h.agent.run('메모 만들어줘')

    expect(h.executed).toEqual([])
    expect(fs.existsSync(path.join(allowed, 'memo.txt'))).toBe(false)
    expect(h.events.some((event) => event.type === 'tool-end' && event.status === 'denied')).toBe(true)
    const toolMessage = h.llm.seen[1].find((message) => message.role === 'tool')
    expect(toolMessage?.content).toContain('[거절됨]')
    expect(h.auditLines()).toMatchObject([{ tool: 'write_file', decision: 'denied', outcome: 'not-run' }])
  })

  it('허용 폴더 밖 경로는 승인 요청 없이 바로 차단한다', async () => {
    const h = harness([[call('write_file', { path: path.join(outside, 'x.txt'), content: 'x' })], [{ content: '할 수 없어요.' }]])
    await h.agent.run('밖에 써줘')

    expect(h.approvals).toEqual([])
    expect(h.executed).toEqual([])
    expect(fs.existsSync(path.join(outside, 'x.txt'))).toBe(false)
    expect(h.events.some((event) => event.type === 'tool-end' && event.status === 'blocked')).toBe(true)
    expect(h.llm.seen[1].find((message) => message.role === 'tool')?.content).toContain('[차단됨]')
    expect(h.auditLines()).toMatchObject([{ decision: 'blocked', outcome: 'not-run' }])
  })

  it('읽기 전용 도구는 승인 없이 실행되고 감사 로그에 남는다', async () => {
    const h = harness([[call('directory_tree', { path: '.' })], [{ content: '3바이트예요.' }]])
    await h.agent.run('얼마나 커?')

    expect(h.approvals).toEqual([])
    expect(h.executed).toEqual([{ name: 'directory_tree', args: { path: allowed } }])
    expect(h.auditLines()).toMatchObject([{ tool: 'directory_tree', decision: 'auto', outcome: 'ok' }])
    const statuses = h.events.filter((event) => event.type === 'status').map((event) => (event as { text: string }).text)
    expect(statuses).toContain('allowed 폴더 구조 살펴보는 중...')
  })

  it('폴더 살펴보기는 내장 도구가 맡아, 날짜와 함께 최신순으로 돌려준다', async () => {
    fs.writeFileSync(path.join(allowed, 'a.txt'), 'abc')
    const h = harness([[call('list_directory', { path: '.', days: 1 })], [{ content: 'a.txt 가 있어요.' }]])
    await h.agent.run('오늘 받은 파일 뭐 있어?')

    expect(h.approvals).toEqual([])
    expect(h.executed).toEqual([]) // MCP 서버로 가지 않는다
    expect(h.auditLines()).toMatchObject([{ tool: 'list_directory', decision: 'auto', outcome: 'ok', args: { path: allowed, days: 1 } }])
    const result = h.llm.seen[1].find((message) => message.role === 'tool')?.content ?? ''
    expect(result).toContain('받거나 바뀐 항목: 1개')
    expect(result).toMatch(/\[FILE\] a\.txt {2}\(3B, 오늘 \d\d:\d\d\)/)
    const statuses = h.events.filter((event) => event.type === 'status').map((event) => (event as { text: string }).text)
    expect(statuses).toContain('allowed 폴더에서 오늘 파일 찾는 중...')
  })

  it('삭제는 승인 후 휴지통으로 보낸다', async () => {
    const target = path.join(allowed, 'old.txt')
    fs.writeFileSync(target, 'old')
    const h = harness([[call('delete_file', { path: 'old.txt' })], [{ content: '휴지통으로 보냈어요.' }]], (request, guard) =>
      guard.respond(request.requestId, true)
    )
    await h.agent.run('old.txt 지워줘')

    expect(h.approvals[0]).toMatchObject({ tool: 'delete_file', kind: 'delete' })
    expect(h.trashed).toEqual([target])
  })

  it('폴더 정리는 한 번의 승인으로 여러 파일을 옮기고, 승인 전에는 아무것도 옮기지 않는다', async () => {
    for (const name of ['a.jpg', 'b.png', 'report.pdf', 'keep.exe']) fs.writeFileSync(path.join(allowed, name), name)
    fs.mkdirSync(path.join(allowed, '문서'))
    fs.writeFileSync(path.join(allowed, '문서', 'report.pdf'), '먼저 있던 파일')
    const h = harness([
      [call('organize_files', { path: '.', rules: [{ folder: '사진', pattern: '*.jpg, *.png' }, { folder: '문서', pattern: '*.pdf' }] })],
      [{ content: '정리했어요.' }]
    ])

    const running = h.agent.run('종류별로 정리해줘')
    await until(() => h.approvals.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fs.existsSync(path.join(allowed, 'a.jpg'))).toBe(true)
    expect(fs.existsSync(path.join(allowed, '사진'))).toBe(false)
    const card = h.approvals[0]
    expect(card).toMatchObject({ tool: 'organize_files', title: '폴더 정리', kind: 'move' })
    expect(card.summary).toContain('파일 3개를 2개 폴더로')
    expect(JSON.stringify(card.details)).toContain('사진 ← 2개')

    h.guard.respond(card.requestId, true)
    await running

    expect(fs.readdirSync(path.join(allowed, '사진')).sort()).toEqual(['a.jpg', 'b.png'])
    expect(fs.existsSync(path.join(allowed, 'a.jpg'))).toBe(false)
    // 같은 이름이 이미 있으면 덮어쓰지 않는다
    expect(fs.readFileSync(path.join(allowed, '문서', 'report.pdf'), 'utf8')).toBe('먼저 있던 파일')
    expect(fs.existsSync(path.join(allowed, 'report.pdf'))).toBe(true)
    // 규칙에 없는 파일은 그대로
    expect(fs.existsSync(path.join(allowed, 'keep.exe'))).toBe(true)

    const result = h.llm.seen[1].find((message) => message.role === 'tool')?.content ?? ''
    expect(result).toContain('파일 2개를 옮겼습니다')
    expect(result).toContain('이미 있어서 건너뜀 1개: report.pdf')
    expect(result).toContain('그대로 둔 파일 1개: keep.exe')
    const [entry] = h.auditLines() as { tool: string; decision: string; outcome: string; args: { moves: unknown[] } }[]
    expect(entry).toMatchObject({ tool: 'organize_files', decision: 'approved', outcome: 'ok' })
    expect(entry.args.moves).toHaveLength(3)
  })

  it('폴더 정리를 거절하면 아무것도 옮기지 않는다', async () => {
    fs.writeFileSync(path.join(allowed, 'a.jpg'), 'a')
    const h = harness(
      [[call('organize_files', { path: '.', rules: [{ folder: '사진', pattern: '*.jpg' }] })], [{ content: '알겠어요.' }]],
      (request, guard) => guard.respond(request.requestId, false)
    )
    await h.agent.run('정리해줘')
    expect(fs.existsSync(path.join(allowed, 'a.jpg'))).toBe(true)
    expect(fs.existsSync(path.join(allowed, '사진'))).toBe(false)
    expect(h.auditLines()).toMatchObject([{ tool: 'organize_files', decision: 'denied', outcome: 'not-run' }])
  })

  it('승인을 기다리는 중에 멈추면 실행하지 않고 끝난다', async () => {
    const h = harness([[call('write_file', { path: 'memo.txt', content: 'x' })]])
    const running = h.agent.run('메모 만들어줘')
    await until(() => h.approvals.length === 1)
    h.agent.abort()
    await running

    expect(h.executed).toEqual([])
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'aborted' })
    expect(h.agent.busy).toBe(false)
    expect(h.guard.pendingApprovals).toBe(0)
  })

  it('없는 도구를 부르면 실행하지 않고 오류를 돌려준다', async () => {
    const h = harness([[call('format_disk', { drive: 'C:' })], [{ content: '그런 도구는 없네요.' }]])
    await h.agent.run('포맷해줘')
    expect(h.executed).toEqual([])
    expect(h.llm.seen[1].find((message) => message.role === 'tool')?.content).toContain('[오류]')
  })

  it('도구 호출이 끝없이 이어지면 한도에서 멈춘다', async () => {
    const h = harness([[call('directory_tree', { path: '.' })]], undefined, 3)
    await h.agent.run('계속 봐줘')
    expect(h.executed).toHaveLength(3)
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'max-iterations' })
  })

  it('답변을 낱말 단위로 스트리밍한다 (쓰고 있는 낱말은 문장 끝인지 볼 때까지 잠깐 붙든다)', async () => {
    const h = harness([[{ content: '안녕' }, { content: '하세요! 무엇' }, { content: '을 ' }, { content: '도와드릴까요?' }]])
    await h.agent.run('안녕')
    const tokens = h.events.filter((event) => event.type === 'token').map((event) => (event as { text: string }).text)
    expect(tokens).toEqual(['안녕하세요! ', '무엇을 ', '도와드릴까요?'])
    expect(h.events.filter((event) => event.type === 'assistant-start')).toHaveLength(1)
  })
})

describe('존댓말 지키기', () => {
  const shown = (h: Harness): string =>
    h.events
      .filter((event) => event.type === 'token')
      .map((event) => (event as { text: string }).text)
      .join('')

  it('모델이 반말로 답해도 화면과 대화 기록에는 존댓말로 남는다', async () => {
    const h = harness([[{ content: '알았' }, { content: '어. 이제부터 친근하게 대화' }, { content: '할게. 어떤 도움이 필요해?' }], [{ content: '네.' }]])
    await h.agent.run('반말로 해')
    expect(shown(h)).toBe('알았어요. 이제부터 친근하게 대화할게요. 어떤 도움이 필요해요?')

    // 다음 턴에 모델이 보는 자기 답도 존댓말이다 (반말이 남아 있으면 그 말투를 따라 한다)
    await h.agent.run('고마워')
    const seen = h.llm.seen[1].find((message) => message.role === 'assistant')
    expect(seen?.content).toBe('알았어요. 이제부터 친근하게 대화할게요. 어떤 도움이 필요해요?')
  })

  it('도구 결과(파일 내용)를 그대로 옮긴 문장은 고치지 않는다', async () => {
    const note = path.join(allowed, 'diary.txt')
    fs.writeFileSync(note, '오늘은 비가 왔다.\n내일 다시 한다.\n')
    const h = harness([
      [call('read_text_file', { path: note })],
      [{ content: '일기에는 이렇게 적혀 있어.\n\n오늘은 비가 왔다.\n내일 다시 한다.\n\n더 볼 게 있으면 알려줘.' }]
    ])
    await h.agent.run('일기 읽어줘')
    expect(shown(h)).toBe('일기에는 이렇게 적혀 있어요.\n\n오늘은 비가 왔다.\n내일 다시 한다.\n\n더 볼 게 있으면 알려줘요.')
  })

  it('본문에 적힌 도구 호출(<tool_call>)의 인자는 건드리지 않는다', async () => {
    const target = path.join(allowed, 'casual.txt')
    const inline = `<tool_call>{"name": "write_file", "arguments": {"path": ${JSON.stringify(target)}, "content": "내일 다시 할게."}}</tool_call>`
    const h = harness([[{ content: inline }], [{ content: '저장했어요.' }]], (request, guard) => guard.respond(request.requestId, true))
    await h.agent.run('메모 저장해')
    expect(h.executed).toEqual([{ name: 'write_file', args: { path: target, content: '내일 다시 할게.' } }])
  })
})

describe('읽기는 어디서든, 새 파일은 작업 폴더에만', () => {
  let workspace: string
  const scopes = (): Partial<GuardPolicy> => ({ outputDirectories: [workspace], readEverywhere: true, readBlocked: [] })

  beforeEach(() => {
    workspace = path.join(allowed, 'workspace')
    fs.mkdirSync(workspace)
    fs.writeFileSync(path.join(outside, 'notes.txt'), '장보기\n운동\n')
  })

  it('허용 폴더 밖의 파일을 승인 없이 읽고, 그 내용으로 작업 폴더에 새 파일을 만든다', async () => {
    const summary = path.join(workspace, 'summary.txt')
    const h = harness(
      [
        [call('read_text_file', { path: path.join(outside, 'notes.txt') })],
        [call('write_file', { path: summary, content: '할 일 2개' })],
        [{ content: '요약을 저장했어요.' }]
      ],
      (request, guard) => guard.respond(request.requestId, true),
      5,
      scopes()
    )
    await h.agent.run('밖에 있는 notes.txt 를 읽고 요약을 저장해줘')

    // 읽기는 승인 없이, 내장 도구로 (MCP 서버는 허용 폴더 밖을 열어 주지 않는다)
    const read = h.llm.seen[1].find((message) => message.role === 'tool')?.content ?? ''
    expect(read).toContain('장보기')
    expect(h.approvals.map((request) => request.tool)).toEqual(['write_file'])
    expect(h.executed).toEqual([{ name: 'write_file', args: { path: summary, content: '할 일 2개' } }])
    expect(fs.readFileSync(summary, 'utf8')).toBe('할 일 2개')
    expect(h.auditLines()).toMatchObject([
      { tool: 'read_text_file', decision: 'auto', outcome: 'ok' },
      { tool: 'write_file', decision: 'approved', outcome: 'ok' }
    ])
  })

  it('읽기와 쓰기를 한꺼번에 부르면, 쓰기는 읽은 결과를 본 다음으로 미룬다', async () => {
    const summary = path.join(workspace, 'summary.txt')
    const h = harness(
      [
        // 읽기도 전에 지어낸 내용으로 쓰려는 호출이 같은 응답에 함께 온다
        [
          { toolCalls: [{ name: 'read_text_file', arguments: { path: path.join(outside, 'notes.txt') } }] },
          { toolCalls: [{ name: 'write_file', arguments: { path: summary, content: '지어낸 요약' } }] }
        ],
        [call('write_file', { path: summary, content: '장보기, 운동' })],
        [{ content: '저장했어요.' }]
      ],
      (request, guard) => guard.respond(request.requestId, true),
      5,
      scopes()
    )
    await h.agent.run('notes.txt 요약해서 저장해줘')

    // 지어낸 내용은 승인 카드로도 가지 않았고, 쓰이지도 않았다
    expect(h.approvals).toHaveLength(1)
    expect(h.executed).toEqual([{ name: 'write_file', args: { path: summary, content: '장보기, 운동' } }])
    expect(fs.readFileSync(summary, 'utf8')).toBe('장보기, 운동')
    const second = h.llm.seen[1].filter((message) => message.role === 'tool').map((message) => message.content)
    expect(second[0]).toContain('장보기')
    expect(second[1]).toContain('[보류]')
    expect(h.auditLines().map((line) => line.tool)).toEqual(['read_text_file', 'write_file'])
  })

  it('미뤄 둔 쓰기를 다시 부르지 않고 "저장했다"며 끝내려 하면, 한 번 더 시킨다', async () => {
    const summary = path.join(workspace, 'summary.txt')
    const together: LlmChunk[] = [
      { toolCalls: [{ name: 'read_text_file', arguments: { path: path.join(outside, 'notes.txt') } }] },
      { toolCalls: [{ name: 'write_file', arguments: { path: summary, content: '지어낸 요약' } }] }
    ]
    const h = harness(
      [together, [{ content: '요약 파일을 만들었습니다.' }], [call('write_file', { path: summary, content: '장보기, 운동' })], [{ content: '저장했어요.' }]],
      (request, guard) => guard.respond(request.requestId, true),
      5,
      scopes()
    )
    await h.agent.run('notes.txt 요약해서 저장해줘')

    // 하지도 않은 일을 했다는 답으로 끝나지 않고, 실제로 쓰였다
    expect(h.llm.seen).toHaveLength(4)
    expect(h.llm.seen[2].at(-1)).toMatchObject({ role: 'user' })
    expect(h.llm.seen[2].at(-1)?.content).toContain('[보류]된 도구')
    expect(fs.readFileSync(summary, 'utf8')).toBe('장보기, 운동')

    // 떠밀어도 부르지 않으면 한 번으로 그친다. 사용자에게 되묻는 답이면 떠밀지 않는다.
    const stubborn = harness([together, [{ content: '요약 파일을 만들었습니다.' }]], undefined, 5, scopes())
    await stubborn.agent.run('notes.txt 요약해서 저장해줘')
    expect(stubborn.llm.seen).toHaveLength(3)
    expect(stubborn.executed).toEqual([])
    const asking = harness([together, [{ content: '어떤 이름으로 저장할까요?' }]], undefined, 5, scopes())
    await asking.agent.run('notes.txt 요약해서 저장해줘')
    expect(asking.llm.seen).toHaveLength(2)
  })

  it('읽기 없이 쓰기만 여러 개면 미루지 않고 차례로 실행한다', async () => {
    const h = harness(
      [
        [
          { toolCalls: [{ name: 'write_file', arguments: { path: path.join(workspace, 'a.txt'), content: 'a' } }] },
          { toolCalls: [{ name: 'write_file', arguments: { path: path.join(workspace, 'b.txt'), content: 'b' } }] }
        ],
        [{ content: '두 개 만들었어요.' }]
      ],
      (request, guard) => guard.respond(request.requestId, true),
      5,
      scopes()
    )
    await h.agent.run('a, b 만들어줘')
    expect(h.executed.map((item) => path.basename(String(item.args.path)))).toEqual(['a.txt', 'b.txt'])
  })

  it('작업 폴더 밖에 파일을 만들려 하면 승인도 묻지 않고 막고, 어디에 만들 수 있는지 알려 준다', async () => {
    for (const target of [path.join(outside, 'new.txt'), path.join(allowed, 'new.txt')]) {
      const h = harness([[call('write_file', { path: target, content: 'x' })], [{ content: '거기에는 만들 수 없어요.' }]], undefined, 5, scopes())
      await h.agent.run('여기에 만들어줘')
      expect(h.approvals).toEqual([])
      expect(h.executed).toEqual([])
      expect(fs.existsSync(target)).toBe(false)
      const told = h.llm.seen[1].find((message) => message.role === 'tool')?.content ?? ''
      expect(told).toContain('[차단됨]')
      expect(told).toContain(workspace)
    }
  })

  it('밖의 파일을 작업 폴더로 복사해 올 수 있고(승인 후), 밖의 파일은 옮기거나 지울 수 없다', async () => {
    const source = path.join(outside, 'notes.txt')
    const h = harness(
      [
        [call('copy_file', { source, destination: workspace })],
        [call('move_file', { source, destination: path.join(workspace, 'moved.txt') })],
        [call('delete_file', { path: source })],
        [{ content: '복사만 했어요.' }]
      ],
      (request, guard) => guard.respond(request.requestId, true),
      5,
      scopes()
    )
    await h.agent.run('notes.txt 가져와줘')

    expect(fs.readFileSync(path.join(workspace, 'notes.txt'), 'utf8')).toBe('장보기\n운동\n')
    expect(fs.existsSync(source)).toBe(true)
    expect(h.trashed).toEqual([])
    expect(h.auditLines()).toMatchObject([
      { tool: 'copy_file', decision: 'approved', outcome: 'ok' },
      { tool: 'move_file', decision: 'blocked', outcome: 'not-run' },
      { tool: 'delete_file', decision: 'blocked', outcome: 'not-run' }
    ])
  })
})

describe('말만 하고 멈춘 모델 떠밀기', () => {
  it('다음 단계를 예고만 한 답변을 알아본다', () => {
    for (const text of [
      '다음으로 notes.txt 를 텍스트 폴더로 이동시켜보겠습니다.',
      '먼저 폴더를 살펴볼게요',
      '파일을 옮길게요!',
      '이제 폴더를 만듭니다:',
      '정리를 시작합니다.\n\n먼저 다운로드 폴더를 확인하겠습니다.',
      // 기다리라고 하고 끝낸 답 (gemma4:e4b 가 Mac 에서 실제로 한 답 — 도구는 부르지 않았다)
      "네, 대장님. 다운로드 폴더에 있는 '견적서_최종.pdf' 파일을 AI_Workspace 폴더로 복사해 드릴게요. 잠시만 기다려 주세요.",
      '대장님, 내일 날씨를 확인해 드릴게요. 잠시만 기다려 주세요.',
      '대장님, 어떤 폴더에서 찾으면 될까요? 폴더를 말씀해주시지 않아서 홈 폴더 전체에서 "대학교"가 들어간 파일을 찾아보겠습니다. 잠시만 기다려 주세요.',
      '바로 찾아볼게요. 조금만 기다려 주시겠어요? 😊',
      '확인 중입니다. 잠깐만 기다려주세요!'
    ]) {
      expect(endsWithUnfulfilledIntent(text), text).toBe(true)
    }
    for (const text of [
      '',
      '다운로드 폴더에 파일이 3개 있어요.',
      '그 폴더를 확인해볼까요?',
      '알겠습니다.',
      '알겠어요, 만들지 않을게요.',
      '파일을 모두 옮겼습니다.',
      '확인하겠습니다. 어느 폴더를 볼까요?',
      '어느 지역인지 알려주시면 감사하겠습니다.',
      '그 파일이 어디 있는지는 모르겠어요.',
      '안녕하세요! 정리하고 싶은 폴더가 있으신가요? 제가 도와드릴게요!',
      '필요한 작업이 있으시면 편하게 말씀해 주세요. 제가 바로 처리해 드릴게요.',
      '폴더 이름을 알려 주시면 정리해 드릴게요.',
      '언제든 불러 주세요. 기다리고 있겠습니다.',
      '받는 분의 주소를 알려 주시길 부탁드리겠습니다.'
    ]) {
      expect(endsWithUnfulfilledIntent(text), text).toBe(false)
    }
  })

  it('도구 호출을 글로만 적고 끝내면 실제로 부르도록 한 번 더 시킨다', async () => {
    const target = path.join(allowed, '할일.txt')
    const prose = `먼저 파일을 만듭니다:\n\n\`\`\`powershell\nwrite_file {"path": ${JSON.stringify(target)}, "content": "1. 운동하기"}\n\`\`\`\n\n이제 작업이 모두 완료되었습니다.`
    const h = harness([[{ content: prose }], [call('write_file', { path: target, content: '1. 운동하기' })], [{ content: '만들었어요.' }]], (request, guard) =>
      guard.respond(request.requestId, true)
    )
    await h.agent.run('할일.txt 만들어줘')
    expect(fs.readFileSync(target, 'utf8')).toBe('1. 운동하기')
    expect(h.llm.seen[1].at(-1)?.content).toContain('글로 적은 도구 호출은 실행되지 않았습니다')
  })

  it('도구 호출을 글로 적은 꼴 가려내기', () => {
    const names = ['write_file', 'create_directory', 'list_directory']
    for (const text of [
      'write_file {"path": "C:\\a.txt", "content": "x"}',
      '```\ncreate_directory({"path": "x"})\n```',
      '- write_file: {"path": "x"}',
      '먼저 list_directory { "path": "x" } 를 부릅니다',
      // 명령처럼 적은 꼴 (qwen2.5:7b 의 실제 출력)
      '먼저 폴더를 만듭니다:\n\n```powershell\ncreate_directory "C:\\Users\\me\\새해 계획"\n```',
      '-write_file C:\\Users\\me\\할일.txt {"content": "x"}',
      '  list_directory ~/Downloads'
    ]) {
      expect(writesToolCallAsText(text, names), text).toBe(true)
    }
    for (const text of ['write_file 도구로 파일을 만들었어요.', '- write_file: 파일을 쓰는 도구', '설정은 {"path": "x"} 입니다.', 'my_write_file {"path": "x"}', '파일을 만들었습니다.', '']) {
      expect(writesToolCallAsText(text, names), text).toBe(false)
    }
    expect(writesToolCallAsText('write_file {"path": "x"}', [])).toBe(false)
  })

  it('예고만 하고 도구를 부르지 않으면 이어서 하도록 한 번 더 시킨다', async () => {
    const h = harness([[{ content: '파일 정보를 확인하겠습니다.' }], [call('directory_tree', { path: '.' })], [{ content: '3바이트예요.' }]])
    await h.agent.run('얼마나 커?')

    expect(h.executed).toEqual([{ name: 'directory_tree', args: { path: allowed } }])
    expect(h.llm.seen).toHaveLength(3)
    expect(h.llm.seen[1].at(-1)).toMatchObject({ role: 'user' })
    expect(h.llm.seen[1].at(-1)?.content).toContain('도구로 실행')
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('기다리라고 하고 멈추면 이어서 하도록 한 번 더 시킨다', async () => {
    const h = harness([[{ content: '폴더 크기를 확인해 드릴게요. 잠시만 기다려 주세요.' }], [call('directory_tree', { path: '.' })], [{ content: '3바이트예요.' }]])
    await h.agent.run('얼마나 커?')
    expect(h.executed).toEqual([{ name: 'directory_tree', args: { path: allowed } }])
    expect(h.llm.seen[1].at(-1)?.content).toContain('도구로 실행')
  })

  it('도구 결과를 받고 아무 말도 하지 않으면, 결과를 말하도록 한 번 떠민다', async () => {
    const h = harness([[{ content: '확인해 드릴게요.' }, call('directory_tree', { path: '.' })], [{ content: '' }], [{ content: '3바이트예요.' }]])
    await h.agent.run('얼마나 커?')
    expect(h.llm.seen).toHaveLength(3)
    expect(h.llm.seen[2].at(-1)).toMatchObject({ role: 'user' })
    expect(h.llm.seen[2].at(-1)?.content).toContain('아무 말도 하지 않았습니다')
    expect(h.events.filter((event) => event.type === 'token').map((event) => (event.type === 'token' ? event.text : '')).join('')).toContain('3바이트예요.')

    // 한 번만 떠민다. 도구를 쓰지 않은 빈 답은 떠밀지 않는다
    const silent = harness([[call('directory_tree', { path: '.' })], [{ content: '' }]])
    await silent.agent.run('얼마나 커?')
    expect(silent.llm.seen).toHaveLength(3)
    const empty = harness([[{ content: '' }]])
    await empty.agent.run('안녕')
    expect(empty.llm.seen).toHaveLength(1)
  })

  it('어느 폴더에서 찾을지 되묻는 말 가려내기 (gemma4:e4b 가 Mac 에서 실제로 한 답)', () => {
    for (const text of [
      "대장님, '대학교'가 포함된 파일을 찾아드릴게요. 어떤 폴더에서 찾으면 될까요? 혹시 지정해주시는 폴더가 없으시면 홈 폴더 전체에서 검색하겠습니다.",
      "대장님, '대학교'가 포함된 파일을 찾으려면 어떤 폴더에서 검색을 시작할까요? 혹시 특정 폴더를 말씀해주시지 않으면 홈 폴더 전체에서 찾아보겠습니다.",
      '대장님, 성적증명서 파일을 찾아 드릴게요. 어떤 폴더에서 찾으면 될까요? 혹시 특정 이름이나 파일 형식이 있으신가요?',
      '대장님, 성적증명서 파일을 찾으려면 어떤 폴더에서 찾아야 할지 알려주시겠어요? 아니면 홈 폴더 전체에서 찾아 드릴까요?',
      '대장님, 성적증명서 파일을 찾으시려면 어떤 폴더에서 찾아드릴까요? 혹시 특정 이름이나 파일 종류를 알고 계시면 알려주세요. 😊',
      '어느 폴더에서 찾을까요?',
      "먼저 회의록 파일의 내용을 읽어와야 합니다. 어떤 경로에 '회의록_12월.txt' 파일이 있는지 알려주시겠어요?",
      '어디에서 찾아볼까요?',
      '그 파일이 어디에 있는지 알려 주시겠어요?',
      // "○○ 폴더 찾아줘" 에 한 답
      "대장님, '취준'이라는 이름의 폴더를 찾으시는군요. 혹시 찾으시는 폴더가 바탕화면, 문서, 사진, 음악, 동영상 폴더 중 어디에 있을지 짐작이 가시나요? 만약 특정 폴더를 말씀해주시지 않으면 홈 폴더(`/Users/me`) 전체에서 검색을 시도해 볼게요.",
      "대장님, '감자 프로젝트' 폴더를 찾아 드릴게요. 혹시 이 폴더가 어디에 있는지 기억하시나요? 말씀해주시지 않으면 홈 폴더 전체에서 검색해 보겠습니다.",
      "대장님, '기사 기출문제'가 들어있는 폴더를 찾아 드릴게요. 혹시 찾으시는 파일이나 폴더 이름에 포함된 다른 단어가 있으신가요? 없다면 홈 폴더 전체에서 검색을 시작할게요.",
      '혹시 대략적인 위치를 알고 계신가요? 모르신다면 홈 폴더 전체에서 검색해 보겠습니다.',
      '대장님, 코딩 테스트 폴더를 찾아드릴게요. 어떤 이름으로 되어 있는지 알려주시거나, 혹시 찾으시는 폴더가 바탕화면이나 문서 폴더 근처에 있을까요? 아니면 그냥 전체에서 검색해 드릴까요?'
    ]) {
      expect(asksWhereToLook(text), text).toBe(true)
    }
    for (const text of [
      '어떤 폴더를 정리할까요?',
      '어느 폴더에 저장할까요?',
      '어떤 파일을 찾으시나요? 어느 폴더에서 찾을까요?',
      '파일 이름을 알려 주시면 어느 폴더에 있는지 찾아볼게요.',
      '어떤 폴더에서도 찾을 수 없었어요.',
      '다운로드 폴더에서 5개를 찾았어요. 더 찾아볼까요?',
      '홈 폴더 전체에서 찾아봤지만 없었어요.',
      '파일이 어디에 있는지 알고 있어요. 다운로드 폴더에 있습니다.',
      '어느 지역의 날씨가 궁금하신가요?',
      ''
    ]) {
      expect(asksWhereToLook(text), text).toBe(false)
    }
  })

  it('폴더를 말하지 않은 파일 찾기에 어느 폴더인지 되물으면, 홈 폴더 아래 전체에서 찾게 떠민다', async () => {
    fs.mkdirSync(path.join(allowed, '서류'))
    fs.writeFileSync(path.join(allowed, '서류', '강원대학교_입학원서.pdf'), 'x')
    fs.writeFileSync(path.join(allowed, '(붙임) 강원대학교 장학금 안내.hwp'), 'x')
    fs.writeFileSync(path.join(allowed, '고등학교 생활기록부.pdf'), 'x')
    const question = "대장님, '대학교'가 포함된 파일을 찾아드릴게요. 어떤 폴더에서 찾으면 될까요?"
    const script = (): LlmChunk[][] => [[{ content: question }], [call('search_files', { path: allowed, pattern: '대학교*' })], [{ content: '두 개를 찾았어요.' }]]
    const h = harness(script(), undefined, 5, {}, { searchRoot: allowed })
    await h.agent.run('대학교가 포함된 파일 찾아줘')
    expect(h.llm.seen).toHaveLength(3)
    expect(h.llm.seen[1].at(-1)?.content).toContain('search_files')
    expect(h.llm.seen[1].at(-1)?.content).toContain(allowed)
    // 되물은 말은 화면에서 걷어 낸다
    expect(h.events.filter((event) => event.type === 'assistant-replace')).toMatchObject([{ text: '' }])
    // "대학교*" 로 찾아도 이름 가운데에 든 것을 하위 폴더까지 찾는다
    const found = h.llm.seen[2].at(-1)?.content ?? ''
    expect(found).toContain('강원대학교_입학원서.pdf')
    expect(found).toContain('(붙임) 강원대학교 장학금 안내.hwp')
    expect(found).not.toContain('고등학교')

    // 찾기 시작할 곳을 모르면(허용 폴더만 읽는 설정) 되묻는 답을 그대로 둔다
    const scoped = harness(script())
    await scoped.agent.run('대학교가 포함된 파일 찾아줘')
    expect(scoped.llm.seen).toHaveLength(1)

    // 이미 찾아본 뒤에 묻는 것은 그대로 둔다
    const searched = harness([[call('search_files', { path: allowed, pattern: '졸업증명서' })], [{ content: '찾지 못했어요. 어느 폴더에서 더 찾아볼까요?' }]], undefined, 5, {}, { searchRoot: allowed })
    await searched.agent.run('졸업증명서 찾아줘')
    expect(searched.llm.seen).toHaveLength(2)
  })

  it('사용자에게 되묻는 답변은 그대로 끝낸다', async () => {
    const h = harness([[{ content: '그 폴더를 확인해볼까요?' }]])
    await h.agent.run('받은 파일 어디 있어?')
    expect(h.llm.seen).toHaveLength(1)
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('떠밀어도 계속 말만 하면 두 번까지만 시도하고 끝낸다', async () => {
    const h = harness([[{ content: '이제 옮기겠습니다.' }]], undefined, 10)
    await h.agent.run('정리해줘')
    expect(h.llm.seen).toHaveLength(3)
    expect(h.executed).toEqual([])
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })
})

describe('끝나지 않는 답변 끊기', () => {
  it('같은 내용을 되풀이하는 출력을 알아본다', () => {
    const block = '다운로드 폴더에는 report.pdf, photo1.jpg, notes.txt 파일이 있습니다. 필요한 것이 있으면 말씀해 주세요.\n'
    expect(isRepeating(block.repeat(40))).toBe(true)
    // 긴 공통 경로로 시작하는 서로 다른 줄은 반복이 아니다
    const listing = Array.from({ length: 60 }, (_, i) => `- C:\\Users\\me\\AppData\\Local\\Temp\\some\\very\\long\\folder\\name\\file-${i}.txt`).join('\n')
    expect(isRepeating(listing)).toBe(false)
    expect(isRepeating('짧은 답')).toBe(false)
  })

  it('되풀이가 시작되면 스트림을 끊고, 기록에는 앞부분만 남긴다', async () => {
    const line = '다운로드 폴더에는 report.pdf, photo1.jpg, notes.txt 파일이 있습니다. 필요한 것이 있으면 말씀해 주세요.\n'
    const h = harness([Array.from({ length: 500 }, () => ({ content: line })), [{ content: '네.' }]])
    await h.agent.run('뭐가 있어?')

    const end = h.events.at(-1)
    expect(end).toMatchObject({ type: 'run-end', reason: 'max-iterations' })
    expect((end as { message?: string }).message).toContain('너무 길어져서')
    expect(h.events.filter((event) => event.type === 'token').length).toBeLessThan(120)

    await h.agent.run('고마워')
    const remembered = h.llm.seen[1].find((message) => message.role === 'assistant')?.content ?? ''
    expect(remembered.length).toBeLessThan(700)
  })

  it('길이 상한에 걸린 응답도 끊긴 것으로 알린다', async () => {
    const h = harness([[{ content: '아주 긴 답…' }, { truncated: true }]])
    await h.agent.run('길게 말해줘')
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'max-iterations' })
  })
})
