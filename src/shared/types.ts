/** Main · Preload · Renderer 가 함께 쓰는 타입. 런타임 의존성이 없어야 한다. */
import type { OverlayLayout } from './layout'
import type { MailAccountView, MailConnectRequest, MailConnectResult } from './mail'

/** 감자의 크기와 창 안 배치. Main 이 정하고 Renderer 가 그대로 그린다. */
export interface OverlayState {
  /** 감자 크기 배율 (1 = 폭 140px) */
  potatoScale: number
  layout: OverlayLayout
  /** 사용자가 감자를 끌어서 옮겨 놓았는가 (false 면 기본 자리인 오른쪽 아래) */
  moved: boolean
}

export const SEASONS = ['spring', 'summer', 'autumn', 'winter'] as const
export type Season = (typeof SEASONS)[number]
export type SeasonOverride = 'auto' | Season

/**
 * 도구 호출 한 건의 상태.
 * awaiting = 사용자 승인 대기, blocked = 가드가 차단, denied = 사용자가 거절
 */
export type ToolStatus = 'awaiting' | 'running' | 'done' | 'error' | 'blocked' | 'denied'

export type ToolKind =
  | 'list'
  | 'read'
  | 'image'
  | 'write'
  | 'edit'
  | 'mkdir'
  | 'move'
  | 'copy'
  | 'delete'
  | 'search'
  | 'info'
  | 'shell'
  | 'weather'
  | 'web'
  | 'mail'
  | 'other'

/**
 * 승인 카드에서 사용자가 고를 수 있거나 고칠 수 있는 항목.
 * from · subject · body 는 메일, skip 은 여러 파일을 옮길 때 빼는 파일들(목록의 줄 번호를 쉼표로 이은 글)이다.
 */
export type ApprovalField = 'from' | 'subject' | 'body' | 'skip'

/**
 * 승인 카드에서 사용자가 고른 것 · 고친 것. 없는 항목은 카드에 보인 그대로다.
 * 승인과 함께 Main 으로 가고, 가드가 다시 검사한 뒤에 실행 티켓에 담긴다 (guard.ts 의 reviseEmail · reviseMoves).
 */
export type ApprovalEdits = Partial<Record<ApprovalField, string>>

export type ApprovalDetail =
  | { kind: 'path'; label: string; value: string }
  | { kind: 'code'; label: string; value: string; note?: string }
  /** 글 그대로 (메일 본문처럼 사람이 읽는 글). 잘리지 않은 전체를 담는다 */
  | { kind: 'text'; label: string; value: string; note?: string }
  | { kind: 'diff'; label: string; removed: string; added: string }
  | { kind: 'warning'; value: string }
  /** 사용자가 승인하기 전에 골라야 하는 값 (보내는 메일 계정). value 가 비어 있으면 고르기 전에는 승인할 수 없다 */
  | { kind: 'choice'; field: ApprovalField; label: string; options: string[]; value: string }
  /** 사용자가 승인하기 전에 고칠 수 있는 글 (메일 제목 · 본문). 잘리지 않은 전체를 담는다 */
  | { kind: 'input'; field: ApprovalField; label: string; value: string; multiline: boolean; max: number }
  /**
   * 사용자가 승인하기 전에 하나씩 넣고 뺄 수 있는 목록 (옮길 파일들). 처음에는 모두 골라져 있다.
   * 뺀 줄의 번호가 field(skip)로 돌아가고, 가드가 그 줄을 계획에서 덜어 낸다. 목록은 자르지 않고 전부 담는다.
   */
  | { kind: 'pick'; field: 'skip'; label: string; items: { name: string; note?: string }[] }

/** 채팅창 승인 카드에 그릴 내용. Main 이 만들어 Renderer 로 보낸다. */
export interface ApprovalRequest {
  requestId: string
  callId: string
  tool: string
  kind: ToolKind
  /** 카드 제목. 예: "파일 옮기기" */
  title: string
  /** 한 줄 요약. 예: "report.pdf → 문서" */
  summary: string
  details: ApprovalDetail[]
}

export type RunEndReason = 'done' | 'aborted' | 'error' | 'max-iterations'

/** Main → Renderer 로 흐르는 에이전트 진행 이벤트 */
export type AgentEvent =
  | { type: 'run-start'; runId: string }
  /** 감자 말풍선에 띄울 진행 문구. 예: "다운로드 폴더 살펴보는 중..." */
  | { type: 'status'; runId: string; text: string }
  | { type: 'assistant-start'; runId: string; messageId: string }
  | { type: 'token'; runId: string; messageId: string; text: string }
  /** 이미 보여 준 답의 글을 바꾼다 (모델이 본문에 적어 넣은 도구 호출을 걷어 낼 때). 빈 글이면 그 말풍선을 없앤다 */
  | { type: 'assistant-replace'; runId: string; messageId: string; text: string }
  | { type: 'tool-start'; runId: string; callId: string; tool: string; kind: ToolKind; label: string; status: ToolStatus }
  /** label: 승인 카드에서 고친 것(옮길 파일을 몇 개 뺐다 · 메일 제목을 고쳤다)이 있으면 그에 맞춘 이름표 */
  | { type: 'tool-update'; runId: string; callId: string; status: ToolStatus; label?: string }
  | { type: 'tool-end'; runId: string; callId: string; status: ToolStatus; result: string }
  /** message: 끝나면서 사용자에게 알릴 말. reason 이 done 인데 message 가 있으면 답을 바로잡는 경고다 (예: 메일이 나가지 않았다) */
  | { type: 'run-end'; runId: string; reason: RunEndReason; message?: string }

