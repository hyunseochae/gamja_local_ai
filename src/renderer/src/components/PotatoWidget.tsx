import { motion, useAnimationControls, type TargetAndTransition, type Transition } from 'framer-motion'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { POTATO_SIDE_MARGIN, type OverlayLayout, type PotatoSize } from '@shared/layout'
import type { Season } from '@shared/types'
import {
  getElementUnderCursor,
  isOpaqueAt,
  loadAlphaMap,
  registerHitTest,
  subscribeElementUnderCursor,
  type AlphaMap
} from '../utils/hitmap'
import { potatoImage } from '../utils/season'
import { HarvestBurst } from './HarvestBurst'
import { PotatoFallback } from './PotatoFallback'
import { SoilMound } from './SoilMound'

/** 이만큼(px) 넘게 움직여야 "끌기"로 본다. 그 안쪽은 그냥 클릭이다. */
const DRAG_THRESHOLD = 6

/** 평소의 숨쉬기: 3.8초에 한 번, 키가 1.3% 늘었다 줄어든다 */
const BREATH_MS = 3800
const BREATH_AMOUNT = 0.013
/**
 * 숨쉬기는 감자가 가만히 있는 내내 도는 유일한 움직임이라, 화면 주사율대로 그리면 아무 일도 안 하는 감자가 CPU 를 계속 쓴다.
 * 투명한 창은 한 번 다시 그리는 값이 비싸다 — 실측(Windows, 165Hz 화면, 감자 크기 0.65, 코어 하나 기준):
 * 주사율대로 그리는 애니메이션일 때 32~37%(GPU 프로세스 23~26%), 1초에 10번 그리면 11~12%, 아예 멈추면 1.6%.
 *
 * 그래서 "눈에 보이는 만큼 달라졌을 때만" 다시 그린다: 감자의 키가 화면 픽셀로 BREATH_STEP_PX 만큼 달라질 때마다 한 번.
 * 숨쉬기로 달라지는 키는 감자 키의 1.3%(이 크기에서 화면 픽셀 2개 남짓)라, 한 번 숨 쉬는 동안 몇 번만 그리면 된다.
 */
const BREATH_STEP_PX = 0.5
/** 달라졌는지 살펴보는 횟수(초당). 살펴보는 것 자체는 그리지 않는다 */
const BREATH_CHECKS_PER_SECOND = 10

/**
 * 돌려준 ref 를 단 요소가 숨 쉬듯 아주 조금 늘었다 줄어든다. active 가 거짓이면 멈추고 제 크기로 돌아간다.
 * 애니메이션(CSS · WAAPI · framer-motion)으로 돌리지 않고 타이머로 값을 직접 적는다 — 그래야 다시 그리는 횟수를 우리가 정한다.
 * @param height 요소의 키(CSS px)
 */
function useBreathing(active: boolean, height: number): React.RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = ref.current
    if (!element || !active || height <= 0) return
    const started = performance.now()
    let drawn = 0
    const timer = window.setInterval(() => {
      // 창이 보이지 않을 때는 그릴 것이 없다
      if (document.hidden) return
      const phase = ((performance.now() - started) % BREATH_MS) / BREATH_MS
      const wave = 0.5 - 0.5 * Math.cos(phase * 2 * Math.PI)
      // 지금 늘어나 있어야 할 키를 화면 픽셀로 셈해, 한 걸음(BREATH_STEP_PX) 단위로 맞춘다
      const screenHeight = height * (window.devicePixelRatio || 1)
      const stretch = Math.round((screenHeight * BREATH_AMOUNT * wave) / BREATH_STEP_PX) * BREATH_STEP_PX
      if (stretch === drawn) return
      drawn = stretch
      element.style.transform = stretch === 0 ? '' : `scaleY(${(1 + stretch / screenHeight).toFixed(5)})`
    }, 1000 / BREATH_CHECKS_PER_SECOND)
    return () => {
      window.clearInterval(timer)
      element.style.transform = ''
    }
  }, [active, height])
  return ref
}

interface PotatoWidgetProps {
  season: Season
  /** 감자의 실제 크기(px). 기본 폭 140 에 배율을 곱한 값 */
  size: PotatoSize
  /** 크기 배율 (흙더미·흙 튀는 효과를 같은 비율로 맞춘다) */
  scale: number
  /** 감자가 창의 어느 쪽에 서 있는가 */
  side: OverlayLayout['side']
  /** 수확(채팅) 모드인가. false 면 땅속 대기 모드 */
  open: boolean
  /** AI 가 작업 중 — 통통 튄다 */
  working: boolean
  /** 닫혀 있는데 승인이 필요함 — 갸웃거리며 알린다 */
  attention: boolean
  /** 사용자가 감자를 집어 들고 옮기는 중 */
  dragging: boolean
  /** 내려놓은 직후 — 땅속으로 쏙 들어갔다가 새 자리에서 다시 올라온다 */
  planting: boolean
  /** 수확할 때마다 1씩 늘어난다 (흙 튀는 효과 트리거) */
  harvestCount: number
  onToggle: () => void
  onMenu: () => void
  onDragStart: () => void
  onDragEnd: () => void
}

