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
import { kindMentioned } from './fileKinds'
import { groundToolCall } from './grounding'
import type { Guard, ToolCall } from './guard'
import type { LlmChunk, LlmClient, LlmMessage, LlmTool, LlmToolCall } from './llm'
import { groundPaths } from './pathHints'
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
  /** 연결된 메일 계정들의 주소. 하나도 없으면 빈 목록. (주지 않으면 연결 여부를 모르는 것으로 본다) */
  mailAccounts?: () => readonly string[]
  /** 감자가 사용자를 부르는 이름 ("대장님"). 메일 글에 그 호칭이 들어가는 것을 가려내는 데 쓴다 */
  callName?: () => string
  /**
   * 사용자가 폴더를 말하지 않은 파일 찾기를 시작할 폴더 (어디든 읽을 수 있을 때의 홈 폴더).
   * 주지 않으면 "어느 폴더에서 찾을까요?" 하고 되묻는 답을 그대로 둔다.
   */
  searchRoot?: string
  /**
   * 모델을 쓴 뒤 메모리에 남아 있다고 볼 시간(ms). 이 안에는 미리 깨우지 않는다.
   * 주지 않으면 4분 (Ollama 의 기본값 5분보다 조금 짧게).
   */
  modelStaysLoadedMs?: number
  /**
   * 모델이 한 번에 볼 수 있는 토큰 수(llm.numCtx)와 답 한 번의 상한(llm.maxResponseTokens).
   * 주면 답을 쓸 자리가 남도록 대화 기록을 덜어 낸다 (LLM 이 토큰 수를 알려 줄 때). 주지 않으면 글자 수(historyCharBudget)만 본다.
   */
  contextTokens?: number
  maxResponseTokens?: number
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

/** 사용자에게 기다리라고 하며 끝난 말 ("잠시만 기다려 주세요." · "조금만 기다려 주시겠어요? 😊") */
const TELLS_TO_WAIT = /(잠시|잠깐|조금)만?\s?(더\s?)?기다려\s?(주세요|주십시오|주시겠어요|주실래요)[^가-힣A-Za-z0-9]*$/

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
  // "…찾아 드릴게요. 잠시만 기다려 주세요." — 기다리라고 하고 끝냈는데 돌고 있는 도구가 없다: 사용자는 오지 않을 답을 기다린다.
  // 실측(gemma4:e4b, Mac): 파일 복사 · 파일 찾기 · 없는 파일 읽기 · 날씨에서 이 말로 끝내고 도구를 부르지 않은 것이 가장 흔한 실패였다
  // (마지막 문장만 보던 때에는 "기다려 주세요" 가 예고로 읽히지 않아 떠밀지 못했다).
  if (TELLS_TO_WAIT.test(last)) return true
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

/**
 * 도구 결과를 받고 아무 말도 하지 않은 모델에게 건네는 말.
 * 실측(gemma4:e4b, Mac): 지역 없이 날씨를 물으면 get_weather 가 "어느 지역인지 물어보라" 고 답하는데, 4번 중 3번 그 뒤에 빈 답을 냈다 —
 * 화면에는 "확인해 드릴게요. 잠시만 기다려 주세요." 만 남았다.
 */
const EMPTY_ANSWER_MESSAGE = `${'(자동 안내)'} 방금 도구 결과를 받고 아무 말도 하지 않았습니다. 위의 결과를 보고 사용자에게 답하세요. 결과가 사용자에게 물어보라는 것이면 그대로 물어보세요.`

/**
 * 답변이 파일을 찾지 않고, 어느 폴더에서 찾을지(그 파일이 어느 폴더에 있는지) 되묻는가.
 * 실측(gemma4:e4b, Mac): 폴더를 말하지 않은 "대학교가 포함된 파일 찾아줘" · "성적증명서 파일 찾아줘" 에 프롬프트로 "되묻지 말고 홈 폴더에서 찾아" 라고
 * 일러도 9번 중 7번 "어떤 폴더에서 찾으면 될까요? … 없으시면 홈 폴더 전체에서 검색하겠습니다" 하고 멈췄다.
 * 무엇을 찾는지부터 모르는 답("어떤 파일을 찾으시나요?")은 사용자가 답해야 하므로 아니다.
 *
 * 파일을 읽어 달라는 말에 그 파일의 경로를 되묻는 답도 여기에 든다 (ASKS_FOR_FILE_PATH).
 * 실측(gemma4:e4b, Windows): 폴더를 말하지 않은 "업무보고서 한글파일 읽어줘" · "발표자료.pptx 는 몇 장이고 무슨 내용이야?" ·
 * "회의메모.txt 읽어줘" 에 21번 중 13번, 찾지 않고 "정확한 경로를 알려주시겠어요?" · "어떤 폴더에 있는 파일인지 알려주시겠어요?" 하고 멈췄다.
 */
export function asksWhereToLook(content: string): boolean {
  const sentences = content.split(/(?<=[.!?。？])\s+|\n+/).filter((sentence) => sentence.trim() !== '')
  if (sentences.some((sentence) => /(어떤|무슨|어느)\s?(파일|문서|이름)[을를이가]?\s?(찾|말씀|원하|필요)|파일\s?이름[을를이가은는]?\s?[^.?!\n]{0,12}(알려|말씀해|무엇|뭐)/.test(sentence))) return false
  return sentences.some(
    (sentence) =>
      /[?？]|(알려|말씀해|지정해|정해)\s?(주|줘)/.test(sentence) &&
      (/(어느|어떤|무슨)\s?(폴더|경로|위치|곳|디렉터리|디렉토리|드라이브)[^?!\n]{0,60}(찾|검색|있는지|있나요|있을까요)/.test(sentence) ||
        /어디(에서|서|에|를)?\s?[^?!\n]{0,12}(찾아|찾으면|찾을까|검색)/.test(sentence) ||
        /어디(에|에서)?\s?(있는지|있을지|저장되어\s?있는지|두셨는지)[^?!\n]{0,20}(알려|말씀해|기억|짐작|아시|알고|알\s?수\s?있을까요)/.test(sentence))
  ) || sentences.some((sentence) => WILL_SEARCH_HOME_IF_NOT_TOLD.test(sentence) || OFFERS_TO_SEARCH_EVERYWHERE.test(sentence) || asksForFilePath(sentence))
}

/** 새 파일을 둘 곳 · 옮길 곳을 말하는 문장 ("저장할 폴더" · "어디로 옮길지"). "저장된 폴더"(파일이 있는 곳)는 아니다 */
const PLACE_TO_PUT = /(저장할|저장하|저장해|만들|생성|옮기|옮길|이동|복사|정리|보관할|넣을|넣어)/

/**
 * 읽을 파일이 어디 있는지(경로 · 위치)를 알려 달라는 문장인가. 새 파일을 어디에 만들지 · 어디로 옮길지 묻는 말은 아니다.
 *  - "…파일의 정확한 경로를 알려주시겠어요?" · "파일 경로를 말씀해주시거나 …" · "정확한 위치를 알려주시면 내용을 확인해 드릴게요."
 *  - "어떤 폴더에 있는 '발표자료.pptx' 파일인지 알려주시겠어요?" · "어떤 폴더에 있는 … 파일을 말씀하시는 건가요?"
 *  - "먼저 해당 파일의 정확한 경로를 알아야 해요." · "그 파일이 어디에 있는지 알려주셔야 해요."
 */
function asksForFilePath(sentence: string): boolean {
  if (PLACE_TO_PUT.test(sentence)) return false
  return (
    /(경로|위치)[를을]?\s?(먼저\s?|정확히\s?)?(알려|말씀해)\s?(주|줘)/.test(sentence) ||
    /(어느|어떤|무슨)\s?(폴더|경로|위치|곳)에\s?있는[^?!\n]{0,60}(인지|말씀하시는|건가요|인가요)/.test(sentence) ||
    /(경로|위치|어디에?\s?있는지)[를을]?\s?(먼저\s?)?(알아야|알려\s?주셔야|말씀해\s?주셔야)/.test(sentence)
  )
}

/**
 * 답변이 읽을 파일의 이름이나 있는 곳을 알려 달라고 하는가. 사용자가 파일의 내용을 물었을 때만 본다 (asksAboutContent).
 * 실측(gemma4:e4b, Windows): "견적서 엑셀 파일에서 합계가 얼마야?" · "입학안내 pdf 요약해줘" · "발표자료 피피티 몇 장이야?" 처럼
 * 확장자 없이 "이름 + 종류"로 부른 파일에는 12번 중 11번, 찾지 않고 "파일 경로를 말씀해주시거나, 파일 이름이라도 알려주시면 제가 찾아볼게요" ·
 * "파일의 위치나 이름을 알려주시면 확인해 드릴게요" 하고 멈췄다 — 이름이 될 낱말(견적서 · 입학안내 · 발표자료)은 이미 들었는데도.
 */
export function asksForFileDetails(content: string): boolean {
  return content
    .split(/(?<=[.!?。？])\s+|\n+/)
    .some((sentence) => !PLACE_TO_PUT.test(sentence) && /(경로|위치|폴더|이름|단어|글자)[^.?!\n]{0,30}(알려|말씀해)\s?(주|줘)/.test(sentence))
}

/**
 * 답변이 파일을 읽지 않고, 읽어도 되는지 묻는가 ("제가 이 파일의 내용을 읽어 드릴까요?").
 * 실측(gemma4:e4b, Windows): "프로젝트 계획서.hwpx 는 어떤 파일이야?" 에 3번 중 1번, 이름만 보고 "한글 형식의 문서 파일이에요.
 * 제가 이 파일의 내용을 읽어 드릴까요?" 하고 끝냈다. 읽는 일은 허락이 필요 없으므로 바로 찾아 읽으면 된다.
 */
export function offersToRead(content: string): boolean {
  return /(읽어|요약해|확인해|열어)\s?(드릴까요|볼까요)\s*[?？]/.test(content)
}

/**
 * 사용자가 문서 어딘가에 적혀 있던 내용을 묻는가 ("…라고 적혀 있었지?" · "…였는지 문서에서 찾아줘" · "…에 대한 문서 있어?").
 * 어느 파일인지 말하지 않은 이런 물음은 문서 내용에서 찾는다 (search_documents).
 */
export function asksFromDocuments(userText: string): boolean {
  return /적혀|적힌|쓰여|쓰인|써\s?있|나와\s?있|나온|담긴|되어\s?있|(라고|다고)\s?(했|되어|적|나와)|(문서|자료)(에서|에|들|\s?중)|(문서|자료)[를을]?\s?(찾아|있어|있나|있니|있었|보여)|(다는|라는|대한|관한|했던)\s?(문서|자료|글)|관련\s?(된\s?)?(문서|자료)|[였었했](지|더라|는지|던가|나)(\s|[?？!.~]|$)/.test(userText)
}

/**
 * 사용자가 "문서에 적혀 있던 것"이라고 분명히 말했는가 ("…라고 적혀 있었지?" · "…바뀐다고 했지?" · "…문서에서 찾아줘").
 * asksFromDocuments 보다 좁다: "어디였지?" 처럼 지난 일을 묻는 말투만으로는 치지 않는다 (세상일을 묻는 말에도 흔하다).
 */
export function mentionsDocuments(userText: string): boolean {
  return /적혀|적힌|쓰여|쓰인|써\s?있|나와\s?있|되어\s?있|(라고|다고)\s?(했|되어|적|나와)|(문서|자료)(에서|에|들|\s?중)|(문서|자료)[를을]?\s?(찾아|있어|있나|있니|있었|보여)|(다는|라는|대한|관한|했던)\s?(문서|자료|글)|관련\s?(된\s?)?(문서|자료)/.test(userText)
}

