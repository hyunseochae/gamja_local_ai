/**
 * 에이전트 루프 통합 테스트 — 실제 Guard · ToolRegistry · Agent 를 쓰고 LLM 과 MCP 서버만 가짜로 바꾼다.
 * MVP 완료 기준: "[승인] 버튼을 누르기 전에는 절대 실행되지 않음"
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent, ApprovalRequest } from '../src/shared/types'
import { Agent, endsWithUnfulfilledIntent, isRepeating } from '../src/main/agent'
import { AuditLog } from '../src/main/audit'
import { Guard, normalizeAllowedDirectories } from '../src/main/guard'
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

function harness(turns: LlmChunk[][], onApproval?: (request: ApprovalRequest, guard: Guard) => void, maxToolIterations = 5): Harness {
  const guard = new Guard(
    {
      allowedDirectories: normalizeAllowedDirectories([allowed], root),
      requireApprovalFor: ['write_file', 'move_file', 'delete_file', 'run_shell'],
      blockedCommands: ['rm -rf']
    },
    root
  )
  const executed: Harness['executed'] = []
  const trashed: string[] = []
  const mcpTools: McpTool[] = [
    { server: 'fake', name: 'get_file_info', description: '', inputSchema: {}, traits: { readOnly: true, destructive: false } },
    { server: 'fake', name: 'write_file', description: '', inputSchema: {}, traits: { readOnly: false, destructive: true } }
  ]
  const mcp = {
    start: async () => undefined,
    listTools: () => mcpTools,
    getTool: (name: string) => mcpTools.find((tool) => tool.name === name),
    callTool: async (name: string, args: Record<string, unknown>) => {
      executed.push({ name, args })
      if (name === 'write_file') fs.writeFileSync(String(args.path), String(args.content))
      return { text: name === 'get_file_info' ? 'size: 3' : 'ok', isError: false }
    }
  } as unknown as McpManager

  const tools = new ToolRegistry(
    guard,
    mcp,
    createBuiltinTools({ platform: process.platform, allowedDirectories: [allowed], trash: async (target) => void trashed.push(target) })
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
    home: root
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
    const h = harness([[call('get_file_info', { path: '.' })], [{ content: '3바이트예요.' }]])
    await h.agent.run('얼마나 커?')

    expect(h.approvals).toEqual([])
    expect(h.executed).toEqual([{ name: 'get_file_info', args: { path: allowed } }])
    expect(h.auditLines()).toMatchObject([{ tool: 'get_file_info', decision: 'auto', outcome: 'ok' }])
    const statuses = h.events.filter((event) => event.type === 'status').map((event) => (event as { text: string }).text)
    expect(statuses).toContain('allowed 정보 확인하는 중...')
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
    const h = harness([[call('get_file_info', { path: '.' })]], undefined, 3)
    await h.agent.run('계속 봐줘')
    expect(h.executed).toHaveLength(3)
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'max-iterations' })
  })

  it('답변을 토큰 단위로 스트리밍한다', async () => {
    const h = harness([[{ content: '안녕' }, { content: '하세요' }]])
    await h.agent.run('안녕')
    const tokens = h.events.filter((event) => event.type === 'token').map((event) => (event as { text: string }).text)
    expect(tokens).toEqual(['안녕', '하세요'])
    expect(h.events.filter((event) => event.type === 'assistant-start')).toHaveLength(1)
  })
})

describe('말만 하고 멈춘 모델 떠밀기', () => {
  it('다음 단계를 예고만 한 답변을 알아본다', () => {
    for (const text of [
      '다음으로 notes.txt 를 텍스트 폴더로 이동시켜보겠습니다.',
      '먼저 폴더를 살펴볼게요',
      '파일을 옮길게요!',
      '이제 폴더를 만듭니다:',
      '정리를 시작합니다.\n\n먼저 다운로드 폴더를 확인하겠습니다.'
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
      '확인하겠습니다. 어느 폴더를 볼까요?'
    ]) {
      expect(endsWithUnfulfilledIntent(text), text).toBe(false)
    }
  })

  it('예고만 하고 도구를 부르지 않으면 이어서 하도록 한 번 더 시킨다', async () => {
    const h = harness([[{ content: '파일 정보를 확인하겠습니다.' }], [call('get_file_info', { path: '.' })], [{ content: '3바이트예요.' }]])
    await h.agent.run('얼마나 커?')

    expect(h.executed).toEqual([{ name: 'get_file_info', args: { path: allowed } }])
    expect(h.llm.seen).toHaveLength(3)
    expect(h.llm.seen[1].at(-1)).toMatchObject({ role: 'user' })
    expect(h.llm.seen[1].at(-1)?.content).toContain('도구로 실행')
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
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
