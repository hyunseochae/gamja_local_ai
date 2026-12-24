/**
 * 에이전트 엔진 — LLM ↔ 도구 Tool Calling 루프.
 *
 *   LLM 응답 스트리밍 → tool_calls 수신 → guard.authorize(검증 + HITL 승인 대기)
 *   → 통과한 호출만 tools.execute(티켓) → 결과를 LLM 에게 되돌림 → 반복
 *
 * 도구 실행은 반드시 guard 가 발급한 티켓으로만 이뤄진다. 이 파일은 가드를 우회하는 경로를 갖지 않는다.
 */
import { randomUUID } from 'node:crypto'
import { describeTool } from '@shared/toolLabels'
import type { AgentEvent, ApprovalRequest, RunEndReason } from '@shared/types'
import { buildApprovalRequest } from './approvalView'
import type { AuditLog } from './audit'
import { groundToolCall } from './grounding'
import type { Guard, ToolCall } from './guard'
import type { LlmClient, LlmMessage, LlmTool, LlmToolCall } from './llm'
import { PoliteStream } from './politeness'
import type { ToolRuntime } from './tools'

export interface AgentOptions {
  llm: LlmClient
  tools: ToolRuntime
  guard: Guard
  audit: AuditLog
  /** Renderer 로 진행 이벤트를 보낸다. */
  emit: (event: AgentEvent) => void
  /** Renderer 에 승인 카드를 띄운다. (agent:approval-request) */
  requestApproval: (request: ApprovalRequest) => void
  systemPrompt: () => string
  maxToolIterations: number
  /** 대화 기록에 허용할 대략적인 글자 수. 넘치면 오래된 대화부터 버린다. */
  historyCharBudget: number
  home: string
}

