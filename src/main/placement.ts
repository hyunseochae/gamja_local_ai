/**
 * 오버레이 창의 자리 — 감자 크기(배율)와 감자가 박힌 위치를 쥐고, 그에 맞춰 창을 놓는다.
 * 계산은 @shared/layout 과 ./ground 의 순수 함수가 하고, 여기서는 화면·창(Electron)과 이어 붙이기만 한다.
 *
 * 감자가 설 수 있는 곳은 두 가지뿐이다: 화면 바닥, 그리고 브라우저 창의 위쪽 테두리(턱).
 *  - 끌어다 놓으면 아래로 떨어져 처음 닿는 땅에 박힌다.
 *  - 창 위에 올라앉은 감자는 그 창이 움직이면 따라간다. 창이 가려지거나 최소화 · 최대화되면 바닥으로 내려와 기다리고,
 *    다시 드러나면 올라간다. 창이 닫히면 바닥에 남는다.
 *  - macOS 는 창이 최소화 · 확대될 때 줄어들며 날아가는 모습까지 창의 자리로 알려 준다(desktop.animates).
 *    그 길은 따라가지 않고 제자리에서 기다렸다가, 창이 사라지거나 멈춘 뒤에 자리를 다시 정한다.
 */
import { screen, type BrowserWindow } from 'electron'
import {
  anchorFor,
  boundsFor,
  clampAnchor,
  clampScale,
  defaultAnchor,
  DEFAULT_LAYOUT,
  place,
  potatoSize,
  type OverlayLayout,
  type Point,
  type PotatoSize,
  type Rect
} from '@shared/layout'
import type { OverlayState } from '@shared/types'
import type { DesktopWindows } from './desktopWindows'
import { findLedges, floorAnchor, isMorphing, land, ledgeAt, ledgesOfWindow, perchAnchor, type Ledge, type Perch } from './ground'

/** 끌고 있는 동안 커서를 따라가는 주기(ms) */
const DRAG_FOLLOW_MS = 8
/** 놓았다는 신호를 못 받았을 때를 위한 안전장치 */
const DRAG_TIMEOUT_MS = 60_000
/** 감자가 땅속으로 들어가는 애니메이션(Renderer)이 끝나기를 기다리는 시간 */
const PLANT_DELAY_MS = 150
const PERSIST_DELAY_MS = 400
/** 놓은 감자가 땅까지 떨어지는 시간 (거리에 따라 이 사이에서 정한다) */
const FALL_MIN_MS = 70
const FALL_MAX_MS = 420
/** 올라앉은 창이 움직였는지 보는 주기(ms) */
const PERCH_FOLLOW_MS = 16
/** 올라앉은 자리가 가려졌는지 · 다시 드러났는지 보는 주기(ms). 창 목록을 전부 읽는다 */
const PERCH_WATCH_MS = 250
/** 창이 이만큼 멈춰 있으면 채팅창이 펼쳐질 방향을 다시 고르고 자리를 저장한다 */
const PERCH_SETTLE_MS = 300
/** 바닥에서 기다리던 감자는 턱이 이 횟수만큼 연달아 비어 있어야 다시 올라간다 (창이 겹쳐 지나갈 때 오르내리지 않게) */
const CLIMB_AFTER_CHECKS = 2

export interface PlacementOptions {
  window: BrowserWindow
  scale: number
  /** 저장해 둔 감자 자리. null 이면 기본 자리(주 모니터 오른쪽 아래) */
  position: Point | null
  /** 다른 창의 자리를 읽는 도구. null 이면 감자는 바닥에만 선다 */
  desktop: DesktopWindows | null
  /** 감자가 올라앉을 수 있는 창의 프로그램 이름 (ui.perchApps) */
  perchApps: readonly string[]
  /** 크기·배치가 정해질 때마다 불린다 (Renderer 에 알린다) */
  onChange: (state: OverlayState) => void
  /** 감자를 땅속으로 넣으라고 알린다. 곧이어 창을 새 자리에 놓고 onChange 를 부른다 */
  onPlant: () => void
  /** 저장할 값이 바뀌었을 때 불린다 (config.yaml 에 쓴다) */
  onPersist: (values: { scale: number; position: Point | null }) => void
}

const sameRect = (a: Rect | null, b: Rect | null): boolean =>
  a !== null && b !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
const samePoint = (a: Point, b: Point): boolean => a.x === b.x && a.y === b.y

