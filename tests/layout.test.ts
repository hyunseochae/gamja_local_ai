import { describe, expect, it } from 'vitest'
import {
  anchorFor,
  boundsFor,
  clampAnchor,
  clampScale,
  defaultAnchor,
  place,
  POTATO_HEADROOM,
  POTATO_SCALE_DEFAULT,
  POTATO_SIDE_MARGIN,
  potatoSize,
  WINDOW_MAX_HEIGHT,
  WINDOW_WIDTH,
  type OverlayLayout,
  type Rect
} from '../src/shared/layout'

/** 1920×1080 화면에서 작업표시줄 40px 을 뺀 작업 영역 */
const FHD: Rect = { x: 0, y: 0, width: 1920, height: 1040 }
/** 배율 150% 인 노트북: 1280×720 에서 작업표시줄을 뺀 영역 */
const SMALL: Rect = { x: 0, y: 0, width: 1280, height: 672 }
const LAYOUTS: OverlayLayout[] = [
  { side: 'right', chat: 'above' },
  { side: 'left', chat: 'above' },
  { side: 'right', chat: 'below' },
  { side: 'left', chat: 'below' }
]

describe('감자 크기', () => {
  it('배율 1 은 SPEC 의 폭 140px 이고, 세로는 이미지 비율을 따른다', () => {
    expect(potatoSize(1)).toEqual({ width: 140, height: 170 })
    expect(potatoSize(0.5)).toEqual({ width: 70, height: 85 })
  })

  it('배율은 허용 범위로 다듬는다', () => {
    expect(clampScale(0.1)).toBe(0.4)
    expect(clampScale(9)).toBe(1.5)
    expect(clampScale(0.8349)).toBe(0.83)
    expect(clampScale(Number.NaN)).toBe(POTATO_SCALE_DEFAULT)
    expect(clampScale('big')).toBe(POTATO_SCALE_DEFAULT)
  })
})

describe('창 배치', () => {
  it('기본 자리는 크기와 상관없이 작업 영역의 오른쪽 아래다 (SPEC §4)', () => {
    for (const scale of [0.4, 0.75, 1, 1.5]) {
      const potato = potatoSize(scale)
      const result = place(defaultAnchor(FHD, potato), FHD, potato, 'right')
      expect(result.layout).toEqual({ side: 'right', chat: 'above' })
      expect(result.bounds).toEqual({ x: 1920 - WINDOW_WIDTH, y: 1040 - WINDOW_MAX_HEIGHT, width: WINDOW_WIDTH, height: WINDOW_MAX_HEIGHT })
    }
  })

  it('왼쪽 아래에 놓으면 감자가 창 왼쪽에 서고 채팅창은 오른쪽으로 펼쳐진다', () => {
    const potato = potatoSize(1)
    const result = place({ x: 5, y: 5000 }, FHD, potato)
    expect(result.anchor).toEqual({ x: POTATO_SIDE_MARGIN + 70, y: 1040 })
    expect(result.layout).toEqual({ side: 'left', chat: 'above' })
    expect(result.bounds).toEqual({ x: 0, y: 400, width: 420, height: 640 })
  })

  it('화면 위쪽에 놓으면 채팅창이 감자 아래에 뜬다', () => {
    const potato = potatoSize(1)
    const result = place({ x: 5000, y: 10 }, FHD, potato)
    // 감자 머리가 화면 밖으로 나가지 않는 가장 높은 자리
    expect(result.anchor.y).toBe(potato.height + POTATO_HEADROOM)
    expect(result.layout).toEqual({ side: 'right', chat: 'below' })
    expect(result.bounds).toEqual({ x: 1500, y: 0, width: 420, height: 640 })
  })

  it('위아래 어느 쪽에도 다 펼칠 수 없으면 넓은 쪽을 고르고 창 높이를 줄인다', () => {
    const potato = potatoSize(1)
    const high = place({ x: 640, y: 300 }, SMALL, potato)
    expect(high.layout.chat).toBe('below')
    expect(high.bounds.y).toBe(300 - potato.height - POTATO_HEADROOM)
    expect(high.bounds.y + high.bounds.height).toBe(672)

    const low = place({ x: 640, y: 600 }, SMALL, potato)
    expect(low.layout.chat).toBe('above')
    expect(low.bounds).toMatchObject({ y: 0, height: 600 })
  })

  it('어디에 놓아도 창은 작업 영역 안에 있다', () => {
    for (const area of [FHD, SMALL, { x: -1920, y: 120, width: 1920, height: 1040 }]) {
      for (const scale of [0.4, 1, 1.5]) {
        const potato = potatoSize(scale)
        for (let x = area.x - 200; x <= area.x + area.width + 200; x += 97) {
          for (let y = area.y - 200; y <= area.y + area.height + 200; y += 89) {
            const { bounds, anchor, layout } = place({ x, y }, area, potato)
            expect(bounds.x).toBeGreaterThanOrEqual(area.x)
            expect(bounds.y).toBeGreaterThanOrEqual(area.y)
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(area.x + area.width)
            expect(bounds.y + bounds.height).toBeLessThanOrEqual(area.y + area.height)
            // 채팅창을 쓸 만한 높이는 늘 남는다
            expect(bounds.height - potato.height).toBeGreaterThanOrEqual(180)
            // 창 안에서 감자가 그려지는 자리가 기준점과 맞는다
            expect(anchorFor(bounds, layout, potato)).toEqual(anchor)
          }
        }
      }
    }
  })

  it('가운데에서는 화면의 오른쪽 절반이면 오른쪽, 왼쪽 절반이면 왼쪽에 서고, 지금 쪽을 지키라고 하면 지킨다', () => {
    const potato = potatoSize(1)
    expect(place({ x: 1200, y: 1040 }, FHD, potato).layout.side).toBe('right')
    expect(place({ x: 700, y: 1040 }, FHD, potato).layout.side).toBe('left')
    expect(place({ x: 700, y: 1040 }, FHD, potato, 'right').layout.side).toBe('right')
  })

  it('기준점 ↔ 창 위치 변환은 서로 역이다', () => {
    const potato = potatoSize(0.75)
    for (const layout of LAYOUTS) {
      const anchor = { x: 900, y: 500 }
      expect(anchorFor(boundsFor(anchor, layout, potato, 600), layout, potato)).toEqual(anchor)
    }
  })

  it('크기를 바꿔도 창은 움직이지 않는다 (감자만 그 자리에서 커지고 작아진다)', () => {
    for (const layout of LAYOUTS) {
      const before = boundsFor({ x: 900, y: 500 }, layout, potatoSize(1), 600)
      const bigger = potatoSize(1.5)
      expect(boundsFor(anchorFor(before, layout, bigger), layout, bigger, 600)).toEqual(before)
    }
  })

  it('감자는 화면 가장자리에서 여백만큼 떨어져 있다', () => {
    const potato = potatoSize(1)
    expect(clampAnchor({ x: 99999, y: -50 }, FHD, potato)).toEqual({ x: 1920 - POTATO_SIDE_MARGIN - 70, y: potato.height + POTATO_HEADROOM })
  })
})
