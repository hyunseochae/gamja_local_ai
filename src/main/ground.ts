/**
 * 감자가 설 수 있는 땅 — 화면 바닥과, 브라우저 창의 위쪽 테두리("턱").
 * 감자는 이 둘 말고 다른 곳(허공)에는 서지 않는다. 끌어다 놓으면 아래로 떨어져 가장 먼저 닿는 땅에 박힌다.
 *
 * 순수 함수뿐이라 Electron·OS 없이 테스트할 수 있다. 창 목록은 desktopWindows.ts 가 읽어 온다.
 * 좌표는 모두 화면 좌표(DIP)이고, "기준점"은 @shared/layout 과 같이 감자의 가로 가운데 · 흙 선 높이다.
 */
import path from 'node:path'
import { clampAnchor, POTATO_HEADROOM, POTATO_SIDE_MARGIN, type Point, type PotatoSize, type Rect } from '@shared/layout'

/** 감자가 올라앉을 수 있는 창의 프로그램 — 웹 브라우저들 (ui.perchApps 의 기본값) */
export const DEFAULT_PERCH_APPS = ['chrome', 'msedge', 'whale', 'firefox', 'brave', 'opera', 'vivaldi', 'arc']

/** 실행 파일 경로나 이름 → 견주기 좋은 프로그램 이름 ("C:\\…\\Chrome.exe" → "chrome") */
export function appName(file: string): string {
  return path.win32
    .basename(file.trim())
    .toLowerCase()
    .replace(/\.exe$/, '')
}

/** 화면에 보이는 다른 프로그램의 창 하나 */
export interface DesktopWindow {
  /** 창을 가리키는 값. 앱이 켜져 있는 동안에만 뜻이 있다 */
  id: string
  /** 어느 프로그램의 창인가 — 실행 파일 이름에서 확장자를 뗀 소문자 ("chrome") */
  app: string
  bounds: Rect
  /** 제목 줄이나 크기 조절 테두리가 있는 창인가 (메뉴 · 툴팁 · 위젯이 아니다) */
  framed: boolean
  /** 다른 창에 딸린 창인가 (대화 상자 등) */
  owned: boolean
}

/** 감자가 올라앉을 수 있는 턱: 창의 위쪽 테두리 가운데 가려지지 않았고 감자가 설 자리가 있는 구간 */
export interface Ledge {
  window: string
  /** 그 창의 왼쪽 끝. 창을 따라다닐 때 감자의 자리를 여기서부터 잰다 */
  left: number
  /** 턱의 높이(창의 위쪽 테두리). 감자의 흙 선이 여기에 놓인다 */
  y: number
  /** 감자의 가로 가운데가 놓일 수 있는 범위 */
  from: number
  to: number
}

/** 감자가 올라앉기로 한 창과, 그 창의 왼쪽 끝에서 감자 가운데까지의 거리 */
export interface Perch {
  window: string
  offset: number
}

export interface Landing {
  anchor: Point
  /** 내려앉은 턱. null 이면 바닥 */
  ledge: Ledge | null
}

/** 화면의 이만큼을 덮는 창은 제목 줄이 없어도(전체 화면 영상 · 게임) 뒤의 창을 가린 것으로 본다 */
const COVER_RATIO = 0.6
/** 턱이 감자 머리보다 이만큼(감자 키의 배수)까지 위에 있어도, 놓으면 그 턱으로 올라간다 */
const REACH = 0.5
/** 저장해 둔 자리가 턱에서 이만큼(px) 안쪽이면 그 턱 위에 있던 것으로 본다 */
const ATTACH_TOLERANCE = 16

type Span = [from: number, to: number]

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
const halfOf = (potato: PotatoSize): number => Math.round(potato.width / 2)

function subtract(spans: Span[], cut: Span): Span[] {
  const rest: Span[] = []
  for (const [from, to] of spans) {
    if (cut[1] <= from || cut[0] >= to) {
      rest.push([from, to])
      continue
    }
    if (cut[0] > from) rest.push([from, cut[0]])
    if (cut[1] < to) rest.push([cut[1], to])
  }
  return rest
}

function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return width > 0 && height > 0 ? width * height : 0
}

/** 뒤에 있는 창을 가리는 창인가: 테두리가 있는 보통 창이거나, 화면을 거의 다 덮은 창 */
function covers(window: DesktopWindow, workAreas: readonly Rect[]): boolean {
  if (window.framed) return true
  return workAreas.some((area) => overlapArea(window.bounds, area) >= area.width * area.height * COVER_RATIO)
}