/**
 * 문서에 적힌 내용을 물었는데 웹 검색부터 부른 모델에게 돌려주는 말 (검색은 하지 않는다).
 * 실측(gemma4:e4b, Windows): "주민세 재산분 이름이 뭐로 바뀐다고 했지?" 에 3번 중 3번, 읽어 둔 입법예고 문서를 두고 웹에서 찾아 답했다.
 */
const DOCUMENTS_FIRST_MESSAGE =
  '[안내] 아직 검색하지 않았습니다. 사용자는 자기 문서에 적혀 있던 내용을 물었습니다. 먼저 search_documents 로 이 컴퓨터의 문서 내용에서 찾으세요. 문서에 없을 때만 web_search 를 다시 부르세요.'

/** 사용자의 말이 특정 파일을 가리키는가 (확장자 · "파일" · 문서 종류). 그런 말은 이름으로 찾아서 읽는 쪽으로 간다 */
export function pointsAtFile(userText: string): boolean {
  return /\.[a-z0-9]{2,5}(?![a-z0-9])|파일|폴더|엑셀|워드|피디에프|pdf|ppt|피피티|파워포인트|한글\s?(문서|파일)/i.test(userText)
}

/**
 * 문서에 적힌 내용을 물었는데 찾지 않고 되묻는 모델에게 건네는 말.
 * 실측(gemma4:e4b, Windows): "입찰 기초금액이 얼마였는지 문서에서 찾아줘" 에 "입찰 기초금액이 적힌 문서를 찾아보겠습니다.
 * 어떤 내용으로 검색해 드릴까요?" 하고 멈췄다 — 찾을 내용은 이미 들었는데도.
 */
const DOCUMENT_SEARCH_MESSAGE = `${'(자동 안내)'} 되묻지 않습니다. 사용자는 문서에 적힌 내용을 물었습니다. 사용자가 물은 것을 query 에 그대로 적어 지금 search_documents 를 호출하고, 찾은 대목에 실제로 적힌 내용으로 답하세요. 결과에 답이 없으면 찾지 못했다고 말하세요.`

/** 사실을 묻는 말 ("…언제까지야?" · "…얼마야" · "누가 …") */
const ASKS_A_FACT = /[?？]|언제|얼마|누가|누구|무엇|뭐라|왜|어떻게|몇\s?(명|개|번|시|일|월|년|장|쪽)/

/** 이름으로 찾지 못하고 그만두려는 모델에게 건네는 말: 내용으로도 찾아보게 한다 */
const TRY_CONTENT_MESSAGE = `${'(자동 안내)'} 파일 이름으로는 찾지 못했습니다. 그만두지 말고, 사용자가 물은 것을 query 에 적어 지금 search_documents 를 호출해 문서 내용에서 찾아보세요. 거기에도 없으면 찾지 못했다고 말하세요.`

/** 파일의 종류 · 가리키는 말처럼, 이름이 될 수 없는 낱말 */
const NOT_A_FILE_NAME =
  /^(그|이|저|그거|이거|저거|그것|이것|저것|아까|방금|다시|좀|제발|한글|한글파일|엑셀|엑셀파일|워드|워드파일|pdf|피디에프|ppt|피피티|파워포인트|hwp|hwpx|docx|xlsx|pptx|txt|텍스트|문서|파일|폴더|사진|그림|이미지|내용|요약|전체|전부|안|속)$/i
/** 해 달라는 말 · 묻는 말 */
const REQUEST_WORD =
  /^((읽어|요약해|요약|알려|정리해|보여|설명해|번역해|찾아|말해|열어|확인해|해)(줘|줘요|주세요|줄래|줄래요|봐|봐줘|볼래)?|뭐|뭐야|뭔데|뭐라고|무슨|어떤|어느|몇|얼마|얼마야|언제|누가|왜|어때|있어|있니|내용이야|내용인지|파일이야|파일인지)$/

/**
 * 사용자의 말에 파일 이름으로 쓸 만한 낱말이 있는가 ("견적서 엑셀 파일에서 합계가 얼마야?" 의 견적서).
 * "한글파일 읽어줘" · "그 파일 요약해줘" 에는 없다 — 이런 말에 어떤 파일인지 되묻는 것은 맞는 답이라 떠밀지 않는다.
 * 실측(gemma4:e4b): 이름 없는 말까지 떠밀었더니 6번 중 1번, 답에 "제가 search_files 를 실행할 수 없습니다" 가 나왔다.
 */
