import { AnimatePresence } from 'framer-motion'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  clampScale,
  DEFAULT_LAYOUT,
  POTATO_HEADROOM,
  POTATO_SCALE_DEFAULT,
  potatoSize,
  type OverlayLayout,
  type PotatoSize
} from '@shared/layout'
import type { MailAccountView } from '@shared/mail'
import type { Bootstrap, Health, OverlayState, SeasonOverride } from '@shared/types'
import { callName } from '@shared/userName'
import { ChatPopup, chatPanelInsets } from './components/ChatPopup'
import { PotatoWidget } from './components/PotatoWidget'
import { SeasonMenu, type MenuPlacement } from './components/SeasonMenu'
import { SpeechBubble } from './components/SpeechBubble'
import { useAgent } from './hooks/useAgent'
import { useClickThrough } from './hooks/useClickThrough'
import { resolveSeason, SEASON_LABEL, useSeason } from './utils/season'

type MenuAnchor = 'potato' | 'header'

/** 메뉴가 열릴 자리: 감자 옆(우클릭) 또는 채팅창 헤더의 옷 버튼 아래 */
function placeMenu(anchor: MenuAnchor, layout: OverlayLayout, potato: PotatoSize): MenuPlacement {
  const room = (offset: number): string => `calc(100vh - ${offset + 10}px)`
  if (anchor === 'header') {
    const top = chatPanelInsets(layout, potato).top + 50
    return { style: { right: 26, top, maxHeight: room(top) }, origin: '80% 0%', upward: false }
  }
  const x = layout.side === 'right' ? '70%' : '30%'
  if (layout.chat === 'above') {
    const bottom = Math.round(potato.height * 0.5) + 33
    return { style: { [layout.side]: 22, bottom, maxHeight: room(bottom) }, origin: `${x} 100%`, upward: true }
  }
  const top = POTATO_HEADROOM + potato.height + 10
  return { style: { [layout.side]: 22, top, maxHeight: room(top) }, origin: `${x} 0%`, upward: false }
}

const INITIAL_OVERLAY: OverlayState = { potatoScale: POTATO_SCALE_DEFAULT, layout: DEFAULT_LAYOUT, moved: false }

/**
 * 전체 오버레이 레이아웃.
 * 창 전체(420×640)는 투명하고, 감자·말풍선·채팅창·메뉴만 그려진다.
 * 마우스는 [data-interactive] 요소 위에서만 받는다 (useClickThrough).
 *
 * 감자의 크기와 창 안 배치(감자가 선 쪽, 채팅창이 뜨는 방향)는 Main 이 정해 알려 준다 (overlay).
 */
