/** Renderer ↔ Main IPC 핸들러. Renderer 는 preload 의 contextBridge API 로만 이 채널들에 닿는다. */
import { ipcMain, screen, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { IPC } from '@shared/ipc'
import { isSeasonOverride } from '@shared/season'
import type { MailAccountView, MailConnectResult } from '@shared/mail'
import type { Bootstrap, CursorPoint, Health, OpenLinkResult, SeasonOverride, SendResult, UserNameResult } from '@shared/types'
import type { Agent } from './agent'
import type { Guard } from './guard'
import type { LlmClient } from './llm'
import type { McpManager } from './mcpManager'
import type { WindowPlacement } from './placement'
import type { ToolRuntime } from './tools'

export interface IpcContext {
  window: BrowserWindow
  agent: Agent
  guard: Guard
  llm: LlmClient
  mcp: McpManager
  tools: ToolRuntime
  bootstrap: () => Bootstrap
  setSeasonOverride: (value: SeasonOverride) => SeasonOverride
  /** 사용자의 대답에서 이름을 골라 저장한다 */
  setUserName: (answer: unknown) => UserNameResult
  /** 메일 계정으로 로그인해 보고 저장한다 / 연결을 끊는다 */
  connectMail: (request: unknown) => Promise<MailConnectResult>
  disconnectMail: (address: unknown) => MailAccountView[]
  /** 사용자가 답 속의 링크를 눌렀다: 열어도 되는 주소면 기본 브라우저로 연다 */
  openLink: (href: unknown, confirmed: boolean) => Promise<OpenLinkResult>
  /** 채팅을 열거나 글을 쓰기 시작하면 모델을 미리 올려 둘지 (llm.warmUp) */
  warmModel: boolean
  placement: WindowPlacement
  quit: () => void
}

const MAX_MESSAGE_LENGTH = 8000
/** 커서 위치를 확인하는 주기(ms) */
const CURSOR_POLL_MS = 25

export function registerIpc(context: IpcContext): void {
  const { window, agent, guard, llm, mcp, tools, placement } = context

  /** 우리 창의 최상위 프레임에서 온 메시지만 받는다. */
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
    !window.isDestroyed() && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame

  // ── 투명 영역 클릭 통과 (SPEC §4) ──────────────────────────────
  // 창은 기본적으로 클릭을 뒤쪽 창으로 통과시키고, Renderer 가 "커서가 감자·채팅창 위"라고 알릴 때만 마우스를 받는다.
  let ignoring = true
  const setIgnoring = (ignore: boolean): void => {
    // 감자를 끌고 있는 동안에는 마우스를 놓치면 안 된다 (놓았다는 신호를 받아야 한다).
    if (ignore && placement.dragging) return
    if (ignore === ignoring || window.isDestroyed()) return
    ignoring = ignore
    if (ignore) window.setIgnoreMouseEvents(true, { forward: true })
    else window.setIgnoreMouseEvents(false)
  }
  /** Renderer 가 마지막으로 바란 상태. 끄는 동안 미뤄 둔 전환을 끝난 뒤에 맞춘다. */
  let wanted = true
  ipcMain.on(IPC.setIgnoreMouseEvents, (event, ignore: unknown) => {
    if (!trusted(event)) return
    wanted = ignore !== false
    setIgnoring(wanted)
  })

  // 커서가 창 안 어디에 있는지는 OS 에서 직접 읽어 Renderer 에 알려 준다.
  // DOM 의 mouseenter/mouseleave 만으로 전환하면, Windows 에서 통과→수신으로 바꾸는 순간 가짜 mouseleave 가
  // 끼어들어 다시 통과 상태가 되고, 감자를 눌러도 클릭이 뒤쪽 창으로 새는 일이 생긴다. (실제 마우스로 확인)
  let lastCursor = ''
  const cursorTimer = setInterval(() => {
    if (window.isDestroyed() || !window.isVisible()) return
    if (!placement.dragging && ignoring !== wanted) setIgnoring(wanted)
    const cursor = screen.getCursorScreenPoint()
    const bounds = window.getContentBounds()
    const x = cursor.x - bounds.x
    const y = cursor.y - bounds.y
    const inside = x >= 0 && y >= 0 && x < bounds.width && y < bounds.height
    const key = inside ? `${x},${y}` : 'outside'
    if (key === lastCursor) return
    lastCursor = key
    // 안전장치: 커서가 창을 벗어났으면 Renderer 의 응답과 무관하게 통과 상태로 되돌린다.
    if (!inside && !placement.dragging) {
      wanted = true
      setIgnoring(true)
    }
    const point: CursorPoint = inside ? { x, y } : null
    window.webContents.send(IPC.cursor, point)
  }, CURSOR_POLL_MS)
  window.on('closed', () => clearInterval(cursorTimer))

  // ── 감자 옮기기 · 크기 바꾸기 ──────────────────────────────
  ipcMain.on(IPC.dragStart, (event) => {
    if (!trusted(event)) return
    setIgnoring(false)
    placement.startDrag()
  })
  ipcMain.on(IPC.dragEnd, (event) => {
    if (trusted(event)) placement.endDrag()
  })
  ipcMain.on(IPC.resetPosition, (event) => {
    if (trusted(event)) placement.resetPosition()
  })
  ipcMain.on(IPC.setPotatoScale, (event, scale: unknown) => {
    if (trusted(event) && typeof scale === 'number' && Number.isFinite(scale)) placement.setScale(scale)
  })

  // 채팅을 닫으면 키보드 포커스를 원래 쓰던 앱으로 돌려준다.
  ipcMain.on(IPC.releaseFocus, (event) => {
    if (trusted(event) && window.isFocused()) window.blur()
  })

  ipcMain.handle(IPC.bootstrap, (event): Bootstrap | null => (trusted(event) ? context.bootstrap() : null))

  ipcMain.handle(IPC.health, async (event): Promise<Health | null> => {
    if (!trusted(event)) return null
    const [ollama] = await Promise.all([llm.health(), tools.ready().catch(() => undefined)])
    const servers = mcp.status()
    return { ollama, tools: { count: tools.definitions().length, servers } }
  })

  ipcMain.handle(IPC.setSeasonOverride, (event, value: unknown): SeasonOverride | null => {
    if (!trusted(event) || !isSeasonOverride(value)) return null
    return context.setSeasonOverride(value)
  })

  ipcMain.handle(IPC.setUserName, (event, answer: unknown): UserNameResult => {
    if (!trusted(event)) return { ok: false, error: '허용되지 않은 요청입니다.' }
    return context.setUserName(answer)
  })

  // 메일 계정: 비밀번호는 이 채널로만 들어오고, 모델·감사 로그·Renderer 로는 나가지 않는다
  let connectingMail = false
  ipcMain.handle(IPC.mailConnect, async (event, request: unknown): Promise<MailConnectResult> => {
    if (!trusted(event)) return { ok: false, error: '허용되지 않은 요청입니다.' }
    if (connectingMail) return { ok: false, error: '아직 확인하는 중이에요.' }
    connectingMail = true
    try {
      return await context.connectMail(request)
    } catch {
      return { ok: false, error: '메일 계정을 확인하지 못했어요.' }
    } finally {
      connectingMail = false
    }
  })

  ipcMain.handle(IPC.mailDisconnect, (event, address: unknown): MailAccountView[] => (trusted(event) ? context.disconnectMail(address) : []))

  // 답 속의 링크: Renderer 는 어디로도 이동하지 못한다. 사용자가 누른 주소를 Main 이 가려서 기본 브라우저로 넘긴다
  ipcMain.handle(IPC.openLink, async (event, href: unknown, confirmed: unknown): Promise<OpenLinkResult> => {
    if (!trusted(event)) return { ok: false, error: '허용되지 않은 요청입니다.' }
    try {
      return await context.openLink(href, confirmed === true)
    } catch {
      return { ok: false, error: '브라우저를 열지 못했어요.' }
    }
  })

  ipcMain.handle(IPC.send, (event, text: unknown): SendResult => {
    if (!trusted(event)) return { ok: false, error: '허용되지 않은 요청입니다.' }
    if (typeof text !== 'string' || text.trim() === '') return { ok: false, error: '메시지가 비어 있어요.' }
    if (text.length > MAX_MESSAGE_LENGTH) return { ok: false, error: `메시지가 너무 길어요. (최대 ${MAX_MESSAGE_LENGTH}자)` }
    const configError = context.bootstrap().configError
    if (configError) return { ok: false, error: `설정 파일(config.yaml)에 문제가 있어서 실행할 수 없어요.\n${configError}` }
    if (agent.busy) return { ok: false, error: '아직 이전 작업을 하고 있어요.' }

    void agent.run(text.trim()).catch((error) => console.error('[agent]', error))
    return { ok: true }
  })

  // 사용자가 곧 말을 걸 것 같다(채팅을 열었다 · 글을 쓰기 시작했다): 모델이 내려가 있으면 미리 올려 둔다.
  // 얼마나 자주 불리든 에이전트가 거른다(얼마 전에 모델을 썼거나 이미 일하는 중이면 아무것도 하지 않는다).
  ipcMain.on(IPC.warm, (event) => {
    if (trusted(event) && context.warmModel && !context.bootstrap().configError) agent.warmUp()
  })

  ipcMain.on(IPC.abort, (event) => {
    if (trusted(event)) agent.abort()
  })

  ipcMain.on(IPC.reset, (event) => {
    if (trusted(event)) agent.reset()
  })

  // SPEC §6-5: 사용자의 승인/거절 → 대기 중인 Promise 해제
  // edits = 승인 카드에서 고른 보내는 계정 · 고친 메일 제목과 본문. 가드가 글자만 골라 다시 판정한다
  ipcMain.on(IPC.approvalResponse, (event, requestId: unknown, approved: unknown, edits: unknown) => {
    if (!trusted(event) || typeof requestId !== 'string') return
    guard.respond(requestId, approved === true, edits)
  })

  ipcMain.on(IPC.quit, (event) => {
    if (trusted(event)) context.quit()
  })
}