/** 창 하나의 위쪽 테두리에서 턱을 찾는다. inFront 는 그 창 앞에서 뒤를 가리는 창들의 자리 */
function ledgesOn(id: string, bounds: Rect, inFront: readonly Rect[], workAreas: readonly Rect[], potato: PotatoSize): Ledge[] {
  const half = halfOf(potato)
  const { x, y } = bounds
  let open: Span[] = [[x, x + bounds.width]]
  for (const front of inFront) {
    if (open.length === 0) break
    if (front.y <= y && y < front.y + front.height) open = subtract(open, [front.x, front.x + front.width])
  }
  const ledges: Ledge[] = []
  for (const area of workAreas) {
    // 감자를 다 뽑아 올릴 만큼 위가 비어 있어야 하고(clampAnchor 와 같은 기준), 바닥에 너무 붙은 턱은 바닥으로 친다.
    if (y < area.y + potato.height + POTATO_HEADROOM) continue
    if (y > area.y + area.height - Math.round(potato.height / 2)) continue
    const min = area.x + POTATO_SIDE_MARGIN
    const max = area.x + area.width - POTATO_SIDE_MARGIN
    for (const [from, to] of open) {
      const first = Math.max(from, min) + half
      const last = Math.min(to, max) - half
      if (first <= last) ledges.push({ window: id, left: x, y, from: first, to: last })
    }
  }
  return ledges
}

/**
 * 지금 화면에서 감자가 올라앉을 수 있는 턱을 모두 찾는다.
 * windows 는 앞에 있는 창부터. apps 에 든 프로그램의 창(브라우저)만 턱이 된다.
 */
export function findLedges(
  windows: readonly DesktopWindow[],
  apps: ReadonlySet<string>,
  workAreas: readonly Rect[],
  potato: PotatoSize
): Ledge[] {
  const ledges: Ledge[] = []
  const inFront: Rect[] = []
  for (const window of windows) {
    if (window.framed && !window.owned && apps.has(window.app)) {
      ledges.push(...ledgesOn(window.id, window.bounds, inFront, workAreas, potato))
    }
    if (covers(window, workAreas)) inFront.push(window.bounds)
  }
  return ledges
}

/** 가려진 곳을 따지지 않은, 창 하나의 턱. 올라앉은 창이 움직일 때 빠르게 따라가는 데 쓴다 */
export function ledgesOfWindow(id: string, bounds: Rect, workAreas: readonly Rect[], potato: PotatoSize): Ledge[] {
  return ledgesOn(id, bounds, [], workAreas, potato)
}

/** 바닥(작업 영역의 아래 끝)에서 x 에 가장 가까운 자리 */
export function floorAnchor(x: number, workArea: Rect, potato: PotatoSize): Point {
  return clampAnchor({ x, y: workArea.y + workArea.height }, workArea, potato)
}

/**
 * 감자를 drop(끌려온 감자의 아랫변 가운데)에서 놓았을 때 내려앉는 자리.
 * 감자 몸이 걸친 턱이 있으면 그 턱으로 올라가고, 아니면 아래로 떨어지다 처음 만나는 턱에 앉는다. 턱이 없으면 바닥이다.
 */
export function land(drop: Point, ledges: readonly Ledge[], workArea: Rect, potato: PotatoSize): Landing {
  const half = halfOf(potato)
  const reach = drop.y - potato.height * (1 + REACH)
  const floor = workArea.y + workArea.height
  let best: Ledge | null = null
  for (const ledge of ledges) {
    if (ledge.y < reach || ledge.y < workArea.y || ledge.y >= floor) continue
    if (drop.x < ledge.from - half || drop.x > ledge.to + half) continue
    if (!best || ledge.y < best.y) best = ledge
  }
  if (best) return { anchor: { x: clamp(drop.x, best.from, best.to), y: best.y }, ledge: best }
  return { anchor: floorAnchor(drop.x, workArea, potato), ledge: null }
}

/**
 * 올라앉은 감자가 지금 서 있을 자리. 그 창의 턱이 없어졌으면(가려짐 · 위가 막힘 · 화면 밖) null.
 * 서 있던 곳만 가려졌다면 감자 한 폭 안에서 옆으로 비켜 선다.
 */
export function perchAnchor(perch: Perch, ledges: readonly Ledge[], potato: PotatoSize): Point | null {
  let best: Point | null = null
  let gap = Infinity
  for (const ledge of ledges) {
    if (ledge.window !== perch.window) continue
    const wanted = ledge.left + perch.offset
    const x = clamp(wanted, ledge.from, ledge.to)
    if (Math.abs(x - wanted) < gap) {
      gap = Math.abs(x - wanted)
      best = { x, y: ledge.y }
    }
  }
  return best !== null && gap <= potato.width ? best : null
}

/** 저장해 둔 자리가 어느 턱 위였는지 찾는다 (앱을 다시 켰을 때 그 창 위로 돌아간다). */
export function ledgeAt(point: Point, ledges: readonly Ledge[], potato: PotatoSize): Ledge | null {
  const half = halfOf(potato)
  let best: Ledge | null = null
  for (const ledge of ledges) {
    if (Math.abs(ledge.y - point.y) > ATTACH_TOLERANCE) continue
    if (point.x < ledge.from - half || point.x > ledge.to + half) continue
    if (!best || Math.abs(ledge.y - point.y) < Math.abs(best.y - point.y)) best = ledge
  }
  return best
}
