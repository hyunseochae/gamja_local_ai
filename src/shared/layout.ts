/**
 * 감자 크기·위치와 오버레이 창 배치 계산. Main(창 배치)과 Renderer(창 안 배치)가 함께 쓴다.
 * 순수 함수뿐이라 Electron 없이 테스트할 수 있다.
 *
 * 기준점(anchor)은 "감자가 땅에 박힌 자리" — 감자의 가로 가운데, 흙 선의 높이 — 의 화면 좌표다.
 * 창은 그 기준점에 맞춰 놓이고, 감자가 화면 어디에 있든 채팅창이 화면 안에 펼쳐지도록
 * 감자가 창의 어느 쪽(left/right)에 서는지, 채팅창이 감자 위/아래 어디에 뜨는지를 고른다.
 */

/** SPEC §4: 감자의 기본 폭. 실제 폭은 여기에 배율(potatoScale)을 곱한다. */
export const POTATO_BASE_WIDTH = 140
/** 감자 PNG 의 가로:세로 (scripts/make-cutouts.py 의 공통 캔버스) */
export const POTATO_ASPECT = 600 / 728

export const POTATO_SCALE_MIN = 0.4
export const POTATO_SCALE_MAX = 1.5
export const POTATO_SCALE_DEFAULT = 0.75

export const WINDOW_WIDTH = 420
/** SPEC §4: 채팅창이 펼쳐졌을 때를 감안한 창 높이. 화면에 자리가 모자라면 줄어든다. */
export const WINDOW_MAX_HEIGHT = 640
/** 감자와 창 옆 가장자리 사이의 간격 */
export const POTATO_SIDE_MARGIN = 30
/** 채팅창이 감자 아래에 뜰 때, 뽑힌 감자가 통통 튈 수 있게 감자 머리 위에 두는 여유 */
export const POTATO_HEADROOM = 34

export interface Point {
  x: number
  y: number
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface PotatoSize {
  width: number
  height: number
}

/** 창 안에서의 배치 */
export interface OverlayLayout {
  /** 감자가 창의 어느 쪽에 서 있는가 */
  side: 'left' | 'right'
  /** 채팅창이 감자의 위/아래 어디에 뜨는가 */
  chat: 'above' | 'below'
}

export const DEFAULT_LAYOUT: OverlayLayout = { side: 'right', chat: 'above' }

export function clampScale(value: unknown): number {
  const scale = typeof value === 'number' && Number.isFinite(value) ? value : POTATO_SCALE_DEFAULT
  return Math.round(Math.min(POTATO_SCALE_MAX, Math.max(POTATO_SCALE_MIN, scale)) * 100) / 100
}

export function potatoSize(scale: number): PotatoSize {
  const width = Math.round(POTATO_BASE_WIDTH * clampScale(scale))
  return { width, height: Math.round(width / POTATO_ASPECT) }
}

const clamp = (value: number, min: number, max: number): number => (max < min ? min : Math.min(max, Math.max(min, value)))

/** 기본 자리: 작업 영역의 오른쪽 아래 */
export function defaultAnchor(workArea: Rect, potato: PotatoSize): Point {
  return {
    x: workArea.x + workArea.width - POTATO_SIDE_MARGIN - Math.round(potato.width / 2),
    y: workArea.y + workArea.height
  }
}

/** 감자가 화면(작업 영역) 밖으로 나가지 않게 기준점을 가둔다. */
export function clampAnchor(anchor: Point, workArea: Rect, potato: PotatoSize): Point {
  const half = Math.round(potato.width / 2)
  return {
    x: Math.round(clamp(anchor.x, workArea.x + POTATO_SIDE_MARGIN + half, workArea.x + workArea.width - POTATO_SIDE_MARGIN - half)),
    y: Math.round(clamp(anchor.y, workArea.y + potato.height + POTATO_HEADROOM, workArea.y + workArea.height))
  }
}

/** 주어진 배치에서 기준점에 맞는 창의 위치 (높이는 height 그대로) */
export function boundsFor(anchor: Point, layout: OverlayLayout, potato: PotatoSize, height: number): Rect {
  const half = Math.round(potato.width / 2)
  return {
    x: layout.side === 'right' ? anchor.x + half + POTATO_SIDE_MARGIN - WINDOW_WIDTH : anchor.x - half - POTATO_SIDE_MARGIN,
    y: layout.chat === 'above' ? anchor.y - height : anchor.y - potato.height - POTATO_HEADROOM,
    width: WINDOW_WIDTH,
    height
  }
}

/** boundsFor 의 역: 지금 창 위치에서 감자의 기준점을 구한다. */
export function anchorFor(bounds: Rect, layout: OverlayLayout, potato: PotatoSize): Point {
  const half = Math.round(potato.width / 2)
  return {
    x: layout.side === 'right' ? bounds.x + WINDOW_WIDTH - POTATO_SIDE_MARGIN - half : bounds.x + POTATO_SIDE_MARGIN + half,
    y: layout.chat === 'above' ? bounds.y + bounds.height : bounds.y + POTATO_HEADROOM + potato.height
  }
}

export interface Placement {
  /** 화면 안으로 가둔 기준점 */
  anchor: Point
  layout: OverlayLayout
  bounds: Rect
}

/**
 * 기준점에 감자를 심었을 때의 창 배치.
 *  - 좌우: 창이 화면 안에 들어오는 쪽. 둘 다 되면 prefer(지금 쪽)를 따르고, 없으면 화면의 오른쪽 절반은 right.
 *  - 상하: 채팅창을 감자 위에 다 펼칠 수 있으면 위, 아니면 아래 중 더 넓은 쪽. 그래도 모자라면 창 높이를 줄인다.
 */
export function place(wanted: Point, workArea: Rect, potato: PotatoSize, prefer?: OverlayLayout['side']): Placement {
  const anchor = clampAnchor(wanted, workArea, potato)
  const half = Math.round(potato.width / 2)

  const fitsRight = anchor.x + half + POTATO_SIDE_MARGIN - WINDOW_WIDTH >= workArea.x
  const fitsLeft = anchor.x - half - POTATO_SIDE_MARGIN + WINDOW_WIDTH <= workArea.x + workArea.width
  let side: OverlayLayout['side']
  if (fitsRight && fitsLeft) side = prefer ?? (anchor.x >= workArea.x + workArea.width / 2 ? 'right' : 'left')
  else if (fitsLeft) side = 'left'
  else side = 'right'

  const roomAbove = anchor.y - workArea.y
  const roomBelow = workArea.y + workArea.height - (anchor.y - potato.height - POTATO_HEADROOM)
  const chat: OverlayLayout['chat'] = roomAbove >= WINDOW_MAX_HEIGHT || roomAbove >= roomBelow ? 'above' : 'below'
  const height = Math.round(Math.min(WINDOW_MAX_HEIGHT, chat === 'above' ? roomAbove : roomBelow))

  const layout: OverlayLayout = { side, chat }
  const bounds = boundsFor(anchor, layout, potato, height)
  // 화면이 창보다 좁은 드문 경우에도 창이 화면 왼쪽 밖으로 나가지 않게 한다.
  bounds.x = Math.round(clamp(bounds.x, workArea.x, Math.max(workArea.x, workArea.x + workArea.width - WINDOW_WIDTH)))
  return { anchor, layout, bounds }
}
