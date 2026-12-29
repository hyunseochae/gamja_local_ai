/**
 * 에이전트 루프 통합 테스트 — 실제 Guard · ToolRegistry · Agent 를 쓰고 LLM 과 MCP 서버만 가짜로 바꾼다.
 * MVP 완료 기준: "[승인] 버튼을 누르기 전에는 절대 실행되지 않음"
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent, ApprovalRequest } from '../src/shared/types'
import { Agent, asksAboutContent, asksForAll, asksForChange, stallsOnChange, namesInListing, namesToList, asksForFileDetails, asksFromDocuments, mentionsDocuments, pointsAtFile, asksWhereToLook, namesAFile, offersToRead, endsWithUnfulfilledIntent, isRepeating, writesToolCallAsText, type AgentOptions } from '../src/main/agent'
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
  extra: Partial<AgentOptions> = {},
  /** 내장 도구에 더 끼워 넣을 것 (문서 내용 찾기 등) */
  builtin: Partial<Parameters<typeof createBuiltinTools>[0]> = {}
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
      trash: async (target) => void trashed.push(target),
      ...builtin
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

  it('거절하면 실행하지 않고, 모델에게 다시 묻지 않고 하지 않았다고 답한다', async () => {
    const h = harness(
      [[call('write_file', { path: 'memo.txt', content: 'x' })], [{ content: '네.' }]],
      (request, guard) => guard.respond(request.requestId, false)
    )
    await h.agent.run('메모 만들어줘')

    expect(h.executed).toEqual([])
    expect(fs.existsSync(path.join(allowed, 'memo.txt'))).toBe(false)
    expect(h.events.some((event) => event.type === 'tool-end' && event.status === 'denied')).toBe(true)
    expect(h.auditLines()).toMatchObject([{ tool: 'write_file', decision: 'denied', outcome: 'not-run' }])
    // 모델은 한 번만 불렸고(도구를 부른 응답), 답은 감자가 정해진 말로 한다
    expect(h.llm.seen).toHaveLength(1)
    const said = h.events.flatMap((event) => (event.type === 'token' ? [event.text] : []))
    expect(said).toEqual(['네, 하지 않았어요. 아무것도 바뀌지 않았습니다.'])
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })

    // 다음 말을 할 때 모델은 거절된 것과 감자가 한 말을 기록에서 본다
    await h.agent.run('고마워')
    expect(h.llm.seen[1].find((message) => message.role === 'tool')?.content).toContain('[거절됨] 실행하지 않았습니다')
    expect(h.llm.seen[1].filter((message) => message.role === 'assistant').at(-1)?.content).toBe('네, 하지 않았어요. 아무것도 바뀌지 않았습니다.')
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
      // "회의록 파일 찾아줘" 에 한 답 (gemma4:e4b, Windows)
      '대장님, 회의록 파일이 어디에 있는지 알 수 있을까요? 혹시 찾으시는 파일 이름이나 포함하고 있는 단어가 있으신가요? 😊',
      // "○○ 폴더 찾아줘" 에 한 답
      "대장님, '취준'이라는 이름의 폴더를 찾으시는군요. 혹시 찾으시는 폴더가 바탕화면, 문서, 사진, 음악, 동영상 폴더 중 어디에 있을지 짐작이 가시나요? 만약 특정 폴더를 말씀해주시지 않으면 홈 폴더(`/Users/me`) 전체에서 검색을 시도해 볼게요.",
      "대장님, '감자 프로젝트' 폴더를 찾아 드릴게요. 혹시 이 폴더가 어디에 있는지 기억하시나요? 말씀해주시지 않으면 홈 폴더 전체에서 검색해 보겠습니다.",
      "대장님, '기사 기출문제'가 들어있는 폴더를 찾아 드릴게요. 혹시 찾으시는 파일이나 폴더 이름에 포함된 다른 단어가 있으신가요? 없다면 홈 폴더 전체에서 검색을 시작할게요.",
      '혹시 대략적인 위치를 알고 계신가요? 모르신다면 홈 폴더 전체에서 검색해 보겠습니다.',
      '대장님, 코딩 테스트 폴더를 찾아드릴게요. 어떤 이름으로 되어 있는지 알려주시거나, 혹시 찾으시는 폴더가 바탕화면이나 문서 폴더 근처에 있을까요? 아니면 그냥 전체에서 검색해 드릴까요?',
      // 파일을 읽어 달라는 말에 경로를 되물은 답 (gemma4:e4b 가 Windows 에서 실제로 한 답)
      '대장님, 업무보고서 한글 파일의 정확한 경로를 알려주시겠어요? 파일 위치를 알아야 제가 내용을 읽어 드릴 수 있습니다.',
      "대장님, 어떤 폴더에 있는 '발표자료.pptx' 파일인지 알려주시겠어요? 파일의 위치를 알아야 내용을 확인해 드릴 수 있습니다.",
      "대장님, 어떤 폴더에 있는 '발표자료.pptx' 파일을 말씀하시는 건가요? 파일의 정확한 위치를 알려주시면 내용을 확인해 드릴게요.",
      "대장님, 어떤 파일의 '발표자료.pptx'를 말씀하시는 건가요? 파일이 있는 폴더 경로를 알려주시거나, 파일 이름을 검색해 드릴까요?",
      '대장님, 회의록 파일의 정확한 경로를 알려주시겠어요? 문서 폴더 안에 여러 폴더가 있을 수 있어서요.',
      "대장님, 회의록을 요약해 드리려면 먼저 해당 파일의 정확한 경로를 알아야 해요. 문서 폴더 안에 '회사'라는 이름의 폴더가 있는지 확인해 볼까요?",
      "대장님, 어떤 파일의 '회의메모.txt'를 읽어 드릴까요? 파일의 정확한 경로를 알려주시거나, 혹시 바탕화면 폴더나 문서 폴더에 있는지 말씀해 주시면 찾아보겠습니다."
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
      // 새로 만들 곳 · 옮길 곳을 묻는 말은 찾을 일이 아니다
      '요약한 파일을 저장할 경로를 알려 주시겠어요?',
      '어디로 옮길지 위치를 말씀해 주세요.',
      '경로는 다운로드 폴더의 회의록.docx 입니다.',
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

  it('파일의 내용을 묻는 말과 어디 있는지만 묻는 말을 가린다', () => {
    for (const text of ['업무보고서 한글파일 읽어줘', '회의록.docx 요약해줘', '프로젝트 계획서.hwpx 는 어떤 파일이야?', '발표자료.pptx 는 몇 장이고 무슨 내용이야?', '견적서 엑셀 파일에서 합계가 얼마야?', '계약서에 뭐라고 적혀 있어?']) {
      expect(asksAboutContent(text), text).toBe(true)
    }
    for (const text of ['성적증명서 파일 찾아줘', '취준 폴더 어디 있어?', '대학교가 포함된 파일 찾아줘', '다운로드 폴더에 뭐 있어?', '안녕']) {
      expect(asksAboutContent(text), text).toBe(false)
    }
  })

  it('읽어 달라는 파일의 경로를 되물으면, 찾아서 읽게 떠민다', async () => {
    fs.mkdirSync(path.join(allowed, '회사'))
    const target = path.join(allowed, '회사', '회의록.txt')
    fs.writeFileSync(target, '지붕 수리는 1월 둘째 주에 한다.')
    const question = '대장님, 회의록 파일의 정확한 경로를 알려주시겠어요? 파일 위치를 알아야 제가 내용을 읽어 드릴 수 있습니다.'
    const h = harness(
      [[{ content: question }], [call('search_files', { path: allowed, pattern: '회의록' })], [call('read_text_file', { path: target })], [{ content: '지붕 수리는 1월 둘째 주에 한다고 적혀 있어요.' }]],
      undefined,
      6,
      {},
      { searchRoot: allowed }
    )
    await h.agent.run('회의록 요약해줘')
    expect(h.llm.seen).toHaveLength(4)
    // 찾기에서 멈추지 않고 읽으라고 한다
    const nudge = h.llm.seen[1].at(-1)?.content ?? ''
    expect(nudge).toContain('search_files')
    expect(nudge).toContain('read_text_file 로 읽은 다음')
    expect(nudge).toContain(allowed)
    expect(h.events.filter((event) => event.type === 'assistant-replace')).toMatchObject([{ text: '' }])
    expect(h.llm.seen[3].at(-1)?.content).toContain('지붕 수리는 1월 둘째 주에 한다.')

    // 찾아 달라고만 한 말에는 읽으라는 말을 붙이지 않는다
    const find = harness([[{ content: '어느 폴더에서 찾을까요?' }], [call('search_files', { path: allowed, pattern: '회의록' })], [{ content: '찾았어요.' }]], undefined, 6, {}, { searchRoot: allowed })
    await find.agent.run('회의록 파일 찾아줘')
    expect(find.llm.seen[1].at(-1)?.content).toContain('찾은 결과를 사용자에게 알려 주세요')
    expect(find.llm.seen[1].at(-1)?.content).not.toContain('read_text_file')
  })

  it('내용을 물은 파일의 이름이나 위치를 되물어도, 사용자가 한 말에서 이름을 골라 찾게 떠민다', async () => {
    const asks = [
      '대장님, 견적서 엑셀 파일의 합계를 확인하려면 먼저 그 파일이 어디에 있는지 알려주셔야 해요. 파일 경로를 말씀해주시거나, 파일 이름이라도 알려주시면 제가 찾아볼게요.',
      "대장님, '감자 농사 계획서' 한글 파일의 내용을 확인해 드릴게요. 어떤 폴더에 있는지 알려주시거나, 파일 이름만 말씀해주시면 제가 찾아보겠습니다.",
      '대장님, 어떤 발표 자료를 말씀하시는 건가요? 파일의 위치나 이름을 알려주시면 제가 확인해 드릴게요.',
      '대장님, 입학안내 PDF 파일을 요약해 드릴게요. 어떤 파일인지 찾을 수 있도록 파일 이름이나 파일이 있을 만한 폴더를 알려주시겠어요? 😊',
      '대장님, 견적서 엑셀 파일의 이름을 알려주시겠어요? 파일 이름에 들어갈 단어를 말씀해주시면 제가 홈 폴더 전체에서 찾아보겠습니다.',
      // "저장된 폴더"는 파일이 있는 곳이다 (새로 저장할 곳이 아니다)
      '대장님, 어떤 발표 자료를 말씀하시는 건지 알 수 있을까요? 파일 이름이나 저장된 폴더를 알려주시면 제가 확인해 드릴게요.'
    ]
    for (const text of asks) expect(asksForFileDetails(text), text).toBe(true)
    for (const text of ['요약한 파일을 저장할 폴더를 알려 주세요.', '합계는 5,200,000원이에요.', '어떤 내용을 요약해 드릴까요?', '']) expect(asksForFileDetails(text), text).toBe(false)

    const target = path.join(allowed, '견적서_최종.txt')
    fs.writeFileSync(target, '합계 5,200,000원')
    const script = (): LlmChunk[][] => [[{ content: asks[0] }], [call('search_files', { path: allowed, pattern: '견적서' })], [call('read_text_file', { path: target })], [{ content: '합계는 5,200,000원이에요.' }]]
    const h = harness(script(), undefined, 6, {}, { searchRoot: allowed })
    await h.agent.run('견적서 엑셀 파일에서 합계가 얼마야?')
    expect(h.llm.seen).toHaveLength(4)
    expect(h.llm.seen[1].at(-1)?.content).toContain('파일 이름이 될 낱말을 골라')
    expect(h.auditLines().map((line) => line.tool)).toEqual(['search_files', 'read_text_file'])

    // 찾지도 않고 읽어도 되는지 묻는 답도 같다 (읽는 일은 허락이 필요 없다)
    const offer = "대장님, '견적서_최종' 파일은 엑셀 형식의 문서 파일이에요. 제가 이 파일의 내용을 읽어 드릴까요? 아니면 파일의 크기나 수정 날짜 같은 정보가 궁금하신가요?"
    expect(offersToRead(offer)).toBe(true)
    expect(offersToRead('합계는 5,200,000원이에요. 더 필요하신 것이 있나요?')).toBe(false)
    const offered = harness([[{ content: offer }], ...script().slice(1)], undefined, 6, {}, { searchRoot: allowed })
    await offered.agent.run('견적서_최종 은 어떤 파일이야?')
    expect(offered.llm.seen).toHaveLength(4)
    // (감사 로그는 위의 실행과 함께 쓴다: 이번 실행이 남긴 마지막 두 줄을 본다)
    expect(offered.auditLines().map((line) => line.tool).slice(-2)).toEqual(['search_files', 'read_text_file'])
    expect(offered.auditLines()).toHaveLength(4)

    // 이름이 될 낱말이 없는 말에 어떤 파일인지 되묻는 것은 맞는 답이다: 그대로 둔다
    for (const text of ['견적서 엑셀 파일에서 합계가 얼마야?', '업무보고서 한글파일 읽어줘', '입학안내 pdf 요약해줘', '감자 농사 계획서 한글 파일 무슨 내용이야?', '발표자료 피피티 몇 장이야?', '회의록.docx 요약해줘']) {
      expect(namesAFile(text), text).toBe(true)
    }
    for (const text of ['한글파일 읽어줘', '그 파일 요약해줘', '이 문서 무슨 내용이야?', 'pdf 요약해 줘', '파일 내용 알려줘', '']) expect(namesAFile(text), text).toBe(false)
    const nameless = harness([[{ content: '대장님, 어떤 한글 파일을 읽어 드릴까요? 파일 이름이나 위치를 알려주시면 바로 읽어 드릴게요.' }]], undefined, 6, {}, { searchRoot: allowed })
    await nameless.agent.run('한글파일 읽어줘')
    expect(nameless.llm.seen).toHaveLength(1)
    expect(nameless.events.filter((event) => event.type === 'assistant-replace')).toEqual([])

    // 내용을 묻지 않은 말(찾아 달라는 말)에 이름을 되묻는 것은 그대로 둔다 — 무엇을 찾을지 모르는 것일 수 있다
    const find = harness([[{ content: '파일 이름을 알려 주시면 어느 폴더에 있는지 찾아볼게요.' }]], undefined, 6, {}, { searchRoot: allowed })
    await find.agent.run('그 파일 찾아줘')
    expect(find.llm.seen).toHaveLength(1)
  })

  it('내용을 물은 파일을 찾기만 하고 멈추면, 읽어서 답하게 한 번 떠민다', async () => {
    const target = path.join(allowed, '회의록.txt')
    fs.writeFileSync(target, '씨감자 400kg 을 주문한다.')
    const found = "대장님, '회의록.txt' 파일을 찾았습니다. 이 파일을 요약해 드릴까요?"
    const search = call('search_files', { path: allowed, pattern: '회의록' })
    const h = harness([[search], [{ content: found }], [call('read_text_file', { path: target })], [{ content: '씨감자 400kg 을 주문한다는 내용이에요.' }]], undefined, 6, {}, { searchRoot: allowed })
    await h.agent.run('회의록 요약해줘')
    expect(h.llm.seen).toHaveLength(4)
    expect(h.llm.seen[2].at(-1)?.content).toContain('사용자는 그 파일의 내용을 물었습니다')
    // 되물은 말은 화면에서 걷어 낸다
    expect(h.events.filter((event) => event.type === 'assistant-replace')).toMatchObject([{ text: '' }])
    expect(h.auditLines().map((line) => line.tool)).toEqual(['search_files', 'read_text_file'])

    // 그래도 읽지 않으면 한 번 더 떠밀지는 않는다
    const stubborn = harness([[search], [{ content: found }], [{ content: found }]], undefined, 6, {}, { searchRoot: allowed })
    await stubborn.agent.run('회의록 요약해줘')
    expect(stubborn.llm.seen).toHaveLength(3)

    // 찾아 달라고만 했으면 그대로 둔다
    const find = harness([[search], [{ content: "'회의록.txt' 파일을 찾았습니다. 읽어 드릴까요?" }]], undefined, 6, {}, { searchRoot: allowed })
    await find.agent.run('회의록 파일 찾아줘')
    expect(find.llm.seen).toHaveLength(2)

    // 찾지 못했으면 그대로 둔다
    const none = harness([[call('search_files', { path: allowed, pattern: '졸업증명서' })], [{ content: '찾지 못했어요. 파일 이름을 다시 알려 주시겠어요?' }]], undefined, 6, {}, { searchRoot: allowed })
    await none.agent.run('졸업증명서 요약해줘')
    expect(none.llm.seen).toHaveLength(2)

    // 이미 읽고 나서 묻는 것은 그대로 둔다
    const read = harness([[search], [call('read_text_file', { path: target })], [{ content: '씨감자를 주문한다는 내용이에요. 더 자세히 알려 드릴까요?' }]], undefined, 6, {}, { searchRoot: allowed })
    await read.agent.run('회의록 요약해줘')
    expect(read.llm.seen).toHaveLength(3)
  })

  it('문서에 적힌 내용을 묻는 말과 특정 파일을 가리키는 말을 가린다', () => {
    for (const text of ['견적 유효기간이 언제까지라고 적혀 있었지?', '입찰 기초금액이 얼마였는지 문서에서 찾아줘', '지붕 수리는 언제 하기로 했지?', '한국형 발사체 이름에 대한 문서 있어?', '회의에서 뭐라고 했더라', '비트코인 시세가 적힌 문서 있어?', '12월에 가스 사고가 몇 건 났다고 했지?', '올림픽 준비하는 선수들 격려했다는 문서 찾아줘']) {
      expect(asksFromDocuments(text), text).toBe(true)
    }
    for (const text of ['안녕', '다운로드 폴더에 뭐 있어?', '오늘 날씨 어때?', '성적증명서 찾아줘', '내일 비 와?']) expect(asksFromDocuments(text), text).toBe(false)
    for (const text of ['회의록.docx 요약해줘', '업무보고서 한글 파일 읽어줘', '견적서 엑셀에서 합계가 얼마야?', '입학안내 pdf 요약해줘']) expect(pointsAtFile(text), text).toBe(true)
    for (const text of ['견적 유효기간이 언제까지라고 적혀 있었지?', '지붕 수리는 언제 하기로 했지?', '한글로 번역해줘']) expect(pointsAtFile(text), text).toBe(false)
  })

  it('문서에 적힌 내용을 물었는데 찾지 않고 되물으면, 문서 내용에서 찾게 떠민다', async () => {
    const asked: [string, string][] = []
    const knowledge = {
      available: () => true,
      search: async (query: string, name: string) => {
        asked.push([query, name])
        return { text: '[1] 파일: 입찰공고.hwp (한글 문서)\n기초금액 : 금72,300,000원', isError: false }
      }
    }
    const stall = '대장님, 입찰 기초금액이 적힌 문서를 찾아보겠습니다. 어떤 내용으로 검색해 드릴까요?'
    const script = (): LlmChunk[][] => [[{ content: stall }], [call('search_documents', { query: '입찰 기초금액' })], [{ content: '기초금액은 72,300,000원이에요.' }]]
    const h = harness(script(), undefined, 6, {}, { searchRoot: allowed }, { knowledge })
    await h.agent.run('입찰 기초금액이 얼마였는지 문서에서 찾아줘')
    expect(h.llm.seen).toHaveLength(3)
    expect(h.llm.seen[1].at(-1)?.content).toContain('search_documents 를 호출하고')
    expect(h.events.filter((event) => event.type === 'assistant-replace')).toMatchObject([{ text: '' }])
    expect(asked).toEqual([['입찰 기초금액', '']])
    expect(h.llm.seen[2].at(-1)?.content).toContain('72,300,000원')

    // 묻고 나서 한마디를 덧붙인 답도 되물음이다
    const trailing = harness(
      [[{ content: '대장님, 어떤 지역의 가스 사고 건수를 알고 싶으신가요? 지역을 말씀해주시면 확인해 드릴게요.' }], [call('search_documents', { query: '12월 가스 사고 건수' })], [{ content: '73건이에요.' }]],
      undefined,
      6,
      {},
      { searchRoot: allowed },
      { knowledge }
    )
    await trailing.agent.run('12월에 가스 사고가 몇 건 났다고 했지?')
    expect(trailing.llm.seen).toHaveLength(3)

    // 문서 내용으로 찾는 도구가 없으면(임베딩 모델 없음) 떠밀지 않는다
    const without = harness(script(), undefined, 6, {}, { searchRoot: allowed })
    await without.agent.run('입찰 기초금액이 얼마였는지 문서에서 찾아줘')
    expect(without.llm.seen).toHaveLength(1)
    const off = harness(script(), undefined, 6, {}, { searchRoot: allowed }, { knowledge: { ...knowledge, available: () => false } })
    await off.agent.run('입찰 기초금액이 얼마였는지 문서에서 찾아줘')
    expect(off.llm.seen).toHaveLength(1)

    // 문서 이야기가 아닌 물음에 되묻는 것은 그대로 둔다
    const weather = harness([[{ content: '어느 지역의 날씨가 궁금하신가요?' }]], undefined, 6, {}, { searchRoot: allowed }, { knowledge })
    await weather.agent.run('오늘 날씨 어때?')
    expect(weather.llm.seen).toHaveLength(1)
  })

  it('이름으로 찾지 못하고 그만두려 하면, 내용으로도 찾아보게 한 번 떠민다', async () => {
    const asked: string[] = []
    const knowledge = {
      available: () => true,
      search: async (query: string) => {
        asked.push(query)
        return { text: '[1] 파일: 메모.txt (글 파일)\n견적은 1월 15일까지 유효', isError: false }
      }
    }
    const byName = call('search_files', { path: allowed, pattern: '견적 유효기간' })
    const h = harness(
      [[byName], [{ content: '죄송해요, 그런 이름의 파일을 찾지 못했어요.' }], [call('search_documents', { query: '견적 유효기간' })], [{ content: '1월 15일까지예요.' }]],
      undefined,
      6,
      {},
      { searchRoot: allowed },
      { knowledge }
    )
    await h.agent.run('견적 유효기간이 언제까지야?')
    expect(h.llm.seen).toHaveLength(4)
    expect(h.llm.seen[2].at(-1)?.content).toContain('파일 이름으로는 찾지 못했습니다')
    expect(asked).toEqual(['견적 유효기간'])

    // 이름으로 폴더라도 찾았으면 "못 찾은 것"이 아니다: 찾은 결과가 답이다
    fs.mkdirSync(path.join(allowed, '취준'))
    const folder = harness([[call('search_files', { path: allowed, pattern: '취준' })], [{ content: '취준 폴더는 여기 있어요.' }]], undefined, 6, {}, { searchRoot: allowed }, { knowledge })
    await folder.agent.run('취준 폴더 어디 있어?')
    expect(folder.llm.seen).toHaveLength(2)
    expect(folder.events.filter((event) => event.type === 'assistant-replace')).toEqual([])

    // 이미 내용으로 찾아봤으면 다시 떠밀지 않는다
    const done = harness([[call('search_documents', { query: '견적 유효기간' })], [{ content: '찾지 못했어요. 다른 낱말로 찾아볼까요?' }]], undefined, 6, {}, { searchRoot: allowed }, { knowledge })
    await done.agent.run('견적 유효기간이 언제까지라고 적혀 있었지?')
    expect(done.llm.seen).toHaveLength(2)
  })

  it('문서에 적힌 내용을 물었는데 웹 검색부터 하려 하면, 문서에서 먼저 찾게 한다', async () => {
    for (const text of ['주민세 재산분 이름이 뭐로 바뀐다고 했지?', '세월호 선장이 어떤 판결을 받았다고 적혀 있었지?', '입찰 기초금액이 얼마였는지 문서에서 찾아줘']) expect(mentionsDocuments(text), text).toBe(true)
    // 지난 일을 묻는 말투만으로는 문서 이야기로 치지 않는다 (세상일을 묻는 말에도 흔하다)
    for (const text of ['작년 월드컵 우승팀이 어디였지?', '올해 수능 날짜 검색해줘', '내일 서울 날씨 어때?']) expect(mentionsDocuments(text), text).toBe(false)

    const searched: string[] = []
    const asked: string[] = []
    const knowledge = {
      available: () => true,
      search: async (query: string) => {
        asked.push(query)
        return { text: '[1] 파일: 입법예고.hwpx (한글 문서)\n‘재산분’의 명칭을 ‘사업소분’으로 개정', isError: false }
      }
    }
    const internet = {
      search: async (query: string) => {
        searched.push(query)
        return { text: '검색 결과', isError: false }
      }
    }
    // 가드가 검색을 통과시키도록 검색 도구가 켜진 설정으로 돌린다
    const searchOn = { internet: { weather: false, defaultPlace: '', search: true, email: false, mailSenders: (): string[] => [], allowedRecipients: [] as string[] } }
    const web = call('web_search', { query: '주민세 재산분 명칭 변경' })
    const h = harness([[web], [call('search_documents', { query: '주민세 재산분 명칭' })], [{ content: '사업소분으로 바뀐다고 적혀 있어요.' }]], undefined, 6, searchOn, { searchRoot: allowed }, { knowledge, internet })
    await h.agent.run('주민세 재산분 이름이 뭐로 바뀐다고 했지?')
    // 웹 검색은 나가지 않았고, 문서에서 찾았다
    expect(searched).toEqual([])
    expect(asked).toEqual(['주민세 재산분 명칭'])
    expect(h.llm.seen[1].at(-1)?.content).toContain('먼저 search_documents 로')
    expect(h.auditLines().map((line) => line.tool)).toEqual(['search_documents'])

    // 문서를 보지 않고 웹 검색을 고집해도 두 번까지만 막는다 (세 번째는 하게 둔다)
    const stubborn = harness([[web], [web], [web], [{ content: '웹에서 찾았어요.' }]], undefined, 6, searchOn, { searchRoot: allowed }, { knowledge, internet })
    await stubborn.agent.run('주민세 재산분 이름이 뭐로 바뀐다고 했지?')
    expect(searched).toEqual(['주민세 재산분 명칭 변경'])
    searched.length = 0

    // 문서에서 찾아본 뒤의 웹 검색은 그대로 한다
    const both = harness([[web], [call('search_documents', { query: '주민세' })], [web], [{ content: '웹에서 찾았어요.' }]], undefined, 6, searchOn, { searchRoot: allowed }, { knowledge, internet })
    await both.agent.run('주민세 재산분 이름이 뭐로 바뀐다고 했지?')
    expect(searched).toEqual(['주민세 재산분 명칭 변경'])

    // 문서 이야기가 아닌 물음의 웹 검색은 막지 않는다
    searched.length = 0
    const world = harness([[call('web_search', { query: '2026 수능 날짜' })], [{ content: '11월 19일이에요.' }]], undefined, 6, searchOn, { searchRoot: allowed }, { knowledge, internet })
    await world.agent.run('올해 수능 날짜 검색해줘')
    expect(searched).toEqual(['2026 수능 날짜'])
  })

  it('사용자에게 되묻는 답변은 그대로 끝낸다', async () => {
    const h = harness([[{ content: '그 폴더를 확인해볼까요?' }]])
    await h.agent.run('받은 파일 어디 있어?')
    expect(h.llm.seen).toHaveLength(1)
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('떠밀어도 계속 말만 하면 두 번까지만 시도하고 끝낸다', async () => {
    const h = harness([[{ content: '이제 만들겠습니다.' }]], undefined, 10)
    await h.agent.run('요약 파일 만들어줘')
    expect(h.llm.seen).toHaveLength(3)
    expect(h.executed).toEqual([])
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })

    // 옮기기 · 정리를 해 달라는 말은 따로 두 번 더 떠민다 (그래도 네 번에서 그친다)
    const change = harness([[{ content: '이제 옮기겠습니다.' }]], undefined, 10)
    await change.agent.run('정리해줘')
    expect(change.llm.seen).toHaveLength(5)
    expect(change.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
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

describe('대화가 길어져도 답을 쓸 자리를 남긴다', () => {
  // num_ctx 8192 · 답 상한 2048 이면 답을 쓸 자리로 1,229토큰을 남긴다 → 보내는 글은 6,963토큰까지
  const sizes: Partial<AgentOptions> = { contextTokens: 8192, maxResponseTokens: 2048, historyCharBudget: 100_000 }
  const usage = (promptTokens: number, outputTokens = 20): LlmChunk => ({ usage: { promptTokens, outputTokens } })
  const contents = (messages: LlmMessage[]): string[] => messages.map((message) => message.content)

  it('지난 요청의 실제 토큰 수로 가늠해, 자리가 모자라면 오래된 대화부터 덜어 낸다', async () => {
    const h = harness([[{ content: '첫 답이에요.' }, usage(4000)], [{ content: '둘째 답이에요.' }, usage(6900)], [{ content: '셋째 답이에요.' }, usage(5000)]], undefined, 5, {}, sizes)
    const first = '나'.repeat(3000)
    await h.agent.run(first)
    // 보내는 글이 아직 작다: 아무것도 덜어 내지 않는다
    await h.agent.run('둘째 질문')
    expect(contents(h.llm.seen[1])).toEqual(['system', first, '첫 답이에요.', '둘째 질문'])
    // 지난 요청이 6,900토큰이었다. 여기에 500자를 더 보내면 6,963토큰을 넘는다 → 가장 오래된 대화를 덜어 낸다 (그 다음 대화는 남는다)
    const long = '가'.repeat(500)
    await h.agent.run(long)
    expect(contents(h.llm.seen[2])).toEqual(['system', '둘째 질문', '둘째 답이에요.', long])
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('토큰 수를 알려 주지 않는 모델에서는 전과 같이 글자 수만 본다', async () => {
    const h = harness([[{ content: '첫 답이에요.' }], [{ content: '둘째 답이에요.' }]], undefined, 5, {}, sizes)
    await h.agent.run('첫 질문')
    await h.agent.run('가'.repeat(3000))
    expect(contents(h.llm.seen[1]).slice(0, 3)).toEqual(['system', '첫 질문', '첫 답이에요.'])
  })

  it('자리가 모자라 답이 끊기면, 앞의 대화를 덜어 내고 다시 물어 끝까지 답한다', async () => {
    const h = harness(
      [
        [{ content: '설날은 2월 6일이에요.' }, usage(4000)],
        // 보낸 글이 8,150토큰이라 답을 39토큰밖에 못 썼다 (2026-12-28 에 실제로 본 숫자)
        [{ content: '내년에 삼재인 띠는' }, { truncated: true, usage: { promptTokens: 8150, outputTokens: 39 } }],
        [{ content: '내년에 삼재인 띠는 돼지띠 · 토끼띠 · 양띠예요.' }, usage(4200, 30)]
      ],
      undefined,
      5,
      {},
      sizes
    )
    await h.agent.run('내년 설날이 언제야?')
    await h.agent.run('내년에 삼재인 띠가 뭐야?')

    // 사용자에게는 오류가 아니라 끝까지 쓴 답이 간다
    expect(h.events.at(-1)).toEqual({ type: 'run-end', runId: expect.any(String), reason: 'done', message: undefined })
    // 쓰다 만 글은 화면에서 걷어 내고, 새 말풍선에 다시 쓴다
    expect(h.events.filter((event) => event.type === 'assistant-replace')).toMatchObject([{ messageId: expect.stringMatching(/:m0$/), text: '' }])
    const starts = h.events.flatMap((event) => (event.type === 'assistant-start' ? [event.messageId.split(':').at(-1)] : []))
    expect(starts).toEqual(['m0', 'm0', 'm0r'])
    // 다시 물을 때는 지금 묻는 말만 보낸다 (앞의 대화는 덜어 냈다)
    expect(h.llm.seen).toHaveLength(3)
    expect(contents(h.llm.seen[1])).toEqual(['system', '내년 설날이 언제야?', '설날은 2월 6일이에요.', '내년에 삼재인 띠가 뭐야?'])
    expect(contents(h.llm.seen[2])).toEqual(['system', '내년에 삼재인 띠가 뭐야?'])

    // 다음 대화에는 끝까지 쓴 답만 남아 있다 (쓰다 만 글은 기록에 없다)
    h.llm.seen.length = 0
    await h.agent.run('고마워')
    expect(contents(h.llm.seen[0])).toEqual(['system', '내년에 삼재인 띠가 뭐야?', '내년에 삼재인 띠는 돼지띠 · 토끼띠 · 양띠예요.', '고마워'])
  })

  it('더 덜어 낼 대화가 없으면, 답이 길어서가 아니라 내용이 많아서라고 알린다', async () => {
    const h = harness([[{ content: '내년에 삼재인' }, { truncated: true, usage: { promptTokens: 8150, outputTokens: 39 } }]], undefined, 5, {}, sizes)
    await h.agent.run('내년에 삼재인 띠가 뭐야?')
    const end = h.events.at(-1) as { reason?: string; message?: string }
    expect(end.reason).toBe('max-iterations')
    expect(end.message).toContain('새 대화 시작')
    expect(end.message).not.toContain('답이 너무 길어져서')
    // 한 번만 묻는다 (덜어 낼 것이 없는데 되풀이하지 않는다)
    expect(h.llm.seen).toHaveLength(1)
  })

  it('덜어 내고 다시 물어도 끊기면 거기서 그만둔다', async () => {
    const starvedTurn: LlmChunk[] = [{ content: '내년에 삼재인' }, { truncated: true, usage: { promptTokens: 8150, outputTokens: 39 } }]
    const h = harness([[{ content: '네.' }, usage(4000)], starvedTurn, starvedTurn], undefined, 5, {}, sizes)
    await h.agent.run('안녕')
    await h.agent.run('내년에 삼재인 띠가 뭐야?')
    expect(h.llm.seen).toHaveLength(3)
    expect((h.events.at(-1) as { message?: string }).message).toContain('새 대화 시작')
  })

  it('답이 정말 길어서 상한에 걸린 것은 전과 같이 알린다', async () => {
    const h = harness([[{ content: '네.' }, usage(4000)], [{ content: '아주 긴 답…' }, { truncated: true, usage: { promptTokens: 4100, outputTokens: 2048 } }]], undefined, 5, {}, sizes)
    await h.agent.run('안녕')
    await h.agent.run('길게 말해줘')
    expect(h.llm.seen).toHaveLength(2)
    expect((h.events.at(-1) as { message?: string }).message).toContain('답이 너무 길어져서')
  })

  it('한 번의 일에서 도구 결과가 쌓여 넘치면, 앞서 본 결과를 줄인다', async () => {
    const big = (name: string, letter: string): string => {
      const file = path.join(allowed, name)
      fs.writeFileSync(file, `${letter.repeat(79)}\n`.repeat(70))
      return file
    }
    const first = big('first.txt', 'a')
    const second = big('second.txt', 'b')
    const h = harness(
      [[call('read_text_file', { path: first }), usage(1500)], [call('read_text_file', { path: second }), usage(4800)], [{ content: '두 파일을 읽었어요.' }, usage(5000)]],
      undefined,
      5,
      {},
      sizes
    )
    await h.agent.run('두 파일 읽어줘')

    const results = h.llm.seen[2].filter((message) => message.role === 'tool').map((message) => message.content)
    expect(results).toHaveLength(2)
    // 먼저 읽은 것은 줄이고, 방금 읽은 것은 그대로 둔다 (먼저 읽은 것을 줄인 것만으로 자리가 난다)
    expect(results[0].length).toBeLessThan(1100)
    expect(results[0]).toContain('앞에서 본 결과라 여기까지만 남겼습니다')
    expect(results[1].length).toBeGreaterThan(5000)
    expect(results[1]).not.toContain('여기까지만 볼 수 있습니다')
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('방금 받은 도구 결과 하나가 자리를 다 차지하면, 그 결과의 뒤쪽을 덜어 내 답을 쓸 자리를 남긴다', async () => {
    const file = path.join(allowed, 'long.txt')
    fs.writeFileSync(file, Array.from({ length: 70 }, (_, index) => `${String(index).padStart(2, '0')} ${'가'.repeat(76)}\n`).join(''))
    // 시스템 프롬프트와 도구 목록만 5,200토큰이다 (2026-12-28 에 실제로 본 숫자: 5,211). 여기에 5,600자를 더하면 6,963토큰을 넘는다
    const h = harness([[call('read_text_file', { path: file }), usage(5200)], [{ content: '앞부분만 읽었어요.' }, usage(6900)]], undefined, 5, {}, sizes)
    await h.agent.run('long.txt 읽어줘')

    const result = h.llm.seen[1].find((message) => message.role === 'tool')?.content ?? ''
    // (6,963 - 5,200) ÷ 0.6 ≈ 2,900자까지 더 보낼 수 있다
    expect(result.length).toBeGreaterThan(1500)
    expect(result.length).toBeLessThan(3000)
    // 줄이 끝나는 곳에서 끊고, 뒤가 더 있다고 적는다
    const lines = result.split('\n')
    expect(lines.at(-1)).toContain('여기까지만 볼 수 있습니다')
    expect(lines.at(-2)).toMatch(/^\d\d 가{76}$/)
    expect(result).toContain('00 가')
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('가늠이 빗나가 답이 끊겨도, 덜어 낼 대화가 없으면 방금 받은 결과를 절반으로 줄여 다시 묻는다', async () => {
    const file = path.join(allowed, 'long.txt')
    fs.writeFileSync(file, `${'가'.repeat(79)}\n`.repeat(70))
    const h = harness(
      [
        // 토큰 수를 알려 주지 않아 가늠하지 못했다
        [call('read_text_file', { path: file })],
        // 보낸 글이 8,178토큰이라 답을 14토큰밖에 못 썼다 (2026-12-28 에 실제로 본 숫자)
        [{ content: '다운로드 폴더에서 총 43개의' }, { truncated: true, usage: { promptTokens: 8178, outputTokens: 14 } }],
        [{ content: '앞부분만 읽었어요.' }, usage(6500, 30)]
      ],
      undefined,
      5,
      {},
      sizes
    )
    await h.agent.run('long.txt 읽어줘')

    expect(h.llm.seen).toHaveLength(3)
    const lengths = [1, 2].map((index) => h.llm.seen[index].find((message) => message.role === 'tool')?.content.length ?? 0)
    expect(lengths[0]).toBeGreaterThan(5000)
    expect(lengths[1]).toBeLessThan(lengths[0] * 0.6)
    expect(lengths[1]).toBeGreaterThan(1500)
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })
})

describe('모두 보여 달라고 하면 빠짐없이 적는다', () => {
  const photos = (count: number): string[] => Array.from({ length: count }, (_, index) => `IMG_000${index + 1}.jpg`)
  const put = (names: string[]): void => names.forEach((name) => fs.writeFileSync(path.join(allowed, name), 'x'))
  const nudged = (h: Harness): boolean => h.llm.seen.some((messages) => messages.at(-1)?.content.startsWith('(자동 안내) 사용자는 찾은 것을 모두'))

  it('모두 보여 달라는 말을 알아본다', () => {
    for (const text of ['다운로드에서 사진 파일 모두 찾아줘', '바탕화면에 있는 거 전부 보여줘', '문서 폴더에 뭐가 있는지 다 알려줘', 'pdf 파일 목록 전체 보여줘', '빠짐없이 알려줘']) {
      expect(asksForAll(text), text).toBe(true)
    }
    // 개수를 말하지 않았거나, 보여 달라는 것이 아니라 무언가를 하라는 말이다 (그 목록은 승인 카드에 나온다)
    for (const text of ['다운로드에서 사진 파일 찾아줘', '다운로드 폴더의 사진을 모두 사진 폴더로 옮겨줘', '이거 전부 지워줘', '다운로드 폴더 전부 정리해줘', '회의록 전부 읽어줘', '다음 주 일정 알려줘']) {
      expect(asksForAll(text), text).toBe(false)
    }
  })

  it('찾기 · 폴더 보기 결과에서 이름을 뽑는다 (묶인 줄과 경로째 적힌 줄 모두)', () => {
    const result = [
      '"사진" 찾기: C:\\Users\\me 아래에서 5개 찾음 (폴더 1개 · 파일 4개)',
      '[DIR] C:\\Users\\me\\Pictures\\여행 사진  (어제)',
      '아래 4개는 모두 C:\\Users\\me\\Downloads 폴더 안에 있습니다:',
      '[FILE] IMG_0001.jpg  (1.2MB, 오늘 17:48)',
      '[FILE] 가족 (2).png  (3KB, 12월 1일)',
      '[FILE] /Users/me/Desktop/screenshot.png  (3KB, 12월 1일)',
      '… 나머지 2개는 생략했습니다.'
    ].join('\n')
    expect(namesInListing(result)).toEqual(['여행 사진', 'IMG_0001.jpg', '가족 (2).png', 'screenshot.png'])
  })

  it('개수만 말하고 끝내려 하면, 이름을 빠짐없이 적게 한 번 떠민다', async () => {
    const names = photos(8)
    put(names)
    const h = harness([
      [call('search_files', { path: allowed, pattern: '사진' })],
      [{ content: '총 8개의 사진 파일을 찾았습니다. 혹시 이 가운데 보고 싶은 사진이 있으신가요?' }],
      [{ content: `사진 파일 8개를 찾았어요.\n${names.join('\n')}` }]
    ])
    await h.agent.run('여기서 사진 파일 모두 찾아줘')

    expect(h.llm.seen).toHaveLength(3)
    // 찾기 결과의 끝에 미리 알려 두고, 그래도 개수만 말하면 떠민다
    expect(h.llm.seen[1].at(-1)).toMatchObject({ role: 'tool', content: expect.stringMatching(/IMG_0008\.jpg[^]*\(안내: 사용자는 모두 보여 달라고 했습니다[^]*이름 8개를 하나도 빼지 말고/) })
    expect(h.llm.seen[2].at(-1)?.content).toContain('이름 8개를 하나도 빼지 말고')
    // 개수만 말한 답은 화면에서 걷어 내고, 전체 목록이 답으로 남는다
    expect(h.events.filter((event) => event.type === 'assistant-replace')).toMatchObject([{ text: '' }])
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('종류를 말했으면 폴더 보기 결과 가운데 그 종류의 것만 빠짐없이 적으면 된다', async () => {
    const names = photos(8)
    put([...names, '견적서.xlsx', '계약서.pdf', '메모.txt', '발표.pptx'])
    const result = ['[FILE] 견적서.xlsx  (1KB, 오늘)', ...names.map((name) => `[FILE] ${name}  (1KB, 오늘)`), '[DIR] 사진 모음  (오늘)'].join('\n')
    expect(namesToList('여기 있는 사진 전부 보여줘', result)).toEqual({ names, ofKind: true })
    // 종류를 말하지 않았거나, 폴더를 부르는 이름이거나, 그 종류가 하나도 없으면 결과 전체다
    expect(namesToList('여기 있는 거 전부 보여줘', result).names).toHaveLength(10)
    expect(namesToList('사진 폴더에 있는 거 전부 보여줘', result)).toMatchObject({ ofKind: false })
    expect(namesToList('여기 있는 동영상 전부 보여줘', result)).toMatchObject({ ofKind: false })

    const h = harness([[call('list_directory', { path: allowed })], [{ content: `사진 파일이 8개 있어요.\n${names.map((name) => `- ${name}`).join('\n')}` }]])
    await h.agent.run('이 폴더에 있는 사진 전부 보여줘')
    // 사진 8개를 다 적었다: 다른 파일 4개를 적지 않았다고 떠밀지 않는다
    expect(nudged(h)).toBe(false)
    expect(h.llm.seen[1].at(-1)?.content).toContain('사용자가 말한 종류의 파일 8개의 이름을 하나도 빼지 말고')
  })

  it('몇 개만 적고 줄여도 떠민다. 떠민 뒤에도 줄이면 그대로 둔다 (한 번만 떠민다)', async () => {
    const names = photos(8)
    put(names)
    const short = `8개를 찾았어요.\n${names.slice(0, 3).join('\n')}\n외 5개`
    const h = harness([[call('search_files', { path: allowed, pattern: '사진' })], [{ content: short }], [{ content: short }]])
    await h.agent.run('여기서 사진 파일 전부 보여줘')
    expect(h.llm.seen).toHaveLength(3)
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('이미 다 적었거나, 모두라고 하지 않았거나, 몇 개 안 되면 떠밀지 않는다', async () => {
    const names = photos(8)
    put(names)
    const search = call('search_files', { path: allowed, pattern: '사진' })
    const complete = harness([[search], [{ content: `8개를 찾았어요.\n${names.map((name) => `- \`${name}\``).join('\n')}` }]])
    await complete.agent.run('여기서 사진 파일 모두 찾아줘')
    expect(nudged(complete)).toBe(false)

    const plain = harness([[search], [{ content: '사진 파일 8개를 찾았어요.' }]])
    await plain.agent.run('여기서 사진 파일 찾아줘')
    expect(nudged(plain)).toBe(false)
    expect(plain.llm.seen[1].at(-1)?.content).not.toContain('안내:')

    // 폴더 보기(list_directory) 결과도 같은 기준으로 본다
    const listing = harness([[call('list_directory', { path: allowed })], [{ content: '파일이 8개 있어요.' }], [{ content: names.join('\n') }]])
    await listing.agent.run('이 폴더에 뭐가 있는지 다 알려줘')
    expect(nudged(listing)).toBe(true)

    for (const name of names.slice(3)) fs.rmSync(path.join(allowed, name))
    const few = harness([[search], [{ content: '사진 파일 3개를 찾았어요.' }]])
    await few.agent.run('여기서 사진 파일 모두 찾아줘')
    expect(nudged(few)).toBe(false)
  })
})

describe('승인 카드에서 거절하면 거기서 끝낸다', () => {
  const deny = (request: ApprovalRequest, guard: Guard): void => void guard.respond(request.requestId, false)
  const said = (h: Harness): string[] => h.events.flatMap((event) => (event.type === 'token' ? [event.text] : []))
  const put = (name: string): string => {
    const file = path.join(allowed, name)
    fs.writeFileSync(file, 'x')
    return file
  }

  it('앞서 실제로 바뀐 것이 있으면 "아무것도 바뀌지 않았습니다" 를 붙이지 않는다', async () => {
    const source = put('a.txt')
    let asked = 0
    const h = harness(
      [[call('move_file', { source, destination: path.join(allowed, 'b.txt') })], [call('delete_file', { path: path.join(allowed, 'b.txt') })], [{ content: '네.' }]],
      // 옮기기는 허락하고, 지우기는 거절한다
      (request, guard) => void guard.respond(request.requestId, asked++ === 0)
    )
    await h.agent.run('a.txt 를 b.txt 로 바꾸고 지워줘')
    expect(fs.existsSync(path.join(allowed, 'b.txt'))).toBe(true)
    expect(h.trashed).toEqual([])
    expect(said(h).at(-1)).toBe('네, 하지 않았어요.')
    expect(h.llm.seen).toHaveLength(2)
  })

  it('한 응답에서 함께 부른 나머지 호출은 실행하지 않는다', async () => {
    const first = put('a.txt')
    const second = put('c.txt')
    const both: LlmChunk = {
      toolCalls: [
        { name: 'move_file', arguments: { source: first, destination: path.join(allowed, 'b.txt') } },
        { name: 'move_file', arguments: { source: second, destination: path.join(allowed, 'd.txt') } }
      ]
    }
    const h = harness([[both], [{ content: '네.' }]], deny)
    await h.agent.run('둘 다 이름 바꿔줘')
    // 승인 카드는 한 번만 뜨고, 둘 다 그대로다
    expect(h.approvals).toHaveLength(1)
    expect(fs.existsSync(first)).toBe(true)
    expect(fs.existsSync(second)).toBe(true)
    expect(said(h)).toEqual(['네, 하지 않았어요. 아무것도 바뀌지 않았습니다.'])

    await h.agent.run('고마워')
    const results = h.llm.seen[1].filter((message) => message.role === 'tool').map((message) => message.content)
    expect(results).toEqual([expect.stringContaining('[거절됨]'), expect.stringContaining('[중단됨]')])
  })
})

describe('옮기기 · 지우기를 해 달라고 하면 되묻지 않고 한다', () => {
  const approve = (request: ApprovalRequest, guard: Guard): void => void guard.respond(request.requestId, true)
  const pushed = (h: Harness): number => h.llm.seen.filter((messages) => messages.at(-1)?.content.includes('허락은 시스템이 승인 버튼으로')).length

  it('해 달라는 말과 그렇지 않은 말을 가려낸다', () => {
    for (const text of ['다운로드 폴더의 옛문서.doc 지워줘', '회사 폴더에 있는 파일 전부 보관 폴더로 옮겨줘', '다운로드 폴더 정리해줘', '이름을 스캔_2026.pdf 로 바꿔 주세요', '이거 휴지통으로 보내줘', '사진 폴더로 옮겨']) {
      expect(asksForChange(text), text).toBe(true)
    }
    for (const text of ['다운로드 폴더에 뭐가 있어?', '파일 옮기는 방법 알려줘', '회의록 요약해서 메일로 보내줘', '어제 정리한 파일 어디 있어?', '삭제된 파일 찾아줘']) {
      expect(asksForChange(text), text).toBe(false)
    }
  })

  it('그 도구를 부르지 않고 멈춘 답을 알아본다', () => {
    // 2026-12-28 에 gemma4:e4b 가 실제로 한 말들
    for (const [content, looked] of [
      ["네, 대장님. 다운로드 폴더에 있는 '옛문서.doc' 파일을 휴지통으로 보내 드릴까요?", false],
      ["이제 이 '회사' 폴더 안에 있는 모든 파일들을 바탕화면의 '보관' 폴더로 옮기면 될까요?", true],
      ["혹시 바탕화면에 '보관 폴더'라는 이름의 폴더가 있는지 확인해 드릴까요? 아니면 다른 경로를 알려주시면 그곳으로 파일을 옮길 수 있습니다.", true],
      ['종류별로 자동으로 정리해도 괜찮을까요?', false],
      ["이제 이 파일들을 바탕화면의 '보관' 폴더로 옮기겠습니다. 혹시 '보관' 폴더가 없다면 새로 만들까요?", true],
      ["대장님, '문서 폴더의 회사 폴더'가 정확히 어떤 경로인지 알려주시겠어요?", false],
      ["대장님, 문서 폴더 안에 '회사'라는 이름의 폴더가 있는지 먼저 확인해 볼게요.", false],
      ['', true]
    ] as const) {
      expect(stallsOnChange(content, looked), content).toBe(true)
    }
    // 살펴본 뒤에 고르라고 묻는 말 · 다 했다는 말 · 할 수 없다는 말은 멈춘 것이 아니다
    for (const content of ['회의록이 두 개 있어요. 어느 것을 말씀하시는 건가요?', '네, 휴지통으로 보냈어요.', '그 폴더의 파일은 휴지통으로 보낼 수 없어요.']) {
      expect(stallsOnChange(content, true), content).toBe(false)
    }
  })

  it('지워 달라고 했는데 지워도 되느냐고 되물으면, 바로 부르게 떠민다 (허락은 승인 카드가 받는다)', async () => {
    const target = path.join(allowed, '옛문서.doc')
    fs.writeFileSync(target, 'x')
    const h = harness([[{ content: "네, '옛문서.doc' 파일을 휴지통으로 보내 드릴까요?" }], [call('delete_file', { path: target })], [{ content: '휴지통으로 보냈어요.' }]], approve)
    await h.agent.run('옛문서.doc 지워줘')

    expect(pushed(h)).toBe(1)
    // 되묻는 말은 화면에서 걷어 낸다 (바로 아래에 승인 카드가 뜬다)
    expect(h.events.filter((event) => event.type === 'assistant-replace')).toMatchObject([{ text: '' }])
    expect(h.approvals).toHaveLength(1)
    expect(h.trashed).toEqual([target])
  })

  it('살펴보기도 전에 경로를 되묻거나, 살펴본 뒤에 옮기겠다고만 해도 떠민다 (두 번까지)', async () => {
    fs.mkdirSync(path.join(allowed, '회사'))
    for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(allowed, '회사', name), 'x')
    const h = harness(
      [
        [{ content: "'회사 폴더'가 정확히 어떤 경로인지 알려주시겠어요?" }],
        [call('list_directory', { path: path.join(allowed, '회사') })],
        [{ content: '파일 2개를 확인했습니다. 이제 보관 폴더로 옮기겠습니다.' }],
        [call('move_files', { destination: path.join(allowed, '보관'), path: path.join(allowed, '회사'), pattern: '*' })],
        [{ content: '2개를 옮겼어요.' }]
      ],
      approve,
      8
    )
    await h.agent.run('회사 폴더에 있는 파일 전부 보관 폴더로 옮겨줘')

    expect(pushed(h)).toBe(2)
    expect(fs.readdirSync(path.join(allowed, '보관')).sort()).toEqual(['a.txt', 'b.txt'])
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('세 번째에는 떠밀지 않고, 그 말을 그대로 둔다', async () => {
    const ask = "어느 폴더인지 알려주시겠어요?"
    const h = harness([[{ content: ask }], [{ content: ask }], [{ content: ask }]])
    await h.agent.run('회사 폴더에 있는 파일 전부 보관 폴더로 옮겨줘')
    expect(pushed(h)).toBe(2)
    expect(h.llm.seen).toHaveLength(3)
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
  })

  it('그 도구를 이미 불러 본 뒤의 말, 해 달라고 하지 않은 일은 떠밀지 않는다', async () => {
    const target = path.join(outside, '옛문서.doc')
    fs.writeFileSync(target, 'x')
    const blocked = harness([[call('delete_file', { path: target })], [{ content: '그 폴더의 파일은 휴지통으로 보낼 수 없어요. 다운로드 폴더로 옮겨 드릴까요?' }]])
    await blocked.agent.run('옛문서.doc 지워줘')
    expect(pushed(blocked)).toBe(0)

    const offered = harness([[call('list_directory', { path: allowed })], [{ content: '오래된 파일이 많네요. 정리해 드릴까요?' }]])
    await offered.agent.run('이 폴더에 뭐가 있어?')
    expect(pushed(offered)).toBe(0)
  })
})
