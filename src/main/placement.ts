/**
 * 오버레이 창의 자리 — 감자 크기(배율)와 감자가 박힌 위치를 쥐고, 그에 맞춰 창을 놓는다.
 * 계산은 @shared/layout 의 순수 함수가 하고, 여기서는 화면·창(Electron)과 이어 붙이기만 한다.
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
  type Rect
} from '@shared/layout'
import type { OverlayState } from '@shared/types'

/** 끌고 있는 동안 커서를 따라가는 주기(ms) */
const DRAG_FOLLOW_MS = 8
/** 놓았다는 신호를 못 받았을 때를 위한 안전장치 */
const DRAG_TIMEOUT_MS = 60_000
/** 감자가 땅속으로 들어가는 애니메이션(Renderer)이 끝나기를 기다리는 시간 */
const PLANT_DELAY_MS = 150
const PERSIST_DELAY_MS = 400

export interface PlacementOptions {
  window: BrowserWindow
  scale: number
  /** 저장해 둔 감자 자리. null 이면 기본 자리(주 모니터 오른쪽 아래) */
  position: Point | null
  /** 크기·배치가 정해질 때마다 불린다 (Renderer 에 알린다) */
  onChange: (state: OverlayState) => void
  /** 저장할 값이 바뀌었을 때 불린다 (config.yaml 에 쓴다) */
  onPersist: (values: { scale: number; position: Point | null }) => void
}

export class WindowPlacement {
  private scale: number
  private position: Point | null
  private layout: OverlayLayout = DEFAULT_LAYOUT
  private drag: { follow: NodeJS.Timeout; watchdog: NodeJS.Timeout } | null = null
  private planting: NodeJS.Timeout | null = null
  private persisting: NodeJS.Timeout | null = null

  constructor(private readonly options: PlacementOptions) {
    this.scale = clampScale(options.scale)
    this.position = options.position
  }

  get state(): OverlayState {
    return { potatoScale: this.scale, layout: this.layout, moved: this.position !== null }
  }

  get dragging(): boolean {
    return this.drag !== null
  }

  /**
   * 감자 자리에 맞춰 창을 놓는다. 시작할 때, 그리고 해상도·작업표시줄이 바뀔 때 부른다.
   * keepSide 가 참이면 감자가 서 있는 쪽(좌/우)을 될 수 있는 한 그대로 둔다.
   */
  apply(keepSide = true): void {
    const { window } = this.options
    if (window.isDestroyed() || this.drag) return
    const potato = potatoSize(this.scale)
    const workArea = (this.position ? screen.getDisplayNearestPoint(this.position) : screen.getPrimaryDisplay()).workArea
    const wanted = this.position ?? defaultAnchor(workArea, potato)
    const prefer = this.position === null ? 'right' : keepSide ? this.layout.side : undefined
    // 저장해 둔 자리 자체는 고치지 않는다: 모니터를 잠깐 뺐다가 다시 꽂으면 감자가 원래 자리로 돌아간다.
    const result = place(wanted, workArea, potato, prefer)
    this.layout = result.layout
    window.setBounds(result.bounds)
    this.options.onChange(this.state)
  }

  setScale(value: number): void {
    const scale = clampScale(value)
    if (scale === this.scale || this.drag) return
    // 옮겨 놓은 감자는 창을 움직이지 않고 그 자리에서 커지거나 작아지도록, 지금 창에서 기준점을 다시 구한다.
    if (this.position) this.position = anchorFor(this.options.window.getBounds(), this.layout, potatoSize(scale))
    this.scale = scale
    this.apply()
    this.persistSoon()
  }

  /** 감자를 집어 들었다: 놓을 때까지 창이 커서를 따라다닌다. */
  startDrag(): void {
    const { window } = this.options
    if (this.drag || window.isDestroyed()) return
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
      window.setBounds(next)
    }

    this.drag = {
      follow: setInterval(follow, DRAG_FOLLOW_MS),
      watchdog: setTimeout(() => this.endDrag(), DRAG_TIMEOUT_MS)
    }
  }

  /** 감자를 내려놓았다: 그 자리를 기억하고, 채팅창이 화면 안에 펼쳐지도록 창 배치를 다시 고른다. */
  endDrag(): void {
    const { window } = this.options
    if (!this.cancelDrag() || window.isDestroyed()) return
    this.position = anchorFor(window.getBounds(), this.layout, potatoSize(this.scale))
    this.planting = setTimeout(() => {
      this.planting = null
      this.apply(false)
      this.persistSoon()
    }, PLANT_DELAY_MS)
  }

  /** 기본 자리(오른쪽 아래)로 돌려보낸다. */
  resetPosition(): void {
    if (this.drag) return
    this.position = null
    this.apply()
    this.persistSoon()
  }

  dispose(): void {
    this.cancelDrag()
    if (this.planting) clearTimeout(this.planting)
    if (this.persisting) {
      clearTimeout(this.persisting)
      this.persisting = null
      this.options.onPersist({ scale: this.scale, position: this.position })
    }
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