export class WindowPlacement {
  private scale: number
  /** 감자의 자리(저장되는 값). 창 위에 있으면 그 턱 위의 점, 바닥이면 바닥의 점. null 은 기본 자리 */
  private position: Point | null
  /** 지금 감자가 실제로 서 있는 기준점 */
  private anchor: Point = { x: 0, y: 0 }
  private bounds: Rect = { x: 0, y: 0, width: 0, height: 0 }
  private layout: OverlayLayout = DEFAULT_LAYOUT
  private readonly apps: ReadonlySet<string>

  /** 올라앉기로 한 창. 그 창이 닫히거나 감자를 다른 데 놓으면 null */
  private perch: Perch | null = null
  /** 지금 그 창 위에 서 있는가. 거짓이면 바닥에서 턱이 다시 드러나기를 기다리는 중이다 */
  private perched = false
  /** 저장해 둔 자리가 어느 창 위였는지 찾아봤는가 (시작할 때 한 번) */
  private adopted = false
  private perchBounds: Rect | null = null
  private perchMovedAt = 0
  /** 올라앉은 창이 모양을 바꾸며 날아가는 중인가 (macOS 의 최소화 · 확대 애니메이션). 그동안은 따라가지 않는다 */
  private morphing = false
  private clearChecks = 0
  /** 바닥에서 기다리는 동안 마지막으로 본 그 창의 자리 (macOS: 창이 멈춘 뒤에 올라가려고 견준다) */
  private waitBounds: Rect | null = null
  private follow: NodeJS.Timeout | null = null
  private watch: NodeJS.Timeout | null = null

  private drag: { follow: NodeJS.Timeout; watchdog: NodeJS.Timeout } | null = null
  private fall: NodeJS.Timeout | null = null
  private planting: NodeJS.Timeout | null = null
  private persisting: NodeJS.Timeout | null = null

  constructor(private readonly options: PlacementOptions) {
    this.scale = clampScale(options.scale)
    this.position = options.position
    this.apps = new Set(options.perchApps)
  }

  get state(): OverlayState {
    return { potatoScale: this.scale, layout: this.layout, moved: this.position !== null }
  }

  /** 감자를 들고 있거나, 놓은 감자가 떨어지는 중인가 */
  get dragging(): boolean {
    return this.drag !== null || this.fall !== null
  }

  /**
   * 감자 자리에 맞춰 창을 놓는다. 시작할 때, 그리고 해상도·작업표시줄이 바뀔 때 부른다.
   * keepSide 가 참이면 감자가 서 있는 쪽(좌/우)을 될 수 있는 한 그대로 둔다.
   */
  apply(keepSide = true): void {
    const { window } = this.options
    if (window.isDestroyed() || this.dragging) return
    const potato = potatoSize(this.scale)
    if (!this.adopted) this.adopt(potato)

    const spot = this.perch ? this.perchSpot(potato) : null
    this.perched = spot !== null
    let wanted: Point
    let workArea: Rect
    if (spot) {
      wanted = spot
      workArea = this.areaAt(spot)
      this.position = spot
      this.perchBounds = this.perch ? (this.options.desktop?.boundsOf(this.perch.window) ?? null) : null
    } else if (this.position) {
      // 바닥은 그 화면의 작업 영역 아래 끝이다. 저장해 둔 높이는 어느 화면인지 고르는 데만 쓴다.
      workArea = this.areaAt(this.position)
      wanted = floorAnchor(this.position.x, workArea, potato)
    } else {
      workArea = screen.getPrimaryDisplay().workArea
      wanted = defaultAnchor(workArea, potato)
    }
    const prefer = this.position === null ? 'right' : keepSide ? this.layout.side : undefined
    // 저장해 둔 자리 자체는 고치지 않는다: 모니터를 잠깐 뺐다가 다시 꽂으면 감자가 원래 자리로 돌아간다.
    const result = place(wanted, workArea, potato, prefer)
    this.layout = result.layout
    this.anchor = result.anchor
    this.bounds = result.bounds
    this.perchMovedAt = 0
    this.morphing = false
    this.clearChecks = 0
    this.waitBounds = null
    window.setBounds(result.bounds)
    this.syncWatchers()
    this.options.onChange(this.state)
  }