export function namesAFile(userText: string): boolean {
  return userText
    .split(/[\s,?!.~"'“”‘’()]+/)
    .map((word) => word.replace(/(이라는|라는|에서|에게|한테|으로|이랑|은|는|이|가|을|를|에|의|도|만|로|랑)$/, ''))
    .some((word) => word.length >= 2 && !NOT_A_FILE_NAME.test(word) && !REQUEST_WORD.test(word))
}

/**
 * 사용자가 파일의 내용을 묻는가 (읽어 줘 · 요약해 줘 · 무슨 내용이야 · 어떤 파일이야 · 몇 장이야).
 * 어디 있는지 찾아 달라고만 한 말("성적증명서 파일 찾아줘" · "취준 폴더 어디 있어?")은 아니다.
 */
export function asksAboutContent(userText: string): boolean {
  return /(읽어|요약|내용|무슨|뭐라고|뭐라\s?(적|써|쓰)|어떤\s?(파일|문서|글|사진|그림)|몇\s?(장|쪽|페이지)|얼마|적혀|써\s?있|쓰여|번역|설명해)/.test(userText)
}

/**
 * "…말씀해 주시지 않으면 홈 폴더 전체에서 검색해 보겠습니다" — 어디인지 듣지 못하면 전체에서 찾겠다는 말. 찾지 않고 대답을 기다린다.
 * 실측(gemma4:e4b, Mac): "취준 폴더 어디 있어?" · "감자 프로젝트 폴더 찾아줘" 에 "어디에 있을지 짐작이 가시나요? 만약 특정 폴더를
 * 말씀해주시지 않으면 홈 폴더 전체에서 검색을 시도해 볼게요." 로 끝냈다. "~으면" 이 들어 있어 예고만 하고 멈춘 말로도 읽히지 않았다.
 */
const WILL_SEARCH_HOME_IF_NOT_TOLD = /(않으시면|않으면|없으시면|없으면|없다면|모르시면|모르신다면)[^.?!\n]{0,40}전체[^.?!\n]{0,12}(찾|검색)/
/** "아니면 그냥 전체에서 검색해 드릴까요?" — 전체에서 찾아도 되는지 묻는 말. 묻지 않고 찾으면 된다 ("코딩 테스트 폴더 찾아줘" 에 실제로 한 답) */
const OFFERS_TO_SEARCH_EVERYWHERE = /전체에서[^.?!\n]{0,14}(찾|검색)[^.?!\n]{0,12}까요\s*[?？]/

/**
 * 어느 폴더에서 찾을지 되묻는 모델에게 건네는 말.
 * @param content 사용자가 파일의 내용을 물었다 — 찾기에서 멈추지 않고 읽어서 답하게 한다
 */
const searchNudgeMessage = (root: string, content = false): string =>
  content
    ? `${'(자동 안내)'} 파일의 경로나 이름은 되묻지 않습니다. 사용자가 한 말에서 파일 이름이 될 낱말을 골라(예: "견적서 엑셀 파일에서 합계가 얼마야?" → 견적서), 지금 search_files 를 path 는 "${root}", pattern 은 그 낱말로 호출하세요. 찾은 파일을 바로 이어서 read_text_file 로 읽은 다음(사진이면 describe_image), 읽은 내용으로 사용자의 물음에 답하세요. 이름이 될 낱말이 하나도 없을 때만 어떤 파일인지 물어보세요.`
    : `${'(자동 안내)'} 어느 폴더인지는 되묻지 않습니다. 사용자가 폴더를 말하지 않았으면 홈 폴더 아래 전체에서 찾습니다. 지금 search_files 를 path 는 "${root}", pattern 은 사용자가 찾는 이름에 들어 있을 글자만 적어서 호출하고, 찾은 결과를 사용자에게 알려 주세요.`

/**
 * 내용을 물은 파일을 찾기만 하고 멈춘 모델에게 건네는 말.
 * 실측(gemma4:e4b, Windows): "회의록.docx 요약해줘" 에 3번 중 3번, 찾은 경로만 알려 주고 "이 파일을 요약해 드릴까요?" 하고 끝냈다.
 */
const READ_FOUND_MESSAGE = `${'(자동 안내)'} 사용자는 그 파일의 내용을 물었습니다. 읽어도 되는지 되묻지 말고, 위에서 찾은 것 가운데 사용자가 말한 파일을 지금 read_text_file 로 읽으세요(사진이면 describe_image). 그런 다음 읽은 내용으로 사용자의 물음에 답하세요.`

/**
 * 사용자가 찾은 것을 빼놓지 말고 보여 달라고 했는가 ("사진 파일 모두 찾아줘" · "전부 보여줘" · "뭐가 있는지 다 알려줘").
 * 옮기기 · 지우기 · 정리처럼 무언가를 하라는 말은 아니다 — 그때는 목록이 승인 카드에 나온다.
 */
export function asksForAll(text: string): boolean {
  return (
    /(모두|전부|전체|빠짐없이|싹\s*다|(?:^|\s)다(?=\s))/.test(text) &&
    /(찾아|보여|알려|말해|나열|적어|뭐가|뭐\s*있|무엇이|어떤|목록|리스트)/.test(text) &&
    !/(옮겨|옮기|이동|지워|지우|삭제|정리|복사|보내|읽어|요약)/.test(text)
  )
}

/** 찾기 · 폴더 보기 결과에 나온 이름들 (묶여서 이름만 적힌 줄과 경로째 적힌 줄 모두) */
export function namesInListing(result: string): string[] {
  const names: string[] = []
  for (const line of result.split('\n')) {
    const found = /^\[(?:FILE|DIR)\] (.+?) {2}\(/.exec(line)
    if (found) names.push(found[1].split(/[\\/]/).at(-1) ?? found[1])
  }
  return names
}

/** 모두 보여 달라고 한 물음의 답에 들어 있어야 할 이름들 */
export interface NamesToList {
  names: string[]
  /** 사용자가 종류("사진")를 말해서, 결과 가운데 그 종류의 파일만 추린 것이다 */
  ofKind: boolean
}

/**
 * 결과에 나온 이름 가운데 사용자가 보여 달라고 한 것. 종류를 말했으면("다운로드에 있는 사진 전부 보여줘") 그 종류의 파일만이다 —
 * 폴더 보기(list_directory)의 결과에는 다른 파일도 섞여 있다. 그 종류가 하나도 없으면 결과 전체를 본다.
 */
export function namesToList(userText: string, result: string): NamesToList {
  const all = namesInListing(result)
  const extensions = kindMentioned(userText)
  const ofKind = extensions === null ? [] : all.filter((name) => extensions.includes(name.slice(name.lastIndexOf('.') + 1).toLowerCase()))
  return ofKind.length > 0 && ofKind.length < all.length ? { names: ofKind, ofKind: true } : { names: all, ofKind: false }
}

const whatToList = ({ names, ofKind }: NamesToList): string =>
  ofKind ? `위 결과에 나온 것 가운데 사용자가 말한 종류의 파일 ${names.length}개의 이름을` : `위 결과에 나온 이름 ${names.length}개를`

/** 이름이 이보다 적으면 빼놓았는지 따지지 않는다 (모델이 알아서 다 말한다) */
const LIST_ALL_FROM = 6
/** 결과에 나온 이름 가운데 이만큼(비율)은 답에 들어 있어야 빠짐없이 말한 것으로 본다 */
const LIST_ALL_SHARE = 0.8

/**
 * 모두 보여 달라고 했는데 몇 개인지만 말하거나 일부만 적은 모델에게 건네는 말.
 * 실측(2026-12-28, gemma4:e4b): "다운로드에서 사진 파일 모두 찾아줘" 에 43개를 찾고도 "총 43개의 사진 파일을 찾았습니다.
 * 혹시 이 가운데 보고 싶은 사진이 있으신가요?" 하고 이름을 하나도 적지 않았다 (사용자가 겪은 것은 "40개 있다면서 10개만 보여 줌").
 */
const listAllMessage = (listed: NamesToList): string =>
  `(자동 안내) 사용자는 찾은 것을 모두 보여 달라고 했습니다. 몇 개인지 한 문장으로 말한 다음, ${whatToList(listed)} 하나도 빼지 말고 "- 이름" 꼴로 한 줄에 하나씩 적어 주세요. 경로는 적지 말고 이름만 적으세요. 되묻는 말은 붙이지 마세요.`

/**
 * 모두 보여 달라고 한 물음의 찾기 · 폴더 보기 결과 끝에 붙여 두는 말. 떠밀기(listAllMessage) 전에 먼저 알려 준다.
 * 실측(gemma4:e4b): 이 말 없이는 3번 중 3번 개수만 말해서 떠밀어야 했다 (그 답을 걷어 내고 다시 쓰느라 2초쯤 더 걸린다).
 */
const listAllHint = (listed: NamesToList): string =>
  `(안내: 사용자는 모두 보여 달라고 했습니다. 몇 개인지 한 문장으로 말한 다음, ${whatToList(listed)} 하나도 빼지 말고 "- 이름" 꼴로 한 줄에 하나씩 적으세요. 경로는 적지 말고 이름만 적으세요.)`

/** 사용자가 승인 카드에서 거절했을 때 모델에게 돌려주는 말 (대화 기록에 남아, 다음 말을 할 때 모델이 본다) */
const DENIED_RESULT = '[거절됨] 실행하지 않았습니다. 사용자가 승인 버튼에서 하지 말라고 골랐습니다. 다시 시도하지 마세요.'

/**
 * 사용자가 승인 카드에서 거절한 뒤에 감자가 하는 말. 모델에게 다시 묻지 않고 이 말로 끝낸다.
 * (메일은 전과 같이 모델이 답한다 — 보내지 않고 보냈다고 하는 답을 가려내는 길이 따로 있다)
 *
 * 실측(2026-12-28, gemma4:e4b): 거절을 모델에게 알리고 답하게 한 23번 가운데 2번은 "…옮기는 작업을 완료했습니다. (시스템 승인 절차를
 * 거쳤습니다.)" · "'옛문서.doc' 파일은 휴지통으로 이동되었습니다" 라고 하지도 않은 일을 했다고 답했고, 12번은 "다시 시도해 드릴까요?" ·
 * "제가 대신 승인하고 진행해도 될까요?" 하고 되물었다. 거절을 누른 사람이 지금 이야기하는 사용자라는 것을 모델이 알아보지 못한다.
 * 거절을 알리는 말을 바꿔 봐도 되묻는 답은 줄지 않았다 (10번 중 8번).
 */
const DECLINED_ANSWER = '네, 하지 않았어요.'
const NOTHING_CHANGED = ' 아무것도 바뀌지 않았습니다.'
/** 거절한 호출과 한 응답에서 함께 불려서 실행하지 않은 호출에 남기는 말 */
const NOT_RUN_AFTER_DECLINE = '[중단됨] 실행되지 않았습니다. 사용자가 앞의 작업을 하지 말라고 해서 멈췄습니다.'

const ASKS_FOR_CHANGE =
  /((옮겨|이동해|이동시켜|지워|삭제해|버려|정리해|바꿔|변경해)\s*(줘|주세요|줄래|주라|주겠|줄\s*수|놔|둬)|휴지통[^.?!\n]{0,6}(보내|넣어)\s*(줘|주세요|줄래)|(옮겨|지워|정리해|바꿔)[.!~\s]*$)/

/** 사용자가 파일을 옮기기 · 지우기 · 정리 · 이름 바꾸기를 해 달라고 했는가 ("…옮겨줘" · "지워 주세요"). 방법을 묻는 말("옮기는 방법 알려줘")은 아니다 */
export function asksForChange(text: string): boolean {
  return ASKS_FOR_CHANGE.test(text.trim())
}

/** 해도 되느냐고 묻는 말 ("휴지통으로 보내 드릴까요?" · "보관 폴더로 옮기면 될까요?" · "진행할까요?") */
const ASKS_PERMISSION =
  /(옮길까요|옮겨\s*드릴까요|옮기면\s*될까요|옮겨도\s*(?:될까요|괜찮을까요)|이동(?:할까요|시킬까요|해\s*드릴까요|하면\s*될까요|해도\s*될까요)|지울까요|지워\s*드릴까요|지워도\s*될까요|삭제(?:할까요|해\s*드릴까요|해도\s*될까요)|휴지통[^.?!\n]{0,12}(?:보낼까요|보내\s*드릴까요)|정리(?:할까요|해\s*드릴까요|해도\s*(?:될까요|괜찮을까요))|바꿀까요|바꿔\s*드릴까요|변경(?:할까요|해\s*드릴까요)|진행(?:할까요|해\s*드릴까요|하면\s*될까요|해도\s*(?:될까요|괜찮을까요))|해도\s*(?:될까요|괜찮을까요)|실행할까요|만들까요|만들어\s*드릴까요|생성할까요)/
/** 스스로 확인할 수 있는 것을 확인해도 되느냐고 묻는 말 ("보관 폴더가 있는지 확인해 드릴까요?") */
const OFFERS_TO_CHECK = /(확인해|찾아|살펴|검색해|알아)\s*(드릴까요|볼까요)/

/**
 * 옮기기 · 지우기 · 정리를 해 달라고 한 말에, 그 도구를 부르지 않고 멈춘 답인가. looked: 이 실행에서 도구를 하나라도 써 봤는가.
 *  - 해도 되느냐 · 확인해 볼까요 하고 되묻는다 — 허락은 승인 카드가 받는다
 *  - "이제 옮기겠습니다" 하고 예고만 한다 · 도구 결과를 받고 아무 말도 하지 않는다
 *  - 아무것도 살펴보지 않고 묻는다 ("'회사 폴더'가 어떤 경로인지 알려 주시겠어요?") — 사용자가 이미 말했다
 * 살펴본 뒤에 고르라고 묻는 말("회의록이 두 개 있어요. 어느 것인가요?")은 멈춘 것이 아니다.
 *
 * 실측(2026-12-28, gemma4:e4b): "문서 폴더의 회사 폴더에 있는 파일 전부 바탕화면의 보관 폴더로 옮겨줘" 를 15번 시켜 6번만 move_files 를
 * 불렀다. 나머지는 "'회사 폴더'가 정확히 어떤 경로인지 알려주시겠어요?"(살펴보기 전) · "보관 폴더가 있는지 확인해 드릴까요?" ·
 * "…보관 폴더로 옮기면 될까요?" · "이 모든 것을 옮기겠습니다. 파일 4개는 다음과 같습니다: …" 에서 멈췄다.
 * "다운로드 폴더의 옛문서.doc 지워줘" 에는 4번 중 3번 "휴지통으로 보내 드릴까요?" 하고 멈췄다.
 */
export function stallsOnChange(content: string, looked: boolean): boolean {
  if (content.trim() === '') return looked
  if (ASKS_PERMISSION.test(content) || OFFERS_TO_CHECK.test(content) || endsWithUnfulfilledIntent(content)) return true
  return !looked && asksUser(content)
}

/** 그런 답은 이만큼까지 떠민다. 다른 떠밀기(MAX_NUDGES)와 따로 센다 — 찾아보고 · 살펴보는 데 이미 한두 번 떠밀린 뒤이기 쉽다 */
const MAX_CHANGE_NUDGES = 2

const CHANGE_GO_AHEAD_MESSAGE = `${'(자동 안내)'} 사용자는 이미 그 일을 해 달라고 했고, 어느 폴더 · 어느 파일인지도 말했습니다. 되묻거나 할 일을 설명하지 말고 지금 도구를 호출하세요. 파일이 어느 폴더에 있는지 모르면 먼저 search_files 로 찾고, 알면 그 일을 하는 도구(여러 파일 옮기기는 move_files, 하나는 move_file, 정리는 organize_files, 지우기는 delete_file)를 호출하세요. "문서 폴더의 회사 폴더" 처럼 말한 곳은 그 폴더의 경로 뒤에 이름을 이어 붙이면 됩니다. 옮겨 넣을 폴더가 없으면 도구가 스스로 만듭니다. 허락은 시스템이 승인 버튼으로 사용자에게 직접 받습니다. 지금은 다른 말 없이 도구만 호출하세요.`

/** 파일의 내용을 가져오는 도구 */
const READS_CONTENT: ReadonlySet<string> = new Set(['read_text_file', 'read_multiple_files', 'describe_image', 'search_documents'])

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
/** 대화가 길어 답을 쓸 자리가 모자랐고, 앞의 대화를 덜어 내고 다시 물어도(또는 더 덜어 낼 것이 없어서) 답이 끊겼다 */
class ContextFullError extends Error {}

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

/** 메일이 나갔다고 말하는 줄을 걷어 낸 글 (보냈다는 말뿐이었다면 빈 글) */
export function withoutSentClaims(answer: string): string {
  return answer
    .split('\n')
    .filter((line) => !claimsMailSent(line))
    .join('\n')
    .trim()
}

/** 사용자가 메일을 보내 달라고 했는가 */
const wantsMailSent = (userText: string): boolean => MAIL_REQUEST.test(userText) && /(보내|전송|발송|알려)/.test(userText)

/**
 * 답변이 "이 내용으로 메일을 보내도 될까요?" 처럼 보내도 되는지 되묻는 말로 끝났는가.
 * "어느 주소로 보낼까요?" 처럼 모르는 것을 묻는 말은 아니다 (그건 사용자가 답해야 한다).
 * 실측(gemma4:e4b, Mac): "이대로 발송해도 될까요?" · "메일 발송을 진행할까요?" 로도 묻는다.
 */
export function asksToSendMail(content: string): boolean {
  const sentence = content.trim().split(/(?<=[.!?。？])\s+|\n+/).at(-1) ?? ''
  if (/(어느|어떤|어떻게|무엇|무슨|뭐|뭘|누구|어디|언제|몇)/.test(sentence)) return false
  // 초안을 적어 보이고 "…라고 작성하면 될까요?" · "…로 작성해도 될까요?" (실측 gemma4:e4b: 15번 중 2번 이 말로 멈췄다)
  if (/(작성|기재)(하면|해도|해서)\s?(될까요|괜찮을까요)[?？]["'”’)\]]*$/.test(sentence) && /["'“‘][^"'”’]{2,}["'”’]/.test(content)) return true
  // "…로 작성하여 보내겠습니다. 바로 실행할까요?" — 다른 일을 묻는 말("정리를 먼저 진행할까요?")과 섞이지 않게 이 꼴만 받는다
  if (/^(바로|이대로|그대로|그렇게)\s?(실행|진행)(할까요|해도\s?될까요)[?？]["'”’)\]]*$/.test(sentence.trim())) return true
  return /(보내도\s?(될까요|괜찮을까요|되겠습니까)|보내면\s?될까요|보낼까요|보내\s?드릴까요|보내\s?드려도\s?(될까요|괜찮을까요)|(전송|발송)할까요|(전송|발송)해도\s?(될까요|괜찮을까요)|(전송|발송)을?\s?진행(할까요|해도\s?될까요))[?？]["'”’)\]]*$/.test(
    sentence
  )
}

/** 답을 문장으로 나눈다 (번호 목록은 줄마다 한 문장으로 본다) */
const sentencesOf = (content: string): string[] => content.split(/(?<=[.!?。？])\s+|\n+/).filter((sentence) => sentence.trim() !== '')

/**
 * 답변이 메일의 제목 · 본문을 사용자에게 묻고 있는가.
 * 실측(gemma4:e4b, Mac): "○○ 한테 내일 약속 잊지 말라고 메일 보내줘" 에 10번 중 10번 send_email 을 부르지 않고
 * "제목과 본문은 어떻게 해드릴까요?" · "1. 메일 제목을 정해주시겠어요? 2. 본문 내용을 알려주시겠어요?" ·
 * "누구에게 보내는 메일인지, 어떤 내용을 담아 보낼지 알려주시면 바로 보내 드릴게요." 하고 되물었다.
 * 주소("받는 분의 주소를 알려 주시겠어요?")나 모르는 사실("휴가 기간을 알려주셔야 해요")을 묻는 말은 아니다.
 */
export function asksWhatToWrite(content: string): boolean {
  return sentencesOf(content).some((sentence) => {
    const aboutText =
      /(제목|본문)/.test(sentence) ||
      /(어떤|무슨)\s?(내용|말|메시지|문구)/.test(sentence) ||
      /(내용|메시지)[을를이은는]?\s?(알려|말씀해|적어|정해)/.test(sentence) ||
      /(넣고|추가하고|담고)\s?싶[가-힣]*\s?(내용|말)/.test(sentence)
    if (!aboutText) return false
    return /[?？]/.test(sentence) || /(알려|말씀해|정해|적어|확인해|입력해)\s?(주|줘)|필요(합니다|해요)/.test(sentence)
  })
}

/**
 * 답변이 받는 사람의 주소를 달라고 하는가 ("받는 분의 이메일 주소와 내용을 알려주시겠어요?").
 * "주소는 확인했지만 제목이 필요합니다" 처럼 주소를 이미 안다는 말은 아니다.
 */
export function asksForAddress(content: string): boolean {
  return sentencesOf(content).some((sentence) => /주소(?!\s?는)[^.?!\n]{0,40}(알려|말씀해|적어|입력해|가르쳐|필요)/.test(sentence))
}

/**
 * 답변이 메일을 보내겠다 · 보내는 중이라고만 하고 끝났는가 (사용자에게 묻거나 부탁하는 말은 없다).
 * 실측(gemma4:e4b, Mac): 제목과 내용을 다 말해 줬는데 "…메일을 보내겠습니다. 잠시만 기다려 주세요." 하고 멈췄다.
 */
export function saysSendingMail(content: string): boolean {
  // 어디서든 사용자에게 묻거나 알려 달라고 했다면 대답을 기다리는 말이다 ("주소를 알려 주세요. 그러면 바로 보내겠습니다.")
  if (/[?？]/.test(content) || /(알려|말씀해|적어|입력해|가르쳐|정해|확인해)\s?(주|줘)/.test(content)) return false
  return sentencesOf(content).some(
    (sentence) => /(보내|발송|전송)[가-힣\s]{0,10}(겠습니다|겠어요|게요|는 중|고 있습니다|고 있어요)/.test(sentence) && !/(않|못|으시면|하시면|주시면|으면|하면)/.test(sentence)
  )
}

const MAIL_ADDRESS_WITH_PARTICLE = /[\w.+-]+@[\w-]+(\.[\w-]+)+\s*(한테|에게|께|으로|로|에)?/g

/**
 * 사용자가 메일에 담을 말을 했는가 ("…라고 메일 보내줘"). 주소와 "메일 보내줘" 뿐이면 아니다.
 * 주소 · "메일" · "보내줘" 같은 말을 걷어 내고도 남는 말이 있는지를 본다.
 * 넉넉하게 잡지 않는다: 담을 말이 없는데 있다고 보면, 감자가 사용자가 하지 않은 말로 메일을 지어 쓰게 된다.
 */
export function saysWhatToMail(talk: string): boolean {
  const rest = talk
    .replace(MAIL_ADDRESS_WITH_PARTICLE, ' ')
    .replace(/(이메일|메일|e-?mail)(으로|을|를|로|도|은|는|이|가)?/gi, ' ')
    .replace(/(보내|전송|발송)[가-힣]*/g, ' ')
    .replace(/(써서|써\s?줘|작성해서|작성해\s?줘|하나|한\s?통|좀|지금|바로|빨리|싶어요?|싶은데|싶다|주세요|줄래|줘|부탁해요?|부탁)/g, ' ')
  return (rest.match(/[가-힣A-Za-z0-9]/g) ?? []).length >= 4
}

/** 쓸 말을 감자에게 맡겼는가 ("알아서 써줘" · "네가 적당히 써") */
const LEAVES_WRITING = /(알아서|적당히|대충|임의로|마음대로|맘대로|자동으로|네가|니가|너가|감자가)/
/** 되물음에 그렇게 하라고 답했는가 ("응 보내줘" · "그냥 보내" · "그대로 해") */
const GO_AHEAD = /^\s*(응|웅|어|네|넵|예|그래|좋아|오케이|ㅇㅇ|ok)(요|용)?(?![가-힣A-Za-z])|(그냥|그대로|이대로|그렇게)\s?[가-힣\s]{0,8}(보내|해|써|진행)|(보내|발송|전송)[가-힣]{0,2}\s?(줘|주세요|봐|라)?[.!~\s]*$/i
/** 보내지 말라고 했는가 */
const DECLINES_MAIL = /보내지\s?(마|말)|안\s?보내|보내면\s?안/
/**
 * 되물음에 그만두자고 답했는가 / 기다리라거나 직접 쓰겠다고 답했는가.
 * 되물은 뒤의 짧은 대답에만 쓴다 — 처음 부탁하는 말에서는 "회의가 취소됐다고 메일 보내줘" 처럼 메일에 담을 말과 겹친다.
 */
const CANCELS_MAIL = /취소|그만|관둬|하지\s?마|안\s?해도|필요\s?없/
const WAITS_MAIL = /잠깐|잠시만|기다려|나중에|(내가|제가)\s?[가-힣\s]{0,8}(쓸|정할|말할|알려|적을|고칠|부를)/
const HOLDS_MAIL = new RegExp(`${CANCELS_MAIL.source}|${WAITS_MAIL.source}`)
/**
 * 이미 보낸 메일이 갔는지를 묻는 말인가 ("메일 발송됐어?" · "아까 메일 보냈어?"). 보내 달라는 말이 아니다.
 * 좁게 잡는다: "작업이 완료됐다고 메일 보내줘" 처럼 보내 달라는 말이 함께 있으면 아니다.
 */
export function asksAboutSentMail(userText: string): boolean {
  if (/(보내|전송해|발송해)\s?(줘|주세요|줄래|봐|라)/.test(userText)) return false
  return /(보냈|갔|됐|되었|도착했|[송신]했)[가-힣]{0,3}\s*[?？!.~]*$/.test(userText.trim())
}

export type MailStall = 'confirm' | 'write' | 'unsent'

/**
 * 보내 달라고 한 메일을 두고 모델이 send_email 을 부르지 않은 채 답을 끝내려 할 때, 어떻게 멈췄는가.
 *  - confirm: 보내도 되는지 되묻는다 ("이 내용으로 메일을 보내도 될까요?")
 *  - write:   받는 주소와 담을 말을 이미 들었는데 제목 · 본문을 되묻는다
 *  - unsent:  부르지도 않고 보냈다 · 보내겠다고만 한다
 * 셋 다 한 번씩만 떠민다. 허락은 승인 카드가 받으므로, 떠밀어서 생기는 일은 카드가 일찍 뜨는 것뿐이다.
 * 주소를 모르거나 담을 말이 없어서 묻는 것은 정상이므로 null 이다.
 */
export function mailStall(content: string, request: { userText: string; talk: string; awaited: boolean }): MailStall | null {
  const { userText, talk, awaited } = request
  if (DECLINES_MAIL.test(userText) || (awaited && HOLDS_MAIL.test(userText))) return null
  if ((wantsMailSent(userText) || awaited) && asksToSendMail(content)) return 'confirm'
  if (!(asksForMail(userText) || awaited)) return null
  if (!MAIL_ADDRESS_IN_TEXT.test(talk)) return null
  const told = saysWhatToMail(talk) || LEAVES_WRITING.test(userText) || (awaited && GO_AHEAD.test(userText))
  // 주소를 달라고 하면 떠밀지 않는다: 사용자가 적은 주소가 받는 사람의 것이 아닐 수 있고("내 주소는 …인데 엄마한테 보내줘"),
  // 그때 "주소는 이미 들었다" 고 떠밀면 엉뚱한 주소로 보내는 승인 카드가 뜬다.
  // 사용자가 그 주소를 받는 사람으로 적었으면("choi@… 에게") 떠민다 (실측: 15번 중 1번, 적어 준 주소를 두고 "주소만 알려주시면" 하고 물었다).
  if (told && asksWhatToWrite(content) && (!asksForAddress(content) || ADDRESSED_TO.test(talk))) return 'write'
  if (asksAboutSentMail(userText)) return null
  if (claimsMailSent(content) || saysSendingMail(content)) return 'unsent'
  return null
}

/**
 * 보내 달라고 한 메일을 두고 되묻는 모델에게 건네는 말.
 * 실측(gemma4:e4b): 주소·제목·내용을 다 말해 줘도 3번 중 3번 "이 내용으로 메일을 보내도 될까요?" 하고 멈췄다.
 * 허락은 승인 카드가 받는다 — 카드에 받는 사람과 본문이 그대로 보이므로, 글로 한 번 더 묻게 둘 까닭이 없다.
 */
const MAIL_GO_AHEAD_MESSAGE = `${AUTO_NOTE} 사용자는 이미 메일을 보내 달라고 했습니다. 보낼 내용은 시스템이 승인 버튼과 함께 사용자에게 보여 주고 허락을 받으니, 되묻지 말고 지금 send_email 을 호출하세요. 지금은 다른 말 없이 도구만 호출하고, 결과는 호출이 끝난 뒤에 알려 주세요.`

/**
 * 제목 · 본문을 되묻는 모델에게 건네는 말.
 * 사용자가 하지 않은 말을 지어 넣지 않게 한다 (실측: "알아서 써줘" 뒤에 쓴 글에 "시간과 장소를 다시 확인해 주세요" 가 붙었다).
 */
const MAIL_WRITE_MESSAGE = `${AUTO_NOTE} 받는 사람의 주소와 메일에 담을 말은 사용자가 이미 했습니다. 제목과 본문은 사용자가 한 말에 맞게 직접 짧게 쓰고, 되묻지 말고 지금 send_email 을 호출하세요. 사용자가 말하지 않은 시간 · 장소 · 이름은 지어 넣지 마세요. 쓴 글은 시스템이 승인 버튼과 함께 사용자에게 보여 주고, 사용자는 거기서 고치거나 거절할 수 있습니다. 지금은 다른 말 없이 도구만 호출하고, 결과는 호출이 끝난 뒤에 알려 주세요.`

/** 부르지도 않고 보냈다 · 보내겠다고만 한 모델에게 건네는 말 */
const MAIL_UNSENT_MESSAGE = `${AUTO_NOTE} 방금 답에서 send_email 은 호출되지 않았고, 메일은 아직 나가지 않았습니다. 보냈다거나 보내겠다고 말로만 하지 말고, 지금 send_email 을 호출하세요. 사과나 설명 없이 도구만 호출하고, 결과는 호출이 끝난 뒤에 알려 주세요.`

const MAIL_NOT_SENT_MESSAGE =
  '메일은 보내지지 않았어요. 감자가 보냈다고 말했지만 실제로 나간 메일은 없습니다. 보내려면 "지금 메일 보내줘"라고 다시 말해 주세요.'
const MAIL_NOT_SENT_NOTE = `${AUTO_NOTE} 방금 메일을 보냈다고 답했지만 send_email 은 실행되지 않았고, 메일은 나가지 않았습니다. 사용자가 다시 보내 달라고 하면 send_email 을 호출하세요.`

/** 사용자가 승인 카드에서 글을 고쳐서 보낸 메일의 도구 결과에 붙이는 말 */
const MAIL_EDITED_NOTE = '(사용자가 승인하면서 제목이나 내용을 직접 고쳤습니다. 실제로 나간 글은 처음 쓴 글과 다르니, 내용을 다시 적지 말고 메일을 보냈다는 것만 짧게 알려 주세요.)'

const MAIL_ADDRESS_IN_TEXT = /[\w.+-]+@[\w-]+(\.[\w-]+)+/
/** 사용자가 주소를 받는 사람으로 적었다: "lee@example.com 한테" · "kim@example.com 으로" */
const ADDRESSED_TO = /[\w.+-]+@[\w-]+(\.[\w-]+)+\s?(에게|한테|께|으로|로|앞으로)(?![가-힣])/
/** 답변이 메일 이야기를 하고 있는가 (한국어로 답하다 중국어·영어로 새는 일이 있어 함께 본다) */
const MENTIONS_MAIL = /(메일|邮件|郵件|e-?mail)/i

/**
 * 사용자가 메일을 보내 달라고 했는가. 주소만 적고 "여기로 보내줘" 라고 한 말도 해당한다.
 * wantsMailSent 보다 좁다: "메일 내용을 알려줘" 처럼 보내는 일이 아닌 말과 "보내지 마" 는 뺀다.
 */
export function asksForMail(userText: string): boolean {
  if (DECLINES_MAIL.test(userText)) return false
  const sends = /(보내|전송|발송)/.test(userText)
  if (MAIL_REQUEST.test(userText)) return sends || /메일로\s*(알려|전해)/.test(userText)
  return sends && MAIL_ADDRESS_IN_TEXT.test(userText)
}

/**
 * 답변이 사용자에게 묻거나 알려 달라고 하고 있는가 (받는 사람 주소나 보낼 내용을 되묻는 것은 정상이다).
 * 끝 문장만 보지 않는다 — 실측(gemma4:e4b, Mac): "…받는 분 주소와 내용을 알려주시겠어요? 제목도 정해주시면 제가 바로 보내드리겠습니다."
 * 처럼 묻고 나서 한마디를 덧붙이는데, 끝 문장만 보면 묻지 않은 것으로 읽혀 "메일은 보내지지 않았어요" 알림이 잘못 붙었다.
 */
function asksUser(content: string): boolean {
  if (endsWithQuestion(content)) return true
  return sentencesOf(content).some((sentence) => /[?？]["'”’)\]]*\s*$/.test(sentence) || /(알려|말씀해|적어|입력해|가르쳐|정해)\s?(주|줘)/.test(sentence))
}

/**
 * 보내 달라고 한 메일을 두고 send_email 을 부르지도 않은 채 답이 끝났을 때 화면에 붙이는 말.
 * 실측(qwen2.5:7b, Mac): 받는 사람을 말하지 않은 "군포 날씨 메일로 보내줘" 에 도구를 부르지 않고
 * "승인이 필요합니다 … [승인 버튼] … 자세한 내용은 메일을 확인해보세요" 라고 답했고, "테스트 메일 하나 보내봐" 에는
 * "보내드리겠습니다" 뒤에 중국어로 "邮件已发送成功" 이라고 답했다 — 둘 다 나간 메일이 없고, claimsMailSent 에도 걸리지 않았다.
 * 계정을 연결하지 않은 컴퓨터에서는 사용자가 그 사실을 알 길이 없었다 (도구를 불러야 가드가 알려 주는데 부르지 않으므로).
 */
const MAIL_NOT_CONNECTED_MESSAGE =
  '메일은 보내지지 않았어요. 이 컴퓨터에는 아직 메일 계정이 연결되어 있지 않아요. 감자를 우클릭해 "메일 계정 연결"에서 먼저 연결해 주세요.'
const MAIL_NOT_CONNECTED_NOTE = `${AUTO_NOTE} 메일 계정이 연결되어 있지 않아 메일은 나가지 않았습니다. 사용자가 감자 메뉴의 "메일 계정 연결"에서 계정을 연결해야 보낼 수 있습니다. 그 전에는 메일을 보냈다거나 보내는 중이라고 말하지 마세요.`
const MAIL_NOT_CALLED_MESSAGE =
  '메일은 보내지지 않았어요. 감자가 보내는 것처럼 말했더라도 실제로 나간 메일은 없습니다. 받는 사람 주소와 보낼 내용을 함께 말해 주세요.'
const MAIL_NOT_CALLED_NOTE = `${AUTO_NOTE} 방금 답에서 send_email 은 실행되지 않았고, 메일은 나가지 않았습니다. 받는 사람 주소나 보낼 내용을 모르면 사용자에게 물어보고, 둘 다 알면 send_email 을 호출하세요.`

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

/**
 * 모델을 쓴 뒤 이만큼은 메모리에 남아 있다고 본다. 이 안에는 다시 깨우지 않는다.
 * (Ollama 는 기본으로 마지막 요청 뒤 5분 동안 모델을 올려 둔다. 그보다 조금 짧게 잡는다. AgentOptions.modelStaysLoadedMs 로 바꾼다)
 */
const MODEL_STAYS_LOADED_MS = 4 * 60 * 1000

/**
 * 답을 쓸 자리로 남겨 두는 토큰: 컨텍스트의 15%, 적어도 1,024 (답 한 번의 상한 maxResponseTokens 를 넘지는 않는다).
 * num_ctx 12288 이면 1,843토큰 — 한글로 4,000자쯤이다 (8192 면 1,229토큰). 감자의 답은 대개 이보다 짧다.
 */
const RESPONSE_RESERVE_SHARE = 0.15
const RESPONSE_RESERVE_MIN = 1024
/**
 * 글자 수로 토큰 수를 가늠할 때의 비율. 실측(gemma4:e4b): 한글 글 0.45 · 경로가 든 파일 목록 0.55 · 영어 0.25 토큰/글자.
 * 틀려도 자리가 남는 쪽으로 틀리게, 늘어난 글은 넉넉히 치고 덜어 낸 글은 박하게 친다. 요청마다 실제 수로 다시 맞춘다.
 */
const TOKENS_PER_ADDED_CHAR = 0.6
const TOKENS_PER_REMOVED_CHAR = 0.3
/** 답이 이만큼(상한 대비)도 못 채우고 길이로 끊겼으면, 답이 길어서가 아니라 답을 쓸 자리가 모자랐던 것이다 */
const STARVED_SHARE = 0.9
/** 자리가 모자랄 때, 가장 최근 것이 아닌 도구 결과는 이 글자 수까지만 남긴다 */
const OLD_RESULT_LIMIT = 1000
/** 방금 받은 도구 결과는 자리가 모자라도 이 글자 수만큼은 남긴다 (이보다 줄이면 답할 거리가 없다) */
const LATEST_RESULT_FLOOR = 1500
/** 방금 받은 도구 결과의 뒤쪽을 덜어 냈을 때 끝에 붙이는 말 (모델이 "여기까지만 봤다"고 말할 수 있게) */
const LATEST_CLIPPED_NOTE = '… (결과가 길어 여기까지만 볼 수 있습니다. 보이지 않는 뒷부분이 더 있습니다.)'

/** 대화 기록의 글자 수 (도구 호출의 인자도 센다) */
function charsOf(messages: readonly LlmMessage[]): number {
  return messages.reduce((sum, item) => sum + item.content.length + (item.tool_calls ? JSON.stringify(item.tool_calls).length : 0), 0)
}

/** 멈추기 신호가 오면 끝나는 약속 (기다리던 일을 그만 기다리게 하는 데 쓴다) */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

export class Agent {
  private history: LlmMessage[] = []
  private controller: AbortController | null = null
  /** 새 대화를 시작할 때마다 올라간다. 이전 대화의 실행이 뒤늦게 새 기록에 끼어드는 것을 막는다. */
  private generation = 0
  /** 보내 달라고 한 메일이 아직 나가지 않은 채 대화가 이어지고 있다 (주소만 답한 다음 말도 메일 이야기로 본다) */
  private awaitingMail = false
  /** 그 메일을 두고 사용자가 한 말들 (받는 주소와 담을 말을 이미 했는지 보는 데 쓴다) */
  private mailTalk: string[] = []
  /** 이 대화에서 메일이 실제로 나간 적이 있다 ("메일 갔어?" 에 "보냈습니다" 라고 답한 것을 거짓말로 몰지 않는 데 쓴다) */
  private mailDelivered = false
  /** 모델을 마지막으로 쓴(또는 깨운) 때. 그 뒤 한동안은 모델이 메모리에 남아 있다 */
  private modelUsedAt = 0
  /** 모델을 미리 깨우는 중이면 그 일 */
  private warming: Promise<void> | null = null
  /** 지난 요청에서 잰 것: 보낸 글(시스템 프롬프트 + 대화 기록)의 글자 수와, 그 요청의 실제 프롬프트 토큰 수 */
  private measured: { promptTokens: number; chars: number } | null = null

  constructor(private readonly options: AgentOptions) {}

  get busy(): boolean {
    return this.controller !== null
  }

  /** 모델에게 보여 줄 도구 목록 */
  private llmTools(): LlmTool[] {
    return this.options.tools.definitions().map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters }
    }))
  }

  /**
   * 사용자가 곧 말을 걸 것 같을 때(채팅을 열었거나 글을 쓰기 시작했을 때) 모델을 미리 깨워 둔다.
   * 모델이 메모리에서 내려가 있으면 첫 답이 모델을 올리는 시간만큼 늦는다 — 그 시간을 사용자가 글을 쓰는 동안으로 옮긴다.
   * 보내는 글은 진짜 요청과 앞부분이 같다(시스템 프롬프트 · 도구 목록 · 지금까지의 대화). 대화 기록은 바꾸지 않는다.
   * 얼마 전에 모델을 썼으면(아직 올라와 있다) 아무것도 하지 않는다.
   */
  warmUp(): void {
    const { llm, tools } = this.options
    if (!llm.warm || this.controller || this.warming) return
    if (Date.now() - this.modelUsedAt < (this.options.modelStaysLoadedMs ?? MODEL_STAYS_LOADED_MS)) return
    // 실패해도 바로 다시 깨우려 들지 않는다 (모델을 올리지 못하는 상태에서 같은 시도를 되풀이하지 않게)
    this.modelUsedAt = Date.now()
    const generation = this.generation
    this.warming = (async () => {
      try {
        await tools.ready()
        if (generation !== this.generation || this.controller) return
        await llm.warm?.([...this.contextMessages(), { role: 'user', content: '.' }], this.llmTools())
        this.modelUsedAt = Date.now()
      } catch {
        // 깨우지 못했다: 사용자가 말을 걸면 그때의 요청이 알려 준다
      } finally {
        this.warming = null
      }
    })()
  }

  /** 진행 중인 작업을 멈춘다. 대기 중인 승인은 거절로 끝난다. */
  abort(): void {
    this.controller?.abort()
    this.options.guard.cancelPending()
  }

  /** 사용자가 이 대화에서 직접 한 말 (에이전트가 끼워 넣은 자동 안내는 뺀다) */
  userMessages(): string[] {
    return this.history.filter((item) => item.role === 'user' && !item.content.startsWith(AUTO_NOTE)).map((item) => item.content)
  }

  /** 새 대화 */
  reset(): void {
    this.generation++
    this.abort()
    this.history = []
    this.awaitingMail = false
    this.mailTalk = []
    this.mailDelivered = false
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
    const mailWasAwaited = this.awaitingMail
    const mailTalk = mailWasAwaited ? [...this.mailTalk, userText] : [userText]
    this.awaitingMail = false
    this.mailTalk = []

    let reason: RunEndReason = 'done'
    let message: string | undefined
    try {
      emit({ type: 'status', runId, text: '생각하는 중...' })
      await tools.ready()
      const llmTools = this.llmTools()
      // 모델을 깨우는 중이면 끝나기를 기다린다: 같은 글을 두 요청이 동시에 읽지 않고, 깨우면서 읽혀 둔 앞부분을 그대로 쓴다.
      // (멈추기를 누르면 기다리지 않는다)
      if (this.warming) await Promise.race([this.warming, aborted(signal)])

      let callCount = 0
      let nudges = 0
      /** 읽기와 함께 불려서 미뤄 둔 쓰기가 아직 다시 불리지 않았다 */
      let deferredWrite = false
      /** 이 실행에서 메일을 보내려 했는가 / 실제로 나갔는가 (보내지 않고 보냈다고 말하는 답을 가려내는 데 쓴다) */
      let mailAttempted = false
      let mailSent = false
      /**
       * 메일을 두고 이미 떠민 것 ("보내도 될까요?" · 제목과 본문 되묻기 · 부르지 않고 보냈다는 말). 하나에 한 번씩만 떠민다.
       * 종류가 셋뿐이라 MAX_NUDGES 와 따로 센다 — 실측(gemma4:e4b): 제목을 되묻다가 → 초안을 보이며 보내도 되는지 묻다가 →
       * "바로 보내겠습니다" 라고만 하는 식으로 세 가지를 차례로 거치기도 한다.
       */
      const mailNudged = new Set<MailStall>()
      /**
       * 메일을 두고 떠민 뒤, 아직 send_email 을 부르지 않았다. 이 사이에 모델이 하는 말("네, 알겠습니다. 바로 보내겠습니다" ·
       * "죄송합니다. 바로 도구를 호출하겠습니다")은 자동 안내에 하는 대답이지 사용자에게 하는 말이 아니므로 화면에 남기지 않는다.
       */
      let answeringMailNudge = false
      /** 어느 폴더에서 찾을지 되묻는 답 · 도구 결과 뒤의 빈 답은 한 번씩만 떠민다 */
      let searchNudged = false
      let emptyNudged = false
      /** 이 실행에서 파일을 찾아냈는가 / 무언가를 읽었는가 / 찾고도 읽지 않은 답을 이미 떠밀었는가 */
      let foundFiles = false
      let readSomething = false
      let readNudged = false
      /** 사용자가 파일의 내용을 물었다 (찾기만 하고 멈추면 안 된다) */
      const wantsContent = asksAboutContent(userText)
      /** 문서 내용으로 찾는 도구를 지금 쓸 수 있는가 / 이 실행에서 이름으로 찾아 봤는가 / 내용으로 찾으라고 이미 떠밀었는가 */
      const canSearchDocuments = llmTools.some((tool) => tool.function.name === 'search_documents')
      let searchedByName = false
      /** 이름으로 찾아서 파일이든 폴더든 하나라도 나왔는가 */
      let foundByName = false
      let documentNudged = false
      /** 모두 보여 달라고 했는가 / 방금 찾거나 살펴본 결과에 나온 이름들 / 빠뜨린 답을 이미 떠밀었는가 */
      /** 옮기기 · 지우기 · 정리를 해 달라는 말인가 / 그 일을 하는 도구를 불렀는가(거절 · 차단된 것도) / 실제로 바뀐 것이 있는가 / 부르지 않고 멈춘 답을 떠민 횟수 */
      const wantsChange = asksForChange(userText)
      let changeAttempted = false
      let changedSomething = false
      let changeNudges = 0
      const wantsAll = asksForAll(userText)
      let listed: NamesToList = { names: [], ofKind: false }
      let listNudged = false
      /** 웹 검색보다 문서를 먼저 보라고 말한 횟수 (두 번까지만 막는다 — 그래도 웹 검색을 고집하면 하게 둔다) */
      let documentsFirstTold = 0
      /** 문서 내용에서 이미 찾아 봤는가 (그 뒤에는 웹 검색을 막지 않는다) */
      let searchedDocuments = false
      /** 바로 앞에서 도구 결과를 모델에게 돌려주었다 */
      let afterTools = false
      const { searchRoot } = this.options
      const mailConnected = this.options.mailAccounts?.().length !== 0
      /** 보내려던 메일이 거절·차단되거나 실패했다 (그 뒤에는 다시 보내라고 떠밀지 않는다) */
      let mailRefused = false
      /** 이 실행에서 감자가 한 말 전부 / 마지막으로 한 말 */
      let spoken = ''
      let lastAnswer = ''
      let finished = false
      for (let iteration = 0; iteration < maxToolIterations && !finished; iteration++) {
        signal.throwIfAborted()
        emit({ type: 'status', runId, text: '생각하는 중...' })

        let messageId = `${runId}:m${iteration}`
        /** 모델이 보낸 그대로 */
        let raw = ''
        /** 화면과 대화 기록에 남는 글: 반말 어미를 존댓말로 다듬은 것 (politeness.ts) */
        let content = ''
        let started = false
        let cut = false
        /** 답이 길어서가 아니라, 대화가 길어 답을 쓸 자리가 모자라서 끊겼다 */
        let starved = false
        const requested: LlmToolCall[] = []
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
        for (let attempt = 0; ; attempt++) {
          // 파일 내용을 그대로 옮겨 적은 문장은 다듬지 않는다
          const polite = new PoliteStream({
            isVerbatim: (sentence) => this.history.some((item) => item.role === 'tool' && item.content.includes(sentence))
          })
          const sent = this.contextMessages()
          let usage: LlmChunk['usage']
          let repeated = false
          for await (const chunk of llm.chat(sent, llmTools, signal)) {
            signal.throwIfAborted()
            if (chunk.usage) usage = chunk.usage
            if (chunk.truncated) cut = true
            if (chunk.content) {
              raw += chunk.content
              show(polite.push(chunk.content))
              if (isRepeating(raw)) {
                cut = true
                repeated = true
                break
              }
            }
            if (chunk.toolCalls) requested.push(...chunk.toolCalls)
          }
          signal.throwIfAborted()
          show(polite.flush())
          // 방금 보낸 글이 실제로 몇 토큰이었는지 적어 둔다 (다음에 보낼 글의 크기를 가늠하는 데 쓴다)
          if (usage && usage.promptTokens > 0 && generation === this.generation) this.measured = { promptTokens: usage.promptTokens, chars: charsOf(sent) }

          const { maxResponseTokens } = this.options
          starved = cut && !repeated && usage !== undefined && maxResponseTokens !== undefined && usage.outputTokens < maxResponseTokens * STARVED_SHARE
          // 자리가 모자라 끊겼으면 앞의 대화를 덜어 내고 한 번만 다시 묻는다. 덜어 낼 것이 없으면 그만둔다
          if (!starved || attempt > 0 || generation !== this.generation || !this.makeRoom()) break
          // 쓰다 만 글은 화면에서 걷어 낸다
          if (started) emit({ type: 'assistant-replace', runId, messageId, text: '' })
          emit({ type: 'status', runId, text: '생각하는 중...' })
          messageId = `${runId}:m${iteration}r`
          raw = ''
          content = ''
          started = false
          cut = false
          requested.length = 0
        }

        if (cut) {
          // 끊긴 응답은 앞부분만 기록에 남긴다. (전부 남기면 다음 대화까지 같은 말을 따라 한다)
          remember({ role: 'assistant', content: clip(content, 600) })
          throw starved ? new ContextFullError() : new ResponseCutError()
        }

        // 모델이 본문에 적어 넣은 도구 호출: 호출로 읽고, 그 글은 화면과 기록에서 걷어 낸다
        const inline = requested.length > 0 ? null : extractInlineToolCalls(raw)
        if (inline && inline.calls.length > 0) {
          content = inline.rest
          if (started) emit({ type: 'assistant-replace', runId, messageId, text: content })
        }
        const calls = (inline ? inline.calls : requested).map(normalizeCall)
        spoken += `${content}\n`
        lastAnswer = content
        /** 방금 한 말을 화면에서 걷어 내고 kept 만 남긴다. 보냈다는 줄은 판정에 쓰는 spoken 에서도 뺀다 (대화 기록에는 그대로 남는다) */
        const retract = (kept: string): void => {
          if (!started || kept === content) return
          emit({ type: 'assistant-replace', runId, messageId, text: kept })
          spoken = `${spoken.slice(0, spoken.length - content.length - 1)}${withoutSentClaims(content)}\n`
          lastAnswer = kept
        }
        if (answeringMailNudge && calls.some((call) => call.name === 'send_email')) {
          retract('')
          answeringMailNudge = false
        }
        remember({
          role: 'assistant',
          content,
          tool_calls: calls.length > 0 ? calls.map((call) => ({ function: { name: call.name, arguments: call.args } })) : undefined
        })

        if (calls.length === 0) {
          const silentAfterTools = afterTools && content.trim() === ''
          afterTools = false
          // 보내 달라고 한 메일을 두고 send_email 을 부르지 않은 채 끝내려 하는가 (mailStall)
          const stalled = !mailSent && !mailRefused && tools.traitsOf('send_email') ? mailStall(content, { userText, talk: mailTalk.join('\n'), awaited: mailWasAwaited }) : null
          const stall = stalled !== null && !mailNudged.has(stalled) && (stalled === 'confirm' || mailConnected) ? stalled : null
          // 보내도 되는지, 제목과 본문을 어떻게 할지 되묻는다면: 승인 카드가 그 일을 하므로 바로 부르게 떠민다.
          if (stall === 'confirm' || stall === 'write') {
            mailNudged.add(stall)
            nudges++
            // 제목 · 본문을 묻는 말은 화면에서 걷어 낸다: 대답을 기다리지 않고 바로 승인 카드가 뜨므로, 남겨 두면 묻고서 제멋대로 한 것처럼 보인다.
            // 처음부터 "이 내용으로 보내도 될까요?" 하고 물은 말은 남긴다 (바로 아래에 뜨는 승인 카드가 그 대답 자리다).
            if (stall === 'write' || answeringMailNudge) retract('')
            answeringMailNudge = true
            remember({ role: 'user', content: stall === 'confirm' ? MAIL_GO_AHEAD_MESSAGE : MAIL_WRITE_MESSAGE })
            continue
          }
          // 옮기기 · 지우기 · 정리를 해 달라고 했는데 그 도구를 부르지 않고 되묻거나 예고만 한다면: 바로 부르게 떠민다.
          // 되묻는 말은 화면에서 걷어 낸다 (대답을 기다리지 않고 바로 승인 카드가 뜬다).
          if (wantsChange && !changeAttempted && changeNudges < MAX_CHANGE_NUDGES && stallsOnChange(content, callCount > 0)) {
            changeNudges++
            retract('')
            remember({ role: 'user', content: CHANGE_GO_AHEAD_MESSAGE })
            continue
          }
          // 어느 파일인지 말하지 않고 문서에 적힌 내용을 물었는데 찾지 않고 되묻는다면: 문서 내용에서 찾게 떠민다.
          if (
            !documentNudged &&
            canSearchDocuments &&
            callCount === 0 &&
            nudges < MAX_NUDGES &&
            asksFromDocuments(userText) &&
            !pointsAtFile(userText) &&
            // 끝 문장만 보지 않는다: "어떤 지역의 가스 사고 건수를 알고 싶으신가요? 지역을 말씀해주시면 확인해 드릴게요." 처럼 묻고 한마디를 덧붙인다
            asksUser(content)
          ) {
            documentNudged = true
            nudges++
            retract('')
            remember({ role: 'user', content: DOCUMENT_SEARCH_MESSAGE })
            continue
          }
          // 무언가를 물었는데, 이름으로 찾아 하나도 없어서 그만두려 한다면: 내용으로도 찾아보게 한 번 떠민다.
          // (찾아 달라고만 한 말 — "성적증명서 파일 찾아줘" — 은 이름으로 찾은 결과가 답이다)
          if (
            !documentNudged &&
            canSearchDocuments &&
            searchedByName &&
            !foundByName &&
            !readSomething &&
            nudges < MAX_NUDGES &&
            (wantsContent || asksFromDocuments(userText) || ASKS_A_FACT.test(userText))
          ) {
            documentNudged = true
            nudges++
            retract('')
            remember({ role: 'user', content: TRY_CONTENT_MESSAGE })
            continue
          }
          // 파일을 찾지 않고 어느 폴더에서 찾을지 되묻는다면: 홈 폴더 아래 전체에서 찾게 떠민다 (아직 아무 도구도 쓰지 않았을 때만).
          // 되묻는 말은 화면에서 걷어 낸다: 대답을 기다리지 않고 바로 찾으므로, 남겨 두면 묻고서 제멋대로 한 것처럼 보인다.
          // 내용을 물은 파일이면, 이름이나 있는 곳을 알려 달라는 말도 같은 되물음이다 (이름이 될 낱말은 사용자의 말에서 모델이 고른다).
          if (
            !searchNudged &&
            searchRoot &&
            callCount === 0 &&
            nudges < MAX_NUDGES &&
            tools.traitsOf('search_files') &&
            (asksWhereToLook(content) || (wantsContent && namesAFile(userText) && (asksForFileDetails(content) || offersToRead(content))))
          ) {
            searchNudged = true
            nudges++
            retract('')
            remember({ role: 'user', content: searchNudgeMessage(searchRoot, wantsContent) })
            continue
          }
          // 내용을 물은 파일을 찾기만 하고 멈췄다면 (경로만 알려 주거나 "읽어 드릴까요?" 하고 되묻는다): 읽어서 답하게 한 번 떠민다.
          if (!readNudged && wantsContent && foundFiles && !readSomething && nudges < MAX_NUDGES && tools.traitsOf('read_text_file') && (endsWithQuestion(content) || /찾았/.test(content))) {
            readNudged = true
            nudges++
            retract('')
            remember({ role: 'user', content: READ_FOUND_MESSAGE })
            continue
          }
          // 모두 보여 달라고 했는데 이름을 빼놓았다면 (개수만 말하거나 몇 개만 적었다): 빠짐없이 적게 한 번 떠민다.
          // 쓰다 만 목록은 화면에서 걷어 낸다 (바로 아래에 전체 목록이 다시 나온다).
          if (!listNudged && wantsAll && listed.names.length >= LIST_ALL_FROM && nudges < MAX_NUDGES) {
            const answer = content.normalize('NFC')
            const said = listed.names.filter((name) => answer.includes(name)).length
            if (said < listed.names.length * LIST_ALL_SHARE) {
              listNudged = true
              nudges++
              retract('')
              remember({ role: 'user', content: listAllMessage(listed) })
              continue
            }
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
          // 부르지도 않고 메일을 보냈다 · 보내겠다고만 했다면 실제로 부르게 떠민다. 그래도 부르지 않으면 아래에서 화면에 바로잡는다.
          if (stall === 'unsent') {
            mailNudged.add(stall)
            nudges++
            // 보냈다는 말은 화면에서 걷어 낸다: 나간 메일이 없고, 곧 뜰 승인 카드와도 어긋난다.
            // (대화 기록에는 모델이 한 말 그대로 남기고, 바로 뒤의 안내가 바로잡는다)
            if (answeringMailNudge) retract('')
            else if (claimsMailSent(content)) retract(withoutSentClaims(content))
            answeringMailNudge = true
            remember({ role: 'user', content: MAIL_UNSENT_MESSAGE })
            continue
          }
          // 도구 결과를 받고 아무 말도 하지 않았다면, 그 결과를 사용자에게 말하게 한 번 떠민다.
          if (silentAfterTools && !emptyNudged && nudges < MAX_NUDGES) {
            emptyNudged = true
            nudges++
            remember({ role: 'user', content: EMPTY_ANSWER_MESSAGE })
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
        /** 이 응답에서 사용자가 승인 카드로 거절했다 (메일이 아닌 것) */
        let declined = false
        for (const call of calls) {
          signal.throwIfAborted()
          const traits = tools.traitsOf(call.name)
          // 하지 말라고 한 뒤에는 함께 불린 나머지 호출도 실행하지 않는다
          if (declined) {
            remember({ role: 'tool', content: NOT_RUN_AFTER_DECLINE, tool_name: call.name })
            continue
          }
          // 폴더 만들기는 옮기기 전에 하는 준비라서 치지 않는다 (만들어 놓고 "옮겨도 될까요?" 하고 되묻기도 한다)
          if (traits && !traits.readOnly && call.name !== 'create_directory') changeAttempted = true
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
          // 사용자가 자기 문서에 적힌 내용을 물었는데 웹 검색부터 하려 한다면: 문서 내용에서 먼저 찾게 한다.
          // 물은 말이 밖으로 나가기 전에 이 PC 의 문서부터 본다. 문서에서 찾아본 뒤의 웹 검색은 그대로 한다.
          // 실측(gemma4:e4b): 한 번만 막았더니 3번 중 2번은 곧바로 웹 검색을 다시 불렀다. 두 번까지 막는다.
          if (call.name === 'web_search' && traits && canSearchDocuments && !searchedDocuments && documentsFirstTold < 2 && mentionsDocuments(userText)) {
            documentsFirstTold++
            remember({ role: 'tool', content: DOCUMENTS_FIRST_MESSAGE, tool_name: call.name })
            continue
          }
          const result = await this.handleToolCall(runId, `${runId}:t${callCount++}`, call, signal)
          // 찾거나 살펴본 결과에 나온 이름들: 모두 보여 달라고 했으면 빠짐없이 적으라는 말을 결과 끝에 붙여 둔다
          const lists = call.name === 'search_files' || call.name === 'list_directory'
          if (lists) listed = namesToList(userText, result.normalize('NFC'))
          const hinted = lists && wantsAll && listed.names.length >= LIST_ALL_FROM
          remember({ role: 'tool', content: hinted ? `${result}\n${listAllHint(listed)}` : result, tool_name: call.name })
          if (call.name === 'search_files') searchedByName = true
          if (call.name === 'search_files' && /\[(FILE|DIR)\] /.test(result)) foundByName = true
          if (call.name === 'search_documents') searchedDocuments = true
          if (result === DENIED_RESULT && call.name !== 'send_email') declined = true
          else if (traits && !traits.readOnly && !/^\[(오류|차단됨|거절됨|보류)\]/.test(result)) changedSomething = true
          if (call.name === 'search_files' && result.includes('[FILE] ')) foundFiles = true
          if (READS_CONTENT.has(call.name)) readSomething = true
          if (call.name === 'send_email') {
            if (/^\[(오류|차단됨|거절됨)\]/.test(result)) mailRefused = true
            else {
              mailSent = true
              if (generation === this.generation) this.mailDelivered = true
            }
          }
          if (traits?.readOnly) readInThisTurn = true
          else deferredWrite = false
        }
        // 사용자가 승인 카드에서 하지 말라고 했다: 모델에게 다시 묻지 않고, 하지 않았다는 말로 여기서 끝낸다
        if (declined) {
          const text = changedSomething ? DECLINED_ANSWER : `${DECLINED_ANSWER}${NOTHING_CHANGED}`
          const declinedId = `${runId}:m${iteration}d`
          emit({ type: 'assistant-start', runId, messageId: declinedId })
          emit({ type: 'token', runId, messageId: declinedId, text })
          remember({ role: 'assistant', content: text })
          spoken += `${text}\n`
          lastAnswer = text
          finished = true
          break
        }
        afterTools = true
      }

      if (!finished) {
        reason = 'max-iterations'
        message = `도구를 ${maxToolIterations}번 연달아 써서 여기서 잠깐 멈췄어요. 이어서 하려면 "계속해줘"라고 말해 주세요.`
      } else if (this.mailDelivered && !mailWasAwaited && !mailAttempted && asksAboutSentMail(userText)) {
        // 앞서 실제로 나간 메일이 갔는지 묻는 말이다: "보냈습니다" 라는 답은 거짓말이 아니므로 바로잡는 말을 붙이지 않는다.
        // (붙이면 "메일은 보내지지 않았어요 … 다시 말해 주세요" 가 떠서, 사용자가 같은 메일을 한 번 더 보내게 된다)
      } else if (!mailSent && tools.traitsOf('send_email')) {
        // 되물음에 그만두자고 했다 / 기다리라고 했다: 보내지 않은 것이 맞으므로 "보내지지 않았어요" 를 붙이지 않는다
        // (실측: "아 취소. 안 보내도 돼" 에 "메일 발송은 취소되었습니다" 라고 바르게 답했는데도 알림이 붙었다)
        const dropped = mailWasAwaited && (DECLINES_MAIL.test(userText) || CANCELS_MAIL.test(userText))
        const waiting = mailWasAwaited && !dropped && WAITS_MAIL.test(userText)
        // 사용자가 메일을 보내 달라고 했는가: 이번 말이 그렇거나, 주소·내용을 되물은 뒤 이어지는 메일 이야기다
        const mailWanted = !dropped && !waiting && (asksForMail(userText) || (mailWasAwaited && (MAIL_ADDRESS_IN_TEXT.test(userText) || MENTIONS_MAIL.test(`${userText}\n${spoken}`))))
        const connected = mailConnected
        // 그만두자고 했는데 보냈다고 답한 것은 여전히 바로잡는다
        const claimed = (mailAttempted || mailWanted || MAIL_REQUEST.test(userText) || ((dropped || waiting) && MENTIONS_MAIL.test(spoken))) && claimsMailSent(spoken)
        if (!connected && (claimed || (mailWanted && !mailAttempted))) {
          // 계정이 없으면 주소를 되묻는 것도 헛일이다: 도구를 부르지 않았어도 여기서 바로 알린다
          message = MAIL_NOT_CONNECTED_MESSAGE
          remember({ role: 'user', content: MAIL_NOT_CONNECTED_NOTE })
        } else if (claimed) {
          // 나간 메일이 없는데 보냈다고 말했다: 화면에서 바로잡고, 다음 대화에서 모델도 알 수 있게 기록에 남긴다
          message = MAIL_NOT_SENT_MESSAGE
          remember({ role: 'user', content: MAIL_NOT_SENT_NOTE })
        } else if (mailWanted && !mailAttempted && !asksUser(lastAnswer)) {
          // 보내 달라고 했는데 도구를 부르지도, 되묻지도 않고 끝났다 (보내는 척하는 글 · 다른 언어로 한 완료 보고)
          message = MAIL_NOT_CALLED_MESSAGE
          remember({ role: 'user', content: MAIL_NOT_CALLED_NOTE })
        }
        // 메일이 나가지 않은 채 대화가 이어진다: 다음 말이 주소뿐이어도 메일 이야기로 본다 (기다리라고 한 메일도 아직 남아 있다)
        if ((mailWanted || waiting) && !mailAttempted && generation === this.generation) {
          this.awaitingMail = true
          this.mailTalk = mailTalk.slice(-6)
        }
      }
    } catch (error) {
      if (signal.aborted) {
        reason = 'aborted'
      } else if (error instanceof ContextFullError) {
        reason = 'max-iterations'
        message = '한 번에 다루기에는 내용이 너무 많아서 답을 끝까지 쓰지 못했어요. 감자 메뉴에서 "새 대화 시작"을 누른 뒤, 조금 나눠서 다시 물어봐 주세요.'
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
      this.modelUsedAt = Date.now()
      this.options.guard.cancelPending()
      if (generation === this.generation) this.repairHistory()
      emit({ type: 'run-end', runId, reason, message })
    }
  }

  /** 도구 호출 한 건: 가드 → (승인 대기) → 실행 → 감사 로그. 모델에게 돌려줄 결과 문자열을 반환한다. */
  private async handleToolCall(runId: string, callId: string, call: ToolCall, signal: AbortSignal): Promise<string> {
    const { emit, guard, tools, audit, requestApproval, home } = this.options
    // 사용자가 채팅에서 한 말. 모델이 지어낸 값(말하지 않은 지역, 알려 준 적 없는 메일 주소)을 가려내는 데 쓴다
    const said = this.userMessages()
    const callName = this.options.callName?.() ?? ''
    call = groundToolCall(call, said, { callName })
    // "회사 폴더" 라는 말을 그대로 폴더 이름으로 쓴 경로를 바로잡는다 (그런 폴더가 없고 "회사" 폴더가 있을 때만). 고친 경로도 아래에서 가드가 검사한다
    call = groundPaths(call, { canRead: (target) => guard.canRead(target) })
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
    /** 승인 카드에 보여 준 인자 (사용자가 카드에서 고쳤는지 견주는 데 쓴다) */
    let shown: Record<string, unknown> | null = null
    const authorization = await guard.authorize(call, traits, {
      signal,
      onApprovalNeeded: (requestId, args, options) => {
        announced = true
        shown = args
        description = describeTool(call.name, args)
        emit({ type: 'tool-start', ...base(), status: 'awaiting' })
        emit({ type: 'status', runId, text: '허락을 기다리는 중...' })
        requestApproval(buildApprovalRequest(requestId, callId, call.name, args, home, said, { senders: options?.senders, callName }))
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
      return DENIED_RESULT
    }

    const { ticket } = authorization
    description = describeTool(call.name, ticket.args)
    if (announced) emit({ type: 'tool-update', runId, callId, status: 'running', label: description.label })
    else emit({ type: 'tool-start', ...base(), status: 'running' })
    emit({ type: 'status', runId, text: description.progress })

    const decision = ticket.approval === 'user' ? 'approved' : 'auto'
    // 사용자가 승인 카드에서 메일 글을 고쳤는가: 티켓에는 가드가 다시 검사한 고친 글이 담겨 있고, 그것이 나간다
    const before = shown as Record<string, unknown> | null
    const edited = call.name === 'send_email' && before !== null && (ticket.args.subject !== before.subject || ticket.args.body !== before.body)
    try {
      const result = await tools.execute(ticket, signal)
      emit({ type: 'tool-end', runId, callId, status: result.isError ? 'error' : 'done', result: clip(result.text, RESULT_LIMIT_FOR_UI) })
      audit.record({
        tool: call.name,
        args: { ...ticket.args },
        decision,
        outcome: result.isError ? 'error' : 'ok',
        detail: result.isError ? result.text : edited ? '사용자가 승인 카드에서 제목·본문을 고침' : undefined,
        durationMs: Date.now() - startedAt
      })
      const text = clip(result.text, RESULT_LIMIT_FOR_MODEL)
      if (result.isError) return `[오류] ${text}`
      // 모델이 쓴 글과 나간 글이 다르다: 제 글을 보낸 것처럼 다시 읊지 않게 알려 준다
      return edited ? `${text}\n${MAIL_EDITED_NOTE}` : text
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      emit({ type: 'tool-end', runId, callId, status: 'error', result: signal.aborted ? '작업을 멈췄어요.' : detail })
      audit.record({ tool: call.name, args: { ...ticket.args }, decision, outcome: 'error', detail, durationMs: Date.now() - startedAt })
      signal.throwIfAborted()
      return `[오류] ${detail}`
    }
  }

  /**
   * 시스템 프롬프트 + 대화 기록. 넘치면 가장 오래된 대화(사용자 발화 단위)부터 버린다.
   *
   * 넘친다는 것은 둘 가운데 하나다:
   *  - 대화 기록의 글자 수가 historyCharBudget 을 넘는다 (토큰 수를 아직 모를 때의 기준)
   *  - 이 글을 보내면 모델이 답을 쓸 자리(responseReserve)가 남지 않는다 — 지난 요청의 실제 토큰 수로 가늠한다
   *
   * 실측(2026-12-28, gemma4:e4b, num_ctx 8192): 글자 수만 보던 때에는 대화가 길어지자 보내는 글이 8,128~8,180토큰이
   * 되어 답을 쓸 자리가 11~64토큰밖에 남지 않았고, 답이 한두 문장에서 잘린 채 "답이 너무 길어져서 끊었어요" 가 나갔다.
   * 글자 수 기준(numCtx × 1.25자 ≈ 4,300토큰)에 시스템 프롬프트와 도구 목록(약 3,850토큰)을 더하면 컨텍스트가 꽉 찬다.
   *
   * 도구가 더 늘어(문서 내용 찾기 · 여러 파일 옮기기) 시스템 프롬프트와 도구 목록이 5,211토큰이 되자, 이번에는 대화가 짧아도
   * 긴 도구 결과 하나(파일 40개의 찾기 결과 5,536자 ≈ 2,950토큰)로 컨텍스트가 찼다 — 보낸 글 8,178토큰, 답은 14토큰에서 끊겼다.
   * 덜어 낼 앞의 대화가 없으니, 방금 받은 결과의 뒤쪽을 덜어 내 답을 쓸 자리를 남긴다 (clipLatestToolResult).
   */
  private contextMessages(): LlmMessage[] {
    const system = this.options.systemPrompt()
    const overflows = (): boolean => {
      const chars = charsOf(this.history)
      if (chars > this.options.historyCharBudget) return true
      const limit = this.promptTokenLimit()
      const estimate = this.estimatePromptTokens(system.length + chars)
      return limit !== null && estimate !== null && estimate > limit
    }
    while (overflows()) {
      const nextTurn = this.history.findIndex((item, index) => index > 0 && item.role === 'user')
      if (nextTurn === -1) break
      this.history = this.history.slice(nextTurn)
    }
    // 지금 하고 있는 일만 남았는데도 넘친다(도구 결과가 여럿 쌓였다): 앞서 본 도구 결과를 줄인다
    if (overflows()) this.clipOldToolResults()
    // 그래도 넘친다(방금 받은 결과 하나가 자리를 다 차지한다): 그 결과의 뒤쪽을 덜어 낸다
    if (overflows()) this.clipLatestToolResult(this.excessChars(system.length))
    return [{ role: 'system', content: system }, ...this.history]
  }

  /** 답을 쓸 자리를 남기려면 보내는 글(시스템 프롬프트 + 대화 기록)에서 몇 글자를 덜어야 하는가 (overflows 와 같은 기준) */
  private excessChars(systemChars: number): number {
    const chars = charsOf(this.history)
    let excess = chars - this.options.historyCharBudget
    const limit = this.promptTokenLimit()
    if (limit !== null && this.measured) {
      const { promptTokens, chars: measured } = this.measured
      // estimatePromptTokens 가 limit 이 되는 글자 수
      const fits = limit >= promptTokens ? measured + (limit - promptTokens) / TOKENS_PER_ADDED_CHAR : measured - (promptTokens - limit) / TOKENS_PER_REMOVED_CHAR
      excess = Math.max(excess, systemChars + chars - fits)
    }
    return Math.max(0, Math.ceil(excess))
  }

  /** 가장 최근의 도구 결과가 대화 기록의 몇 번째인가. 없으면 -1 */
  private latestToolResult(): number {
    for (let index = this.history.length - 1; index >= 0; index--) {
      if (this.history[index].role === 'tool') return index
    }
    return -1
  }

  /**
   * 가장 최근의 도구 결과에서 뒤쪽 excess 글자를 덜어 낸다 (LATEST_RESULT_FLOOR 자는 남긴다). 줄였으면 참.
   * 줄이 끝나는 곳에서 끊고, 뒤가 더 있다는 것을 끝에 적는다.
   */
  private clipLatestToolResult(excess: number): boolean {
    const latest = this.latestToolResult()
    if (latest === -1 || excess <= 0) return false
    const item = this.history[latest]
    const keep = Math.max(LATEST_RESULT_FLOOR, item.content.length - excess - LATEST_CLIPPED_NOTE.length - 1)
    if (keep >= item.content.length) return false
    const lineEnd = item.content.lastIndexOf('\n', keep)
    const kept = item.content.slice(0, lineEnd >= keep * 0.7 ? lineEnd : keep)
    this.history = this.history.map((other, index) => (index === latest ? { ...other, content: `${kept}\n${LATEST_CLIPPED_NOTE}` } : other))
    return true
  }

  /** 보내는 글이 이 토큰 수를 넘으면 답을 쓸 자리가 모자란다. 컨텍스트 크기를 모르면 null */
  private promptTokenLimit(): number | null {
    const { contextTokens, maxResponseTokens } = this.options
    if (!contextTokens) return null
    const usual = Math.min(maxResponseTokens ?? Infinity, Math.max(RESPONSE_RESERVE_MIN, Math.round(contextTokens * RESPONSE_RESERVE_SHARE)))
    // 인터넷에서 찾아 온 것으로 하는 답은 길어져도 된다(사용자의 말): 답 한 번의 상한만큼 자리를 통째로 남긴다.
    // 그만큼 앞의 대화를 더 덜어 내지만, 컨텍스트의 절반 넘게 비워 두지는 않는다.
    const reserve = maxResponseTokens !== undefined && this.answeringFromInternet() ? Math.max(usual, Math.min(maxResponseTokens, Math.floor(contextTokens / 2))) : usual
    return contextTokens - reserve
  }

  /** 지금 하고 있는 일(마지막으로 사용자가 한 말부터)에서 인터넷 도구(검색 · 날씨)의 결과를 받았는가 */
  private answeringFromInternet(): boolean {
    for (let index = this.history.length - 1; index >= 0; index--) {
      const item = this.history[index]
      if (item.role === 'tool' && item.tool_name !== undefined && ONLINE_READS.has(item.tool_name)) return true
      if (item.role === 'user' && !item.content.startsWith(AUTO_NOTE)) return false
    }
    return false
  }

  /**
   * 글자 수가 chars 인 글(시스템 프롬프트 + 대화 기록)을 보내면 몇 토큰쯤 될지 가늠한다. 아직 잰 적이 없으면 null.
   * 지난 요청의 실제 토큰 수에서, 그 뒤로 늘거나 준 글자 수만큼 더하고 뺀다. 도구 목록은 요청마다 같아서 따로 세지 않는다.
   */
  private estimatePromptTokens(chars: number): number | null {
    if (!this.measured) return null
    const delta = chars - this.measured.chars
    return this.measured.promptTokens + delta * (delta >= 0 ? TOKENS_PER_ADDED_CHAR : TOKENS_PER_REMOVED_CHAR)
  }

  /** 가장 최근 것을 뺀 도구 결과를 짧게 줄인다 (이미 답에 쓴 결과다). 줄인 것이 있으면 참 */
  private clipOldToolResults(): boolean {
    const latest = this.latestToolResult()
    let changed = false
    this.history = this.history.map((item, index) => {
      if (item.role !== 'tool' || index === latest || item.content.length <= OLD_RESULT_LIMIT) return item
      changed = true
      return { ...item, content: `${item.content.slice(0, OLD_RESULT_LIMIT)}\n… (앞에서 본 결과라 여기까지만 남겼습니다)` }
    })
    return changed
  }

  /**
   * 답을 쓸 자리가 모자라 답이 끊겼을 때: 지금 하고 있는 일(마지막으로 사용자가 한 말부터)만 남기고 앞의 대화를 덜어 낸다.
   * 덜어 낼 대화가 없으면 방금 받은 도구 결과를 절반으로 줄인다. 덜어 낸 것이 있으면 참 — 없으면 더 줄일 길이 없다.
   */
  private makeRoom(): boolean {
    const before = charsOf(this.history)
    let current = -1
    for (let index = this.history.length - 1; index >= 0; index--) {
      const item = this.history[index]
      if (item.role === 'user' && !item.content.startsWith(AUTO_NOTE)) {
        current = index
        break
      }
    }
    if (current > 0) this.history = this.history.slice(current)
    this.clipOldToolResults()
    if (charsOf(this.history) < before) return true
    const latest = this.latestToolResult()
    return latest !== -1 && this.clipLatestToolResult(Math.ceil(this.history[latest].content.length / 2))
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