export default function App(): React.JSX.Element {
  useClickThrough()
  const agent = useAgent()

  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null)
  const [seasonOverride, setSeasonOverride] = useState<SeasonOverride>('auto')
  const season = useSeason(seasonOverride)

  const [overlay, setOverlay] = useState<OverlayState>(INITIAL_OVERLAY)
  const potato = useMemo(() => potatoSize(overlay.potatoScale), [overlay.potatoScale])
  const { layout } = overlay
  /** 감자를 집어 들고 옮기는 중(놓은 뒤 땅까지 떨어지는 동안도) / 땅에 닿아 새 자리에 심는 중 */
  const [dragging, setDragging] = useState(false)
  const [planting, setPlanting] = useState(false)
  const plantTimer = useRef(0)
  /** 메뉴에서 마지막으로 크기를 바꾼 시각 */
  const scaledAt = useRef(0)

  // 감자가 사용자를 부르는 이름. 아직 없으면 채팅을 열었을 때 감자가 먼저 물어본다.
  const [userName, setUserName] = useState('')
  /** 메뉴에서 "부르는 이름 바꾸기"를 골라 다시 묻는 중 */
  const [renaming, setRenaming] = useState(false)
  const calledAs = callName(userName)
  const calledAsRef = useRef(calledAs)
  calledAsRef.current = calledAs
  const nameAsk = bootstrap === null ? null : userName === '' ? 'first' : renaming ? 'rename' : null

  // 감자가 메일을 보낼 때 쓰는 계정들. 메뉴의 "메일 계정 연결"을 고르면 채팅창에 입력 칸이 뜬다.
  const [mail, setMail] = useState<MailAccountView[]>([])
  const [mailSetup, setMailSetup] = useState(false)

  const [open, setOpen] = useState(false)
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; placement: MenuPlacement } | null>(null)
  const toggleMenu = (anchor: MenuAnchor): void => setMenu((current) => (current ? null : { anchor, placement: placeMenu(anchor, layout, potato) }))
  const [harvestCount, setHarvestCount] = useState(0)

  const [health, setHealth] = useState<Health | null>(null)
  const [checkingHealth, setCheckingHealth] = useState(false)

  // 감자가 잠깐 건네는 한마디
  const [toast, setToast] = useState('')
  const toastTimer = useRef(0)
  const say = useCallback((text: string, ms: number) => {
    window.clearTimeout(toastTimer.current)
    setToast(text)
    toastTimer.current = window.setTimeout(() => setToast(''), ms)
  }, [])

  const openRef = useRef(open)
  openRef.current = open

  const checkHealth = useCallback(async () => {
    setCheckingHealth(true)
    try {
      setHealth(await window.potato.getHealth())
    } catch {
      // 다음에 열 때 다시 확인한다
    } finally {
      setCheckingHealth(false)
    }
  }, [])

  // 시작: 설정 불러오기 + 인사
  useEffect(() => {
    let alive = true
    void window.potato.getBootstrap().then((value) => {
      if (!alive || !value) return
      setBootstrap(value)
      setSeasonOverride(value.seasonOverride)
      setOverlay(value.overlay)
      setUserName(value.userName)
      setMail(value.mail)
    })
    const hello = window.setTimeout(() => {
      if (openRef.current) return
      const name = calledAsRef.current
      say(name ? `${name}, 안녕하세요! 저를 쏙 뽑아 주세요` : '안녕하세요! 저를 쏙 뽑아 주세요', 6000)
    }, 900)
    return () => {
      alive = false
      window.clearTimeout(hello)
    }
  }, [say])

  // 트레이 메뉴 등 Main 에서 오는 명령
  useEffect(
    () =>
      window.potato.onCommand((command) => {
        if (command.type === 'open-chat') setOpen(true)
        else if (command.type === 'ask-name') {
          setRenaming(true)
          setOpen(true)
        } else if (command.type === 'mail-setup') {
          setMailSetup(true)
          setOpen(true)
        } else if (command.type === 'season-changed') setSeasonOverride(command.seasonOverride)
        else if (command.type === 'potato-plant') {
          // 땅에 닿았다(또는 창 위와 바닥을 오간다) → 땅속으로 쏙. 곧 Main 이 창을 새 자리에 놓고 overlay-changed 를 보낸다.
          setDragging(false)
          setPlanting(true)
          // 그 응답이 오지 않더라도 감자가 땅속에 갇히지 않게 한다
          window.clearTimeout(plantTimer.current)
          plantTimer.current = window.setTimeout(() => setPlanting(false), 900)
        } else if (command.type === 'overlay-changed') {
          // 슬라이더를 움직이는 중에는 한 박자 늦게 도착한 옛 배율로 되돌아가지 않게 한다
          const sliding = Date.now() - scaledAt.current < 400
          setOverlay((current) => (sliding ? { ...command.overlay, potatoScale: current.potatoScale } : command.overlay))
          // 창이 새 자리에 놓였다 → 땅속에 있던 감자가 다시 올라온다
          window.clearTimeout(plantTimer.current)
          setDragging(false)
          setPlanting(false)
        }
      }),
    []
  )

  // ── 감자 옮기기 · 크기 바꾸기 ──
  const startDrag = useCallback(() => {
    setMenu(null)
    setOpen(false)
    setToast('')
    setDragging(true)
    window.potato.startDrag()
  }, [])

  const endDrag = useCallback(() => {
    // 놓은 감자는 들린 모습 그대로 땅(바닥이나 브라우저 창 위)까지 떨어진다. 닿으면 Main 이 potato-plant 를 보낸다.
    window.potato.endDrag()
    // 그 신호가 오지 않더라도 감자가 들린 채로 남지 않게 한다
    window.clearTimeout(plantTimer.current)
    plantTimer.current = window.setTimeout(() => {
      setDragging(false)
      setPlanting(false)
    }, 1500)
  }, [])

  /** "뭐라고 불러 드릴까요?" 에 한 대답을 저장한다. 문제가 있으면 그 안내 문구를, 잘 됐으면 null 을 돌려준다. */
  const answerName = useCallback(async (answer: string): Promise<string | null> => {
    try {
      const result = await window.potato.setUserName(answer)
      if (!result.ok) return result.error
      setUserName(result.name)
      setRenaming(false)
      return null
    } catch {
      return '이름을 저장하지 못했어요. 한 번만 더 적어 주세요.'
    }
  }, [])

  const changeScale = useCallback((value: number) => {
    const potatoScale = clampScale(value)
    scaledAt.current = Date.now()
    setOverlay((current) => ({ ...current, potatoScale }))
    window.potato.setPotatoScale(potatoScale)
  }, [])

  // 수확할 때마다: 흙 튀는 효과 + 연결 상태 확인
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open) {
      setHarvestCount((count) => count + 1)
      setToast('')
      void checkHealth()
      // 곧 말을 걸 테니, 모델이 메모리에서 내려가 있으면 글을 쓰는 동안 미리 올려 둔다
      window.potato.warmModel()
    } else {
      // 이름을 바꾸려다 채팅을 닫았다면 그만둔 것으로 본다.
      setRenaming(false)
      // ESC·닫기 버튼으로 닫았다면, 키보드 포커스를 원래 쓰던 앱으로 돌려준다.
      if (wasOpen.current && document.hasFocus()) window.potato.releaseFocus()
    }
    wasOpen.current = open
  }, [open, checkHealth])

  // ESC, 그리고 채팅창 밖(= 다른 창)을 클릭하면 다시 땅속으로
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (menu) setMenu(null)
      else setOpen(false)
    }
    const onBlur = (): void => {
      setMenu(null)
      setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onBlur)
    }
  }, [menu])

  // 메뉴 바깥을 누르면 메뉴만 닫는다
  useEffect(() => {
    if (!menu) return
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Element | null
      if (!target?.closest('[role="menu"]') && !target?.closest('[aria-label="계절 옷 갈아입기"]')) setMenu(null)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [menu])

  // 채팅창이 닫힌 사이에 작업이 끝나면 말풍선으로 알린다
  useEffect(() => {
    if (agent.finishedAt === 0 || openRef.current) return
    const name = calledAsRef.current
    if (agent.finishedReason === 'done') say(name ? `${name}, 다 했어요! 확인해 보세요` : '다 했어요! 확인해 보세요', 6000)
    else if (agent.finishedReason === 'error') say('앗, 문제가 생겼어요', 6000)
    else if (agent.finishedReason === 'max-iterations') say('잠깐 멈췄어요. 확인해 주세요', 6000)
  }, [agent.finishedAt, agent.finishedReason, say])

  const selectSeason = useCallback(
    (value: SeasonOverride) => {
      setSeasonOverride(value)
      void window.potato.setSeasonOverride(value)
      if (!openRef.current) say(`${SEASON_LABEL[resolveSeason(value)]} 옷으로 갈아입었어요!`, 3200)
    },
    [say]
  )

  const needsApproval = agent.pendingApprovals > 0
  let bubble = ''
  if (menu?.anchor !== 'potato' && !dragging && !planting) {
    if (needsApproval && !open) bubble = '허락이 필요해요!'
    else if (agent.running) bubble = agent.status
    else if (!open) bubble = toast
  }

  return (
    <div data-season={season} className="fixed inset-0 overflow-hidden">
      <AnimatePresence>
        {open && (
          <ChatPopup
            key="chat"
            season={season}
            bootstrap={bootstrap}
            calledAs={calledAs}
            nameAsk={nameAsk}
            onAnswerName={answerName}
            onCancelRename={() => setRenaming(false)}
            mailSetup={mailSetup}
            mail={mail}
            onMailDone={(accounts, keepOpen) => {
              setMail(accounts)
              if (!keepOpen) setMailSetup(false)
            }}
            onMailCancel={() => setMailSetup(false)}
            health={health}
            checkingHealth={checkingHealth}
            onRecheck={() => void checkHealth()}
            potato={potato}
            layout={layout}
            agent={agent}
            menuOpen={menu?.anchor === 'header'}
            onToggleMenu={() => toggleMenu('header')}
            onClose={() => setOpen(false)}
          />
        )}
      </AnimatePresence>

      {/* 흙 선: 감자와 말풍선은 이 선을 기준으로 놓인다. 채팅창이 위에 뜨면 창의 맨 아래, 아래에 뜨면 감자 키만큼 내려온 곳 */}
      <div
        className="pointer-events-none absolute inset-x-0 h-0"
        style={layout.chat === 'above' ? { bottom: 0 } : { top: POTATO_HEADROOM + potato.height }}
      >
        <SpeechBubble text={bubble} busy={agent.running && !needsApproval} open={open} potato={potato} side={layout.side} />

        <PotatoWidget
          season={season}
          size={potato}
          scale={overlay.potatoScale}
          side={layout.side}
          open={open}
          working={agent.running && !needsApproval}
          attention={needsApproval && !open}
          dragging={dragging}
          planting={planting}
          harvestCount={harvestCount}
          onToggle={() => {
            setMenu(null)
            setOpen((value) => !value)
          }}
          onMenu={() => toggleMenu(open ? 'header' : 'potato')}
          onDragStart={startDrag}
          onDragEnd={endDrag}
        />
      </div>

      <AnimatePresence>
        {menu && (
          <SeasonMenu
            key="menu"
            value={seasonOverride}
            placement={menu.placement}
            scale={overlay.potatoScale}
            moved={overlay.moved}
            hasConversation={agent.items.length > 0}
            calledAs={calledAs}
            onSelect={selectSeason}
            onScale={changeScale}
            onResetPosition={() => window.potato.resetPosition()}
            onNewChat={agent.reset}
            onRename={() => {
              setRenaming(true)
              setOpen(true)
            }}
            mailAccounts={bootstrap?.internet.email ? mail.map((account) => account.address) : null}
            onMailSetup={() => {
              setMailSetup(true)
              setOpen(true)
            }}
            onQuit={() => window.potato.quit()}
            onClose={() => setMenu(null)}
          />
        )}
      </AnimatePresence>
    </div>
  )
}