  setScale(value: number): void {
    const scale = clampScale(value)
    if (scale === this.scale || this.dragging) return
    // 창을 움직이지 않고 감자만 그 자리에서 커지거나 작아지도록, 지금 창에서 기준점을 다시 구한다.
    // (크기 슬라이더가 창 안에 있어서, 창이 움직이면 슬라이더가 커서 밑에서 달아난다)
    const x = anchorFor(this.bounds, this.layout, potatoSize(scale)).x
    if (this.perch && this.perched && this.perchBounds) this.perch = { ...this.perch, offset: x - this.perchBounds.x }
    else if (this.position) this.position = { x, y: this.position.y }
    this.scale = scale
    this.apply()
    this.persistSoon()
  }

  /** 감자를 집어 들었다: 놓을 때까지 창이 커서를 따라다닌다. */
  startDrag(): void {
    const { window } = this.options
    if (this.dragging || window.isDestroyed()) return
    if (this.planting) {
      clearTimeout(this.planting)
      this.planting = null
    }
    const grabbed = screen.getCursorScreenPoint()
    const start = window.getBounds()
    const offset = { x: grabbed.x - start.x, y: grabbed.y - start.y }
    let last: Rect = start

    const follow = (): void => {
      if (window.isDestroyed()) {
        this.cancelDrag()
        return
      }
      const cursor = screen.getCursorScreenPoint()
      const potato = potatoSize(this.scale)
      const raw = { ...start, x: cursor.x - offset.x, y: cursor.y - offset.y }
      // 창은 화면 밖으로 삐져나가도 되지만, 감자는 커서가 있는 화면 안에 머문다.
      const anchor = clampAnchor(anchorFor(raw, this.layout, potato), screen.getDisplayNearestPoint(cursor).workArea, potato)
      const next = boundsFor(anchor, this.layout, potato, start.height)
      if (next.x === last.x && next.y === last.y) return
      last = next
      this.anchor = anchor
      this.bounds = next
      window.setBounds(next)
    }

    this.drag = {
      follow: setInterval(follow, DRAG_FOLLOW_MS),
      watchdog: setTimeout(() => this.endDrag(), DRAG_TIMEOUT_MS)
    }
  }

  /** 감자를 내려놓았다: 아래로 떨어져 처음 닿는 땅(브라우저 창 위 또는 바닥)에 박히고, 그 자리를 기억한다. */
  endDrag(): void {
    const { window } = this.options
    if (!this.cancelDrag() || window.isDestroyed()) return
    const potato = potatoSize(this.scale)
    this.bounds = window.getBounds()
    const drop = anchorFor(this.bounds, this.layout, potato)
    const landing = land(drop, this.ledges(potato), this.areaAt(drop), potato)
    this.perch = landing.ledge ? { window: landing.ledge.window, offset: landing.anchor.x - landing.ledge.left } : null
    this.perched = false
    this.position = landing.anchor
    this.syncWatchers()
    this.fallTo(drop, landing.anchor, potato, () => this.replant(false))
  }

  /** 기본 자리(오른쪽 아래)로 돌려보낸다. */
  resetPosition(): void {
    if (this.dragging) return
    this.perch = null
    this.position = null
    this.apply()
    this.persistSoon()
  }

  dispose(): void {
    this.cancelDrag()
    if (this.fall) clearInterval(this.fall)
    if (this.follow) clearInterval(this.follow)
    if (this.watch) clearInterval(this.watch)
    if (this.planting) clearTimeout(this.planting)
    this.fall = this.follow = this.watch = this.planting = null
    if (this.persisting) {
      clearTimeout(this.persisting)
      this.persisting = null
      this.options.onPersist({ scale: this.scale, position: this.position })
    }
  }

  // ── 땅 찾기 ──────────────────────────────────────────────

  /** 기준점이 놓인 화면의 작업 영역. 기준점은 감자의 아랫변이라, 바로 위의 점으로 화면을 고른다 */
  private areaAt(point: Point): Rect {
    return screen.getDisplayNearestPoint({ x: point.x, y: point.y - 1 }).workArea
  }

  private workAreas(): Rect[] {
    return screen.getAllDisplays().map((display) => display.workArea)
  }

  /** 지금 화면에서 감자가 올라앉을 수 있는 턱들 */
  private ledges(potato: PotatoSize): Ledge[] {
    const { desktop } = this.options
    if (!desktop || this.apps.size === 0) return []
    try {
      return findLedges(desktop.list(), this.apps, this.workAreas(), potato)
    } catch (error) {
      console.warn('[placement] 창 목록을 읽지 못했습니다:', error instanceof Error ? error.message : error)
      return []
    }
  }