/**
 * 4계절 감자.
 *   땅속 대기  translateY(50%) — 절반만 빼꼼
 *   호버       translateY(38%) — 살짝 올라옴
 *   수확       translateY(0%)  — 쏙 뽑힘
 *
 * 감자를 누른 채 끌면 집어 들어 다른 자리로 옮길 수 있다 (창이 커서를 따라온다).
 */
export function PotatoWidget({
  season,
  size,
  scale,
  side,
  open,
  working,
  attention,
  dragging,
  planting,
  harvestCount,
  onToggle,
  onMenu,
  onDragStart,
  onDragEnd
}: PotatoWidgetProps): React.JSX.Element {
  const src = potatoImage(season)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const useFallback = !src || failedSrc === src

  const buttonRef = useRef<HTMLButtonElement>(null)
  const alphaRef = useRef<AlphaMap | null>(null)
  // 호버 여부는 useClickThrough 가 추적하는 "커서 밑 요소"에서 얻는다 (감자의 불투명한 픽셀 위일 때만 참)
  const underCursor = useSyncExternalStore(subscribeElementUnderCursor, getElementUnderCursor)
  const hovered = underCursor !== null && underCursor === buttonRef.current

  // 투명한 모서리는 마우스를 받지 않도록 알파 맵으로 히트 테스트
  useEffect(() => {
    alphaRef.current = null
    if (!src || useFallback) return
    let alive = true
    void loadAlphaMap(src).then((map) => {
      if (alive) alphaRef.current = map
    })
    return () => {
      alive = false
    }
  }, [src, useFallback])

  useEffect(() => {
    const button = buttonRef.current
    if (!button) return
    return registerHitTest(button, (x, y) => isOpaqueAt(button, alphaRef.current, x, y))
  }, [])

  const onPotato = (event: React.MouseEvent): boolean =>
    buttonRef.current !== null && isOpaqueAt(buttonRef.current, alphaRef.current, event.clientX, event.clientY)

  // ── 끌어서 옮기기 ──
  const press = useRef<{ pointerId: number; x: number; y: number; moving: boolean } | null>(null)
  /** 끌기가 끝나며 따라오는 click 한 번은 "열기"로 치지 않는다 */
  const swallowClick = useRef(false)
  const release = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const current = press.current
    if (!current || current.pointerId !== event.pointerId) return
    press.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (!current.moving) return
    swallowClick.current = true
    window.setTimeout(() => (swallowClick.current = false), 250)
    onDragEnd()
  }

  // 뽑힐 때 길쭉해졌다가 통통, 심길 때 살짝 눌렸다가 돌아오는 스쿼시 & 스트레치
  const squash = useAnimationControls()
  const mounted = useRef(false)
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true
      return
    }
    void squash.start(
      open
        ? { scaleY: [0.9, 1.1, 0.96, 1], scaleX: [1.08, 0.93, 1.03, 1], transition: { duration: 0.55, times: [0, 0.34, 0.7, 1], ease: 'easeOut' } }
        : { scaleY: [1, 0.94, 1.02, 1], scaleX: [1, 1.05, 0.99, 1], transition: { duration: 0.42, ease: 'easeOut' } }
    )
  }, [open, squash])

  const lifted = open || dragging
  const y = planting ? '104%' : lifted ? '0%' : working ? '36%' : hovered || attention ? '38%' : '50%'
  const rise: Transition = planting
    ? { duration: 0.12, ease: 'easeIn' }
    : lifted
      ? { type: 'spring', stiffness: 430, damping: 17, mass: 0.9 }
      : { type: 'spring', stiffness: 320, damping: 23 }

  // 되풀이되는 값에만 repeat 를 걸고, 나머지 값은 짧게 제자리로 돌아오게 한다.
  // (전체에 repeat 를 걸면 "지금 값 → 0" 구간까지 끝없이 되풀이되어, 상태가 바뀐 뒤에도 감자가 주기적으로 튄다)
  const settle: Transition = { duration: 0.25, ease: 'easeOut' }
  let loop: TargetAndTransition
  if (dragging) {
    // 집어 들려서 대롱대롱
    loop = {
      y: 0,
      scaleY: 1,
      scaleX: 1,
      rotate: [0, -4, 4, -2, 2, 0],
      transition: { default: settle, rotate: { duration: 1.1, repeat: Infinity, ease: 'easeInOut' } }
    }
  } else if (working) {
    const bounce: Transition = { duration: 0.95, repeat: Infinity, repeatDelay: 0.22, ease: 'easeInOut' }
    loop = {
      y: [0, -9 * scale, 0, -4 * scale, 0],
      scaleY: [1, 1.035, 0.97, 1.015, 1],
      scaleX: [1, 0.98, 1.025, 0.99, 1],
      rotate: 0,
      transition: { default: settle, y: bounce, scaleY: bounce, scaleX: bounce }
    }
  } else if (attention) {
    loop = {
      y: 0,
      scaleY: 1,
      scaleX: 1,
      rotate: [0, -5, 5, -3, 3, 0],
      transition: { default: settle, rotate: { duration: 0.9, repeat: Infinity, repeatDelay: 1.3, ease: 'easeInOut' } }
    }
  } else {
    // 평소에는 제자리. 숨쉬기는 아래 useBreathing 이 따로 돌린다 (여기서 repeat 로 돌리면 화면 주사율대로 계속 그린다)
    loop = { y: 0, scaleX: 1, scaleY: 1, rotate: 0, transition: settle }
  }
  // 평소에는 아주 느리게 숨 쉬듯
  const breath = useBreathing(!dragging && !working && !attention && !planting, size.height)

  return (
    <div
      className="pointer-events-none absolute bottom-0"
      style={{
        [side]: POTATO_SIDE_MARGIN,
        width: size.width,
        height: size.height,
        // 흙 선(이 상자의 아랫변) 아래로 내려간 부분만 잘라 낸다 = 땅에 묻힌 부분. 위·옆으로는 자유롭게 튄다.
        clipPath: 'inset(-600px -600px 0px -600px)'
      }}
    >
      <motion.div className="absolute inset-0" initial={{ y: '104%' }} animate={{ y }} transition={rise}>
        <motion.div className="h-full w-full origin-bottom" animate={loop}>
          <div ref={breath} className="h-full w-full origin-bottom">
            <motion.div className="h-full w-full origin-bottom" animate={squash}>
              <button
                ref={buttonRef}
                type="button"
                data-interactive
                aria-label={open ? '감자 — 눌러서 채팅 닫기' : '감자 — 눌러서 채팅 열기, 끌어서 옮기기'}
                aria-expanded={open}
                className={`group pointer-events-auto block h-full w-full touch-none border-0 bg-transparent p-0 outline-none ${
                  dragging ? 'cursor-grabbing' : 'cursor-pointer'
                }`}
                onPointerDown={(event) => {
                  if (event.button !== 0 || !onPotato(event)) return
                  press.current = { pointerId: event.pointerId, x: event.screenX, y: event.screenY, moving: false }
                  // 커서가 감자를 앞질러도 놓는 순간을 놓치지 않도록 포인터를 붙잡아 둔다
                  event.currentTarget.setPointerCapture(event.pointerId)
                }}
                onPointerMove={(event) => {
                  const current = press.current
                  if (!current || current.pointerId !== event.pointerId || current.moving) return
                  if (Math.hypot(event.screenX - current.x, event.screenY - current.y) < DRAG_THRESHOLD) return
                  current.moving = true
                  onDragStart()
                }}
                onPointerUp={release}
                onPointerCancel={release}
                onLostPointerCapture={release}
                onClick={(event) => {
                  if (swallowClick.current) {
                    swallowClick.current = false
                    return
                  }
                  // 키보드(Enter·Space)로 누른 경우는 좌표가 없으므로 그대로 받는다
                  if (event.detail === 0 || onPotato(event)) onToggle()
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  if (onPotato(event)) onMenu()
                }}
              >
                <span
                  className="block h-full w-full transition-[filter] duration-200 group-focus-visible:brightness-105"
                  style={{ filter: 'drop-shadow(0 5px 6px rgb(45 25 8 / 0.3))' }}
                >
                  {useFallback ? (
                    <PotatoFallback season={season} />
                  ) : (
                    <img
                      src={src}
                      alt=""
                      draggable={false}
                      className="block h-full w-full select-none"
                      onError={() => setFailedSrc(src ?? null)}
                    />
                  )}
                </span>
              </button>
            </motion.div>
          </div>
        </motion.div>
      </motion.div>

      <SoilMound season={season} hidden={lifted || planting} scale={scale} />
      <HarvestBurst trigger={harvestCount} season={season} scale={scale} />
    </div>
  )
}