export interface Bootstrap {
  version: string
  platform: string
  seasonOverride: SeasonOverride
  overlay: OverlayState
  /** 감자가 사용자를 부르는 이름. 아직 정하지 않았으면 빈 문자열 (채팅을 열면 감자가 물어본다) */
  userName: string
  model: string
  /** 파일을 옮기고 지울 수 있는 폴더 (절대 경로) */
  allowedDirectories: string[]
  /** 새 파일을 만들 수 있는 폴더 (절대 경로) */
  outputDirectories: string[]
  /** 읽기는 이 PC 의 어느 폴더든 되는가 */
  readEverywhere: boolean
  /** 켜져 있는 인터넷 도구. 하나라도 켜져 있으면 화면의 "이 PC 밖으로 나가지 않아요" 문구가 바뀐다 */
  internet: InternetTools
  /** 연결된 메일 계정 (비밀번호는 담기지 않는다) */
  /** 연결된 메일 계정들 */
  mail: MailAccountView[]
  configPath: string | null
  /** 설정 파일에 문제가 있으면 그 설명. 이때 에이전트는 실행되지 않는다. */
  configError?: string
}

/** 인터넷을 쓰는 도구가 켜져 있는가 */
export interface InternetTools {
  weather: boolean
  search: boolean
  email: boolean
}

export interface Health {
  ollama: {
    ok: boolean
    modelAvailable: boolean
    model: string
    baseUrl: string
    message?: string
  }
  tools: {
    count: number
    servers: { name: string; ok: boolean; toolCount: number; error?: string }[]
  }
}

/** Main(트레이 메뉴 등) → Renderer 로 보내는 UI 명령 */
export type UiCommand =
  | { type: 'open-chat' }
  | { type: 'season-changed'; seasonOverride: SeasonOverride }
  | { type: 'overlay-changed'; overlay: OverlayState }
  /** 감자를 땅속으로 넣는다 — 곧 창이 새 자리에 놓이고 overlay-changed 가 온다 (내려앉을 때 · 창 위와 바닥을 오갈 때) */
  | { type: 'potato-plant' }
  /** 부르는 이름을 다시 정한다 (채팅을 열고 감자가 이름을 물어본다) */
  | { type: 'ask-name' }
  /** 메일 계정을 연결한다 (채팅을 열고 입력 칸을 보여 준다) */
  | { type: 'mail-setup' }

export interface SendResult {
  ok: boolean
  error?: string
}

/** "뭐라고 불러 드릴까요?" 에 한 대답을 저장한 결과. name 은 대답에서 골라낸 이름 */
export type UserNameResult = { ok: true; name: string } | { ok: false; error: string }

/** 창 안에서의 커서 위치(CSS px). 창 밖이면 null */
export type CursorPoint = { x: number; y: number } | null

/** preload 가 window.potato 로 노출하는 API */
/**
 * 답 속의 링크를 눌렀을 때의 결과.
 * confirm 이 오면 아직 열지 않은 것이다: 주소를 보여 주고 사용자가 확인하면 confirmed 로 다시 부른다.
 */
export type OpenLinkResult = { ok: true } | { ok: false; confirm: { url: string; host: string } } | { ok: false; error: string }

export interface PotatoApi {
  setIgnoreMouseEvents(ignore: boolean): void
  /** 채팅을 닫을 때, 키보드 포커스를 원래 쓰던 앱으로 돌려준다 */
  releaseFocus(): void
  getBootstrap(): Promise<Bootstrap>
  getHealth(): Promise<Health>
  setSeasonOverride(value: SeasonOverride): Promise<SeasonOverride>
  /** 감자 크기 배율을 바꾼다 (설정 파일에 저장된다) */
  setPotatoScale(scale: number): void
  /** 감자가 부를 이름을 정한다. "현서라고 불러줘" 같은 대답에서 이름만 골라 저장한다 */
  setUserName(answer: string): Promise<UserNameResult>
  /** 메일 계정으로 실제 로그인해 보고, 되면 저장한다. 비밀번호는 이 호출로만 Main 에 건너가고 돌아오지 않는다 */
  connectMail(request: MailConnectRequest): Promise<MailConnectResult>
  /** 그 주소의 계정 연결을 끊는다. 남은 계정들을 돌려준다 */
  disconnectMail(address: string): Promise<MailAccountView[]>
  /** 답 속의 링크를 기본 브라우저로 연다. 열어도 되는 주소인지는 Main 이 가린다 (src/main/links.ts) */
  openLink(href: string, confirmed?: boolean): Promise<OpenLinkResult>
  /** 감자를 집어 들었다 — 놓을 때까지 창이 커서를 따라다닌다 */
  startDrag(): void
  /** 감자를 내려놓았다 — 아래로 떨어져 바닥이나 브라우저 창 위에 박힌다. 닿으면 potato-plant, 이어서 overlay-changed 가 온다 */
  endDrag(): void
  /** 감자를 기본 자리(오른쪽 아래)로 돌려보낸다 */
  resetPosition(): void
  sendMessage(text: string): Promise<SendResult>
  /** 곧 말을 걸 것 같다(채팅을 열었다 · 글을 쓰기 시작했다): 모델이 내려가 있으면 미리 올려 두게 한다 */
  warmModel(): void
  abort(): void
  resetConversation(): void
  /** edits = 승인 카드에서 고른 보내는 계정 · 고친 제목과 본문 (메일). 가드가 다시 검사한다 */
  respondApproval(requestId: string, approved: boolean, edits?: ApprovalEdits): void
  quit(): void
  onAgentEvent(listener: (event: AgentEvent) => void): () => void
  onApprovalRequest(listener: (request: ApprovalRequest) => void): () => void
  onCommand(listener: (command: UiCommand) => void): () => void
  /** Main 이 OS 에서 직접 읽은 커서 위치 */
  onCursor(listener: (point: CursorPoint) => void): () => void
}