  /** 올라앉은 창 위에서 감자가 지금 설 자리. 설 수 없으면 null */
  private perchSpot(potato: PotatoSize): Point | null {
    return this.perch ? perchAnchor(this.perch, this.ledges(potato), potato) : null
  }

  /** 앱을 켰을 때: 저장해 둔 자리가 브라우저 창 위였다면 그 창에 다시 올라앉는다. */
  private adopt(potato: PotatoSize): void {
    this.adopted = true
    if (!this.position) return
    const ledge = ledgeAt(this.position, this.ledges(potato), potato)
    if (ledge) this.perch = { window: ledge.window, offset: Math.min(ledge.to, Math.max(ledge.from, this.position.x)) - ledge.left }
  }

  // ── 창 위에 올라앉은 동안 ──────────────────────────────────

  private get busy(): boolean {
    return this.dragging || this.planting !== null || this.options.window.isDestroyed()
  }

  private syncWatchers(): void {
    const wantFollow = this.perch !== null && this.perched
    const wantWatch = this.perch !== null
    if (wantFollow && !this.follow) this.follow = setInterval(() => this.followPerch(), PERCH_FOLLOW_MS)
    if (!wantFollow && this.follow) {
      clearInterval(this.follow)
      this.follow = null
    }
    if (wantWatch && !this.watch) this.watch = setInterval(() => this.watchPerch(), PERCH_WATCH_MS)
    if (!wantWatch && this.watch) {
      clearInterval(this.watch)
      this.watch = null
    }
  }

  /** 올라앉은 창이 움직이면 그대로 따라간다. 움직이는 동안에는 창 안 배치를 바꾸지 않는다 (감자가 깜빡이지 않게). */
  private followPerch(): void {
    const { desktop, window } = this.options
    if (this.busy || !desktop || !this.perch || !this.perched) return
    const bounds = desktop.boundsOf(this.perch.window)
    if (!bounds) {
      this.stepDown()
      return
    }
    if (!sameRect(bounds, this.perchBounds)) {
      const before = this.perchBounds
      this.perchBounds = bounds
      if (desktop.animates && (this.morphing || (before !== null && isMorphing(before, bounds)))) {
        // macOS: 최소화 · 확대하는 창은 줄어들며 Dock 까지 날아가는 모습이 그대로 자리로 읽힌다.
        // 따라가면 감자가 화면을 가로질러 끌려가므로, 제자리에 서서 창이 사라지거나 멈추기를 기다린다.
        this.morphing = true
        this.perchMovedAt = Date.now()
        return
      }
      const potato = potatoSize(this.scale)
      const spot = perchAnchor(this.perch, ledgesOfWindow(this.perch.window, bounds, this.workAreas(), potato), potato)
      if (!spot) {
        this.stepDown()
        return
      }
      this.perchMovedAt = Date.now()
      if (samePoint(spot, this.anchor)) return
      this.anchor = spot
      this.position = spot
      this.bounds = boundsFor(spot, this.layout, potato, this.bounds.height)
      window.setBounds(this.bounds)
    } else if (this.perchMovedAt !== 0 && Date.now() - this.perchMovedAt >= PERCH_SETTLE_MS) {
      this.perchMovedAt = 0
      if (this.morphing) {
        // 창이 새 모양으로 멈췄다(확대 · 전체 화면 등): 턱이 남아 있으면 그 자리에 옮겨 심고, 없으면 바닥으로 내려간다.
        this.morphing = false
        if (this.perchSpot(potatoSize(this.scale))) this.replant()
        else this.stepDown()
        return
      }
      this.settle()
    }
  }

  /** 창이 멈췄다: 채팅창이 화면 안에 펼쳐지도록 배치를 다시 고르고, 자리를 저장한다. */
  private settle(): void {
    const potato = potatoSize(this.scale)
    const result = place(this.anchor, this.areaAt(this.anchor), potato, this.layout.side)
    if (result.layout.side !== this.layout.side || result.layout.chat !== this.layout.chat) {
      this.replant()
      return
    }
    if (!sameRect(result.bounds, this.bounds)) {
      this.bounds = result.bounds
      this.options.window.setBounds(result.bounds)
    }
    this.persistSoon()
  }