/** 모델에게 돌려주는 도구 결과의 최대 길이 */
const RESULT_LIMIT_FOR_MODEL = 6000
/** 채팅창에 보여 주는 도구 결과의 최대 길이 */
const RESULT_LIMIT_FOR_UI = 3000

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n… (이하 ${text.length - limit}자 생략)` : text
}

function normalizeCall(call: LlmToolCall): ToolCall {
  let args: unknown = call.arguments
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      args = {}
    }
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) args = {}
  return { name: String(call.name ?? ''), args: args as Record<string, unknown> }
}

/** 한 번의 실행에서 "말만 하고 멈춘" 모델을 다시 움직이게 하는 횟수의 상한 */
const MAX_NUDGES = 2
const NUDGE_MESSAGE =
  '(자동 안내) 방금 하겠다고 말한 다음 단계를 지금 바로 도구로 실행하세요. 설명은 필요 없습니다. 남은 일이 없다면 무엇을 했는지만 짧게 정리하세요.'

/**
 * 답변이 "이제 ~하겠습니다" 처럼 할 일을 예고만 하고 끝났는가.
 * 작은 로컬 모델은 여러 단계 작업 도중에 다음 단계를 말로만 예고하고 도구를 부르지 않은 채 멈추곤 한다.
 * 사용자에게 묻는 말("~할까요?")로 끝났다면 대답을 기다려야 하므로 해당하지 않는다.
 */
export function endsWithUnfulfilledIntent(content: string): boolean {
  const lines = content.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const last = lines.at(-1)
  if (!last) return false
  if (/[?？]["'”’)\]]*$/.test(last)) return false
  if (/[:：]$/.test(last)) return true
  const sentence = last.split(/(?<=[.!。])\s+/).at(-1) ?? last
  // "~하지 않을게요" 는 하지 않겠다는 말이고, "알겠습니다"·"좋겠습니다" 도 예고가 아니다.
  if (sentence.includes('않')) return false
  // 사용자에게 무언가를 부탁하며 끝난 말도 예고가 아니다: 대답을 기다려야 한다.
  // (지역을 되물으며 "…알려주시면 감사하겠습니다." 로 끝낸 답을 떠밀었더니, 모델이 묻지도 않은 서울의 날씨를 지어냈다)
  if (/(감사하|고맙|부탁드리|바라)겠(습니다|어요)[.!~… ]*$/.test(sentence)) return false
  // 모른다는 말, 그리고 "언제든 도와드릴게요" · "기다리고 있겠습니다" 같은 인사도 예고가 아니다.
  // ("…모르겠어요." 로 끝난 답을 떠밀어 같은 답이 세 번 나왔고, "제가 도와드릴게요!" 뒤에 엉뚱한 한마디가 붙었다)
  if (/모르겠|(도와\s?드리|도와\s?드릴|돕|도울|기다리|기다릴|대기하고 있)[가-힣]*(겠습니다|겠어요|게요)[.!~… ]*$/.test(sentence)) return false
  // 같은 줄에서 사용자에게 먼저 말해 달라고 했다면 그 뒤의 "~할게요" 는 대답을 기다리는 말이다
  // ("필요한 작업이 있으시면 말씀해 주세요. 제가 바로 처리해 드릴게요.")
  if (/[?？]|(있으시면|필요하시면|원하시면|주시면)|(말씀해|알려|불러)\s?주(세요|십시오)/.test(last.slice(0, last.length - sentence.length))) return false
  if (/(으시면|하시면|주시면|으면|하면)\s/.test(sentence)) return false
  return /((?<![알좋])겠습니다|(?<![알좋])겠어요|[가-힣]게요)[.!~… ]*$/.test(sentence)
}

/**
 * 답변이 도구 호출을 부르지 않고 글로만 적었는가. 두 가지 꼴을 본다:
 *  - 도구 이름 바로 뒤에 인자 묶음을 적은 것: `write_file {"path": "…"}`
 *  - 줄 첫머리에 도구 이름을 명령처럼 적은 것: `create_directory "C:\…\새해 계획"` · `-write_file C:\…\할일.txt`
 * 실측(qwen2.5:7b): "폴더를 만들고 그 안에 파일을 만들어줘" 에 도구를 부르지 않고 호출문을 설명처럼 적은 뒤
 * "작업이 모두 완료되었습니다" 로 끝낸 일이 24번 중 3번(도구가 12개일 때) · 8번(15개일 때) 있었다 — 아무것도 만들어지지 않았다.
 */
export function writesToolCallAsText(content: string, toolNames: readonly string[]): boolean {
  if (toolNames.length === 0) return false
  const names = toolNames.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const withArguments = new RegExp(`(?:^|[^A-Za-z0-9_])(?:${names})\\s*[(:]?\\s*\\{\\s*"`)
  // 이름 뒤에 따옴표·중괄호나 경로(C:\ · / · ~)가 바로 오는 줄. "write_file 도구로 만들었어요" 같은 설명은 해당하지 않는다
  const asCommand = new RegExp(`^[\\s\\-*>$\`]*(?:${names})\\s*\\(?\\s*(?:["'{]|[A-Za-z]:[\\\\/]|[/~])`, 'm')
  return withArguments.test(content) || asCommand.test(content)
}

const TEXT_CALL_NUDGE_MESSAGE =
  '(자동 안내) 방금 글로 적은 도구 호출은 실행되지 않았습니다. 아직 아무것도 바뀌지 않았습니다. 호출문을 글로 적지 말고, 지금 실제로 그 도구들을 호출하세요.'

/** 같은 내용을 고장 난 듯 되풀이하고 있는가. (마지막 200자가 앞에서 이미 세 번 넘게 그대로 나왔다) */
export function isRepeating(content: string): boolean {
  if (content.length < 1000) return false
  const tail = content.slice(-200)
  const earlier = content.slice(-6000, -200)
  let count = 0
  for (let index = earlier.indexOf(tail); index !== -1; index = earlier.indexOf(tail, index + 1)) {
    if (++count >= 3) return true
  }
  return false
}

/** 응답이 길이 상한에 걸리거나 같은 말을 되풀이해서 도중에 끊었다 */
class ResponseCutError extends Error {}

/**
 * 한 응답 안에서 읽기 도구 뒤에 따라온 쓰기 호출에 돌려주는 말.
 * 모델이 "읽기"와 "그 내용으로 쓰기"를 한꺼번에 부르면, 쓰기의 내용은 읽기 결과를 보기 전에 지어낸 것이다.
 * (7B 모델이 회의 메모를 읽으면서 동시에, 읽지도 않은 내용으로 요약 파일을 쓰려 했다)
 */
const DEFERRED_MESSAGE =
  '[보류] 실행하지 않았습니다. 이 호출은 앞의 읽기 결과를 보기 전에 만들어졌습니다. 위의 결과를 확인한 뒤, 거기에 실제로 있는 내용에 맞춰 다시 호출하세요.'

/**
 * 미뤄 둔 쓰기를 다시 부르지 않고 답을 끝내려 할 때 한 번 더 떠미는 말.
 * (7B 모델이 [보류]를 받고도 쓰기를 다시 부르지 않은 채 "요약 파일을 만들었습니다" 하고 끝냈다 — 실제로는 아무것도 쓰지 않았다)
 */
const DEFERRED_NUDGE_MESSAGE =
  '(자동 안내) 방금 [보류]된 도구는 아직 실행되지 않았습니다. 위에서 읽은 실제 내용에 맞춰 그 도구를 지금 다시 호출하세요. 설명은 필요 없습니다.'

/**
 * 이 PC 의 파일을 읽는 것과 한 응답에서 함께 부른 검색에 돌려주는 말.
 * 실측(qwen2.5:7b): "회의록을 읽고 요약해서 메일로 보내줘" 에 파일 읽기와 함께 "회의록 요약 방법" 을 검색했다.
 * 파일을 보기도 전에 정한 검색어라 쓸모가 없고, 사용자가 시키지 않은 말이 검색 서비스로 나가며, 일도 두 배로 느려졌다.
 */
const DEFERRED_SEARCH_MESSAGE =
  '[보류] 검색하지 않았습니다. 방금 읽은 내용으로 할 수 있는 일이면 검색 없이 그대로 진행하세요. 거기에 없는 바깥 세상의 사실이 꼭 필요할 때만 다시 검색하세요.'

/** "(자동 안내) …" 로 시작하는 말은 에이전트가 모델에게 끼워 넣은 것이지 사용자의 말이 아니다 */
const AUTO_NOTE = '(자동 안내)'

/** 메일이 나갔다고 말하는 문장인가 ("…전송되었습니다", "…보내드렸어요"). 하지 않았다는 말("보내지 않았습니다")은 아니다 */
const SENT_CLAIM = /(보냈|보내졌|보내드렸|보내 드렸|전송했|전송하였|전송되었|전송됐|발송했|발송하였|발송되었|발송됐)(습니다|어요|으며|고|음)/
const MAIL_REQUEST = /(메일|이메일|e-?mail)/i

/**
 * 답변이 "메일을 보냈다"고 말하는가.
 * 실측(qwen2.5:7b): 파일을 읽으면서 함께 부른 send_email 이 [보류]된 뒤, 다시 부르지 않고
 * "tester@example.com 에 성공적으로 전송되었습니다" 라고 답한 일이 4번 중 2번 있었다 — 메일은 나가지 않았다.
 * 사용자가 보낸 줄로 믿게 되면 안 되므로, 실제로 나간 메일이 없는데 이런 말로 끝나면 화면에 바로잡는 말을 붙인다.
 */
export function claimsMailSent(answer: string): boolean {
  return answer
    .split(/(?<=[.!?。])\s+|\n+/)
    .some((sentence) => SENT_CLAIM.test(sentence) && !/않|못|안 보|실패/.test(sentence))
}

/** 사용자가 메일을 보내 달라고 했는가 */
const wantsMailSent = (userText: string): boolean => MAIL_REQUEST.test(userText) && /(보내|전송|발송|알려)/.test(userText)

/**
 * 답변이 "이 내용으로 메일을 보내도 될까요?" 처럼 보내도 되는지 되묻는 말로 끝났는가.
 * "어느 주소로 보낼까요?" 처럼 모르는 것을 묻는 말은 아니다 (그건 사용자가 답해야 한다).
 */
export function asksToSendMail(content: string): boolean {
  const sentence = content.trim().split(/(?<=[.!?。？])\s+|\n+/).at(-1) ?? ''
  if (/(어느|어떤|무엇|무슨|뭐|뭘|누구|어디|언제|몇)/.test(sentence)) return false
  return /(보내도\s?(될까요|괜찮을까요|되겠습니까)|보내면\s?될까요|보낼까요|보내\s?드릴까요|전송할까요|발송할까요)[?？]["'”’)\]]*$/.test(sentence)
}

/**
 * 보내 달라고 한 메일을 두고 되묻는 모델에게 건네는 말.
 * 실측(gemma4:e4b): 주소·제목·내용을 다 말해 줘도 3번 중 3번 "이 내용으로 메일을 보내도 될까요?" 하고 멈췄다.
 * 허락은 승인 카드가 받는다 — 카드에 받는 사람과 본문이 그대로 보이므로, 글로 한 번 더 묻게 둘 까닭이 없다.
 */
const MAIL_GO_AHEAD_MESSAGE = `${AUTO_NOTE} 사용자는 이미 메일을 보내 달라고 했습니다. 보낼 내용은 시스템이 승인 버튼과 함께 사용자에게 보여 주고 허락을 받으니, 되묻지 말고 지금 send_email 을 호출하세요.`

const MAIL_NOT_SENT_MESSAGE =
  '메일은 보내지지 않았어요. 감자가 보냈다고 말했지만 실제로 나간 메일은 없습니다. 보내려면 "지금 메일 보내줘"라고 다시 말해 주세요.'
const MAIL_NOT_SENT_NOTE = `${AUTO_NOTE} 방금 메일을 보냈다고 답했지만 send_email 은 실행되지 않았고, 메일은 나가지 않았습니다. 사용자가 다시 보내 달라고 하면 send_email 을 호출하세요.`

/** 인터넷에서 읽어 오는 도구 (이 PC 의 파일을 읽는 도구와 구별한다) */
const ONLINE_READS: ReadonlySet<string> = new Set(['web_search', 'get_weather'])

/** 답변이 사용자에게 묻는 말로 끝났는가 (대답을 기다려야 하므로 떠밀지 않는다) */
function endsWithQuestion(content: string): boolean {
  return /[?？]["'”’)\]]*\s*$/.test(content)
}

const CLOSING_TAG = '</tool_call>'

/** text 의 끝에 놓인 JSON 객체를 찾는다: 여는 중괄호를 앞에서부터 하나씩 시도해 처음으로 읽히는 것 */
function trailingJson(text: string): { start: number; value: unknown } | null {
  const end = text.trimEnd().length
  if (text[end - 1] !== '}') return null
  for (let start = text.indexOf('{'); start !== -1 && start < end; start = text.indexOf('{', start + 1)) {
    try {
      return { start, value: JSON.parse(text.slice(start, end)) }
    } catch {
      // 더 안쪽의 중괄호에서 다시 시도한다
    }
  }
  return null
}

/**
 * 일부 모델은 도구 호출을 본문에 `<tool_call>{...}</tool_call>` 로 적는다. 그것도 호출로 인정한다.
 *
 * qwen2.5:7b 는 여는 태그 자리에 엉뚱한 낱말을 내기도 한다 — "내일 부산에 비 와?" 에 5번 중 5번
 * `portlet\n{"name": "get_weather", …}\n</tool_call>` 이라고 답했다. 그래서 여는 태그가 없어도,
 * 닫는 태그 바로 앞의 JSON 이 { name, arguments } 꼴이면 호출로 읽는다.
 *
 * rest 는 호출을 적은 부분을 뺀 나머지 글이다 (화면과 대화 기록에는 이것만 남긴다).
 */
export function extractInlineToolCalls(content: string): { calls: LlmToolCall[]; rest: string } {
  const calls: LlmToolCall[] = []
  const kept: string[] = []
  let cursor = 0
  for (let close = content.indexOf(CLOSING_TAG); close !== -1; close = content.indexOf(CLOSING_TAG, cursor)) {
    const segment = content.slice(cursor, close)
    cursor = close + CLOSING_TAG.length
    const found = trailingJson(segment)
    const parsed = (found?.value ?? null) as { name?: unknown; arguments?: unknown } | null
    if (!found || parsed === null || typeof parsed !== 'object' || typeof parsed.name !== 'string') {
      kept.push(segment + CLOSING_TAG)
      continue
    }
    calls.push({ name: parsed.name, arguments: parsed.arguments ?? {} })
    const before = segment.slice(0, found.start)
    // 여는 태그가 있으면 그것만, 없으면 그 자리에 잘못 나온 낱말(JSON 바로 앞의 한 덩어리)을 걷어 낸다
    kept.push(/<tool_call>\s*$/.test(before) ? before.replace(/<tool_call>\s*$/, '') : before.replace(/\S*\s*$/, ''))
  }
  kept.push(content.slice(cursor))
  return { calls, rest: calls.length > 0 ? kept.join('').replace(/\n{3,}/g, '\n\n').trim() : content }
}

export class Agent {
  private history: LlmMessage[] = []
  private controller: AbortController | null = null
  /** 새 대화를 시작할 때마다 올라간다. 이전 대화의 실행이 뒤늦게 새 기록에 끼어드는 것을 막는다. */
  private generation = 0

  constructor(private readonly options: AgentOptions) {}

  get busy(): boolean {
    return this.controller !== null
  }

  /** 진행 중인 작업을 멈춘다. 대기 중인 승인은 거절로 끝난다. */
  abort(): void {
    this.controller?.abort()
    this.options.guard.cancelPending()
  }

  /** 새 대화 */
  reset(): void {
    this.generation++
    this.abort()
    this.history = []
  }

  async run(userText: string): Promise<void> {
    if (this.controller) throw new Error('이미 작업 중입니다')
    const controller = new AbortController()
    this.controller = controller
    const { signal } = controller
    const { emit, llm, tools, maxToolIterations } = this.options
    const runId = randomUUID()

    const generation = this.generation
    const remember = (message: LlmMessage): void => {
      if (generation === this.generation) this.history.push(message)
    }

    emit({ type: 'run-start', runId })
    remember({ role: 'user', content: userText })

    let reason: RunEndReason = 'done'
    let message: string | undefined
    try {
      emit({ type: 'status', runId, text: '생각하는 중...' })
      await tools.ready()
      const llmTools: LlmTool[] = tools.definitions().map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters }
      }))

      let callCount = 0
      let nudges = 0
      /** 읽기와 함께 불려서 미뤄 둔 쓰기가 아직 다시 불리지 않았다 */
      let deferredWrite = false
      /** 이 실행에서 메일을 보내려 했는가 / 실제로 나갔는가 (보내지 않고 보냈다고 말하는 답을 가려내는 데 쓴다) */
      let mailAttempted = false
      let mailSent = false
      /** "보내도 될까요?" 하고 되물어서 한 번 떠밀었다 */
      let mailNudged = false
      /** 보내려던 메일이 거절·차단되거나 실패했다 (그 뒤에는 다시 보내라고 떠밀지 않는다) */
      let mailRefused = false
      /** 이 실행에서 감자가 한 말 전부 */
      let spoken = ''
      let finished = false
      for (let iteration = 0; iteration < maxToolIterations && !finished; iteration++) {
        signal.throwIfAborted()
        emit({ type: 'status', runId, text: '생각하는 중...' })

        const messageId = `${runId}:m${iteration}`
        /** 모델이 보낸 그대로 */
        let raw = ''
        /** 화면과 대화 기록에 남는 글: 반말 어미를 존댓말로 다듬은 것 (politeness.ts) */
        let content = ''
        let started = false
        let cut = false
        const requested: LlmToolCall[] = []
        // 파일 내용을 그대로 옮겨 적은 문장은 다듬지 않는다
        const polite = new PoliteStream({
          isVerbatim: (sentence) => this.history.some((item) => item.role === 'tool' && item.content.includes(sentence))
        })
        const show = (text: string): void => {
          if (text === '') return
          if (!started) {
            started = true
            emit({ type: 'assistant-start', runId, messageId })
            emit({ type: 'status', runId, text: '답하는 중...' })
          }
          content += text
          emit({ type: 'token', runId, messageId, text })
        }
        for await (const chunk of llm.chat(this.contextMessages(), llmTools, signal)) {
          signal.throwIfAborted()
          if (chunk.truncated) cut = true
          if (chunk.content) {
            raw += chunk.content
            show(polite.push(chunk.content))
            if (isRepeating(raw)) {
              cut = true
              break
            }
          }
          if (chunk.toolCalls) requested.push(...chunk.toolCalls)
        }
        signal.throwIfAborted()
        show(polite.flush())

        if (cut) {
          // 끊긴 응답은 앞부분만 기록에 남긴다. (전부 남기면 다음 대화까지 같은 말을 따라 한다)
          remember({ role: 'assistant', content: clip(content, 600) })
          throw new ResponseCutError()
        }

        // 모델이 본문에 적어 넣은 도구 호출: 호출로 읽고, 그 글은 화면과 기록에서 걷어 낸다
        const inline = requested.length > 0 ? null : extractInlineToolCalls(raw)
        if (inline && inline.calls.length > 0) {
          content = inline.rest
          if (started) emit({ type: 'assistant-replace', runId, messageId, text: content })
        }
        const calls = (inline ? inline.calls : requested).map(normalizeCall)
        spoken += `${content}\n`
        remember({
          role: 'assistant',
          content,
          tool_calls: calls.length > 0 ? calls.map((call) => ({ function: { name: call.name, arguments: call.args } })) : undefined
        })

        if (calls.length === 0) {
          // 보내 달라고 한 메일을 두고 보내도 되는지 되묻는다면, 승인 카드가 그 일을 하므로 바로 부르게 한 번 떠민다.
          if (!mailNudged && !mailSent && !mailRefused && nudges < MAX_NUDGES && tools.traitsOf('send_email') && wantsMailSent(userText) && asksToSendMail(content)) {
            mailNudged = true
            nudges++
            remember({ role: 'user', content: MAIL_GO_AHEAD_MESSAGE })
            continue
          }
          // 미뤄 둔 쓰기를 다시 부르지 않고 끝내려 한다면 (하지도 않은 일을 했다고 말하게 된다) 한 번 떠민다.
          if (deferredWrite && nudges < MAX_NUDGES && !endsWithQuestion(content)) {
            deferredWrite = false
            nudges++
            remember({ role: 'user', content: DEFERRED_NUDGE_MESSAGE })
            continue
          }
          // 도구 호출을 글로만 적고 끝냈다면 (실행된 것이 없는데 다 했다고 말하게 된다) 실제로 부르도록 떠민다.
          if (nudges < MAX_NUDGES && writesToolCallAsText(raw, llmTools.map((tool) => tool.function.name))) {
            nudges++
            remember({ role: 'user', content: TEXT_CALL_NUDGE_MESSAGE })
            continue
          }
          // 다음 단계를 말로만 예고하고 멈췄다면, 몇 번까지는 이어서 하도록 떠민다.
          if (nudges < MAX_NUDGES && llmTools.length > 0 && endsWithUnfulfilledIntent(content)) {
            nudges++
            remember({ role: 'user', content: NUDGE_MESSAGE })
            continue
          }
          finished = true
          break
        }
        // 같은 응답에서 무언가를 읽었다면, 그 뒤의 쓰기 호출은 결과를 본 다음 턴으로 미룬다.
        let readInThisTurn = false
        // 이 응답이 이 PC 의 파일·폴더를 읽는다면, 함께 부른 검색도 그 내용을 본 다음 턴으로 미룬다.
        const readsLocal = calls.some((call) => tools.traitsOf(call.name)?.readOnly === true && !ONLINE_READS.has(call.name))
        for (const call of calls) {
          signal.throwIfAborted()
          const traits = tools.traitsOf(call.name)
          if (call.name === 'send_email') mailAttempted = true
          if (readInThisTurn && traits && !traits.readOnly) {
            remember({ role: 'tool', content: DEFERRED_MESSAGE, tool_name: call.name })
            deferredWrite = true
            continue
          }
          if (readsLocal && call.name === 'web_search' && traits) {
            remember({ role: 'tool', content: DEFERRED_SEARCH_MESSAGE, tool_name: call.name })
            continue
          }
          const result = await this.handleToolCall(runId, `${runId}:t${callCount++}`, call, signal)
          remember({ role: 'tool', content: result, tool_name: call.name })
          if (call.name === 'send_email') {
            if (/^\[(오류|차단됨|거절됨)\]/.test(result)) mailRefused = true
            else mailSent = true
          }
          if (traits?.readOnly) readInThisTurn = true
          else deferredWrite = false
        }
      }

      if (!finished) {
        reason = 'max-iterations'
        message = `도구를 ${maxToolIterations}번 연달아 써서 여기서 잠깐 멈췄어요. 이어서 하려면 "계속해줘"라고 말해 주세요.`
      } else if (!mailSent && (mailAttempted || MAIL_REQUEST.test(userText)) && tools.traitsOf('send_email') && claimsMailSent(spoken)) {
        // 나간 메일이 없는데 보냈다고 말했다: 화면에서 바로잡고, 다음 대화에서 모델도 알 수 있게 기록에 남긴다
        message = MAIL_NOT_SENT_MESSAGE
        remember({ role: 'user', content: MAIL_NOT_SENT_NOTE })
      }
    } catch (error) {
      if (signal.aborted) {
        reason = 'aborted'
      } else if (error instanceof ResponseCutError) {
        reason = 'max-iterations'
        message = '답이 너무 길어져서 여기서 끊었어요. "오늘 받은 것만", "PDF만" 처럼 조금 좁혀서 다시 말해 주세요.'
      } else {
        reason = 'error'
        message = llm.describeError(error)
        console.error('[agent] 실행 오류:', error)
      }
    } finally {
      this.controller = null
      this.options.guard.cancelPending()
      if (generation === this.generation) this.repairHistory()
      emit({ type: 'run-end', runId, reason, message })
    }
  }

  /** 도구 호출 한 건: 가드 → (승인 대기) → 실행 → 감사 로그. 모델에게 돌려줄 결과 문자열을 반환한다. */
  private async handleToolCall(runId: string, callId: string, call: ToolCall, signal: AbortSignal): Promise<string> {
    const { emit, guard, tools, audit, requestApproval, home } = this.options
    // 사용자가 채팅에서 한 말. 모델이 지어낸 값(말하지 않은 지역, 알려 준 적 없는 메일 주소)을 가려내는 데 쓴다
    const said = this.history.filter((item) => item.role === 'user' && !item.content.startsWith(AUTO_NOTE)).map((item) => item.content)
    call = groundToolCall(call, said)
    // 가드가 경로를 정규화하면(상대 경로 → 절대 경로) 그 인자로 다시 설명을 만든다.
    let description = describeTool(call.name, call.args)
    const base = (): { runId: string; callId: string; tool: string; kind: typeof description.kind; label: string } => ({
      runId,
      callId,
      tool: call.name,
      kind: description.kind,
      label: description.label
    })
    const startedAt = Date.now()

    const traits = tools.traitsOf(call.name)
    if (!traits) {
      const text = `"${call.name}" 이라는 도구는 없습니다. 제공된 도구 목록에 있는 것만 사용하세요.`
      emit({ type: 'tool-start', ...base(), status: 'running' })
      emit({ type: 'tool-end', runId, callId, status: 'error', result: '없는 도구를 호출했어요.' })
      audit.record({ tool: call.name, args: call.args, decision: 'blocked', outcome: 'not-run', detail: '존재하지 않는 도구' })
      return `[오류] ${text}`
    }

    let announced = false
    const authorization = await guard.authorize(call, traits, {
      signal,
      onApprovalNeeded: (requestId, args) => {
        announced = true
        description = describeTool(call.name, args)
        emit({ type: 'tool-start', ...base(), status: 'awaiting' })
        emit({ type: 'status', runId, text: '허락을 기다리는 중...' })
        requestApproval(buildApprovalRequest(requestId, callId, call.name, args, home, said))
      }
    })

    if (authorization.status === 'blocked') {
      emit({ type: 'tool-start', ...base(), status: 'blocked' })
      emit({ type: 'tool-end', runId, callId, status: 'blocked', result: authorization.reason })
      audit.record({ tool: call.name, args: call.args, decision: 'blocked', outcome: 'not-run', detail: authorization.reason })
      return `[차단됨] 보안 가드가 이 작업을 막았습니다: ${authorization.reason}\n다른 방법으로 다시 시도하지 말고, 이 작업은 할 수 없다고 사용자에게 알려 주세요.`
    }

    if (authorization.status === 'denied') {
      if (!announced) emit({ type: 'tool-start', ...base(), status: 'denied' })
      emit({ type: 'tool-end', runId, callId, status: 'denied', result: signal.aborted ? '작업을 멈춰서 실행하지 않았어요.' : '허락하지 않아서 실행하지 않았어요.' })
      audit.record({
        tool: call.name,
        args: authorization.args,
        decision: 'denied',
        outcome: 'not-run',
        detail: signal.aborted ? '작업 중단으로 승인 취소' : '사용자 거절'
      })
      signal.throwIfAborted()
      return '[거절됨] 사용자가 이 작업을 하지 말라고 했습니다. 다시 시도하지 말고, 실행하지 않았다고 짧게 알려 주세요.'
    }

    const { ticket } = authorization
    description = describeTool(call.name, ticket.args)
    if (announced) emit({ type: 'tool-update', runId, callId, status: 'running' })
    else emit({ type: 'tool-start', ...base(), status: 'running' })
    emit({ type: 'status', runId, text: description.progress })

    const decision = ticket.approval === 'user' ? 'approved' : 'auto'
    try {
      const result = await tools.execute(ticket, signal)
      emit({ type: 'tool-end', runId, callId, status: result.isError ? 'error' : 'done', result: clip(result.text, RESULT_LIMIT_FOR_UI) })
      audit.record({
        tool: call.name,
        args: { ...ticket.args },
        decision,
        outcome: result.isError ? 'error' : 'ok',
        detail: result.isError ? result.text : undefined,
        durationMs: Date.now() - startedAt
      })
      const text = clip(result.text, RESULT_LIMIT_FOR_MODEL)
      return result.isError ? `[오류] ${text}` : text
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      emit({ type: 'tool-end', runId, callId, status: 'error', result: signal.aborted ? '작업을 멈췄어요.' : detail })
      audit.record({ tool: call.name, args: { ...ticket.args }, decision, outcome: 'error', detail, durationMs: Date.now() - startedAt })
      signal.throwIfAborted()
      return `[오류] ${detail}`
    }
  }

  /** 시스템 프롬프트 + 대화 기록. 예산을 넘으면 가장 오래된 대화(사용자 발화 단위)부터 버린다. */
  private contextMessages(): LlmMessage[] {
    const size = (messages: LlmMessage[]): number =>
      messages.reduce((sum, item) => sum + item.content.length + (item.tool_calls ? JSON.stringify(item.tool_calls).length : 0), 0)

    while (size(this.history) > this.options.historyCharBudget) {
      const nextTurn = this.history.findIndex((item, index) => index > 0 && item.role === 'user')
      if (nextTurn === -1) break
      this.history = this.history.slice(nextTurn)
    }
    return [{ role: 'system', content: this.options.systemPrompt() }, ...this.history]
  }

  /** 중단·오류로 도구 결과가 빠진 호출이 있으면 채워 넣어, 다음 대화에서 기록이 어긋나지 않게 한다. */
  private repairHistory(): void {
    let lastAssistant = -1
    for (let index = this.history.length - 1; index >= 0; index--) {
      if (this.history[index].role === 'assistant') {
        lastAssistant = index
        break
      }
    }
    if (lastAssistant === -1) return
    const calls = this.history[lastAssistant].tool_calls ?? []
    const answered = this.history.length - 1 - lastAssistant
    for (const call of calls.slice(answered)) {
      this.history.push({ role: 'tool', content: '[중단됨] 실행되지 않았습니다.', tool_name: call.function.name })
    }
  }
}