  /** 올라앉은 자리가 가려졌으면 바닥으로 내려오고, 바닥에서 기다리던 중에 다시 드러났으면 올라간다. */
  private watchPerch(): void {
    const { desktop } = this.options
    if (this.busy || !desktop || !this.perch) return
    if (!desktop.exists(this.perch.window)) {
      // 창이 닫혔다: 바닥이 이제 감자의 자리다.
      const wasPerched = this.perched
      this.perch = null
      if (wasPerched) this.stepDown()
      else this.syncWatchers()
      return
    }
    const spot = this.perchSpot(potatoSize(this.scale))
    if (this.perched) {
      if (!spot) this.stepDown()
      else if (this.perchMovedAt === 0 && sameRect(desktop.boundsOf(this.perch.window), this.perchBounds) && !samePoint(spot, this.anchor)) {
        // 창은 그대로인데 서 있던 곳만 다른 창에 가려졌다(또는 다시 드러났다): 옆으로 비켜 선다.
        this.replant()
      }
    } else if (spot) {
      if (desktop.animates) {
        // macOS: 되돌린 창은 Dock 에서 날아오는 동안에도 턱이 읽힌다. 창이 멈춘 뒤부터 센다 (날아오는 창 위로 올라가지 않게).
        const bounds = desktop.boundsOf(this.perch.window)
        if (!sameRect(bounds, this.waitBounds)) {
          this.waitBounds = bounds
          this.clearChecks = 0
        }
      }
      this.clearChecks += 1
      if (this.clearChecks >= CLIMB_AFTER_CHECKS) this.replant()
    } else {
      this.clearChecks = 0
      this.waitBounds = null
    }
  }

  /** 턱에서 내려와 바로 아래 바닥에 선다. 올라앉기로 한 창(perch)은 기억해 두었다가, 턱이 다시 드러나면 올라간다. */
  private stepDown(): void {
    const potato = potatoSize(this.scale)
    this.perched = false
    this.morphing = false
    this.position = floorAnchor(this.anchor.x, this.areaAt(this.anchor), potato)
    this.syncWatchers()
    this.replant()
  }

  // ── 움직이기 ──────────────────────────────────────────────

  /** 감자를 땅속에 넣었다가(Renderer) 새 자리에서 다시 올라오게 한다. 창 안 배치가 바뀌는 순간을 땅속에서 넘긴다. */
  private replant(keepSide = true): void {
    if (this.planting) clearTimeout(this.planting)
    this.options.onPlant()
    this.planting = setTimeout(() => {
      this.planting = null
      this.apply(keepSide)
      this.persistSoon()
    }, PLANT_DELAY_MS)
  }

  /** 놓은 자리에서 내려앉을 자리까지, 점점 빨라지며 떨어진다. */
  private fallTo(from: Point, to: Point, potato: PotatoSize, done: () => void): void {
    const { window } = this.options
    const distance = Math.hypot(to.x - from.x, to.y - from.y)
    if (distance < 2) {
      done()
      return
    }
    const duration = Math.min(FALL_MAX_MS, Math.max(FALL_MIN_MS, Math.sqrt(distance) * 16))
    const height = this.bounds.height
    const started = Date.now()
    this.fall = setInterval(() => {
      if (window.isDestroyed()) {
        if (this.fall) clearInterval(this.fall)
        this.fall = null
        return
      }
      const t = Math.min(1, (Date.now() - started) / duration)
      const eased = t * t
      this.anchor = { x: Math.round(from.x + (to.x - from.x) * eased), y: Math.round(from.y + (to.y - from.y) * eased) }
      this.bounds = boundsFor(this.anchor, this.layout, potato, height)
      window.setBounds(this.bounds)
      if (t < 1) return
      if (this.fall) clearInterval(this.fall)
      this.fall = null
      done()
    }, DRAG_FOLLOW_MS)
  }

  private cancelDrag(): boolean {
    if (!this.drag) return false
    clearInterval(this.drag.follow)
    clearTimeout(this.drag.watchdog)
    this.drag = null
    return true
  }

  private persistSoon(): void {
    if (this.persisting) clearTimeout(this.persisting)
    this.persisting = setTimeout(() => {
      this.persisting = null
      this.options.onPersist({ scale: this.scale, position: this.position })
    }, PERSIST_DELAY_MS)
  }
}
