/**
 * 픽셀 단위 히트 테스트.
 * 감자 PNG 는 네모난 이미지지만 모서리는 투명하다. 알파 값을 미리 읽어 두고
 * "진짜 감자가 있는 픽셀"에서만 마우스를 받도록 해서, 투명한 모서리의 클릭은 뒤쪽 창으로 보낸다.
 */

export interface AlphaMap {
  width: number
  height: number
  data: Uint8Array
}

const MAP_WIDTH = 120
const cache = new Map<string, Promise<AlphaMap | null>>()

export function loadAlphaMap(src: string): Promise<AlphaMap | null> {
  let pending = cache.get(src)
  if (!pending) {
    pending = new Promise<AlphaMap | null>((resolve) => {
      const image = new Image()
      image.onload = () => {
        try {
          const width = MAP_WIDTH
          const height = Math.max(1, Math.round((MAP_WIDTH * image.naturalHeight) / image.naturalWidth))
          const canvas = document.createElement('canvas')
          canvas.width = width
          canvas.height = height
          const context = canvas.getContext('2d', { willReadFrequently: true })
          if (!context) return resolve(null)
          context.drawImage(image, 0, 0, width, height)
          const pixels = context.getImageData(0, 0, width, height).data
          const data = new Uint8Array(width * height)
          for (let i = 0; i < data.length; i++) data[i] = pixels[i * 4 + 3]
          resolve({ width, height, data })
        } catch {
          resolve(null)
        }
      }
      image.onerror = () => resolve(null)
      image.src = src
    })
    cache.set(src, pending)
  }
  return pending
}

/** 화면 좌표 (x, y) 가 요소 안의 불투명한 픽셀 위인가. 알파 맵이 없으면 사각형 전체를 인정한다. */
export function isOpaqueAt(element: Element, map: AlphaMap | null, x: number, y: number): boolean {
  const rect = element.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0) return false
  const u = (x - rect.left) / rect.width
  const v = (y - rect.top) / rect.height
  if (u < 0 || u >= 1 || v < 0 || v >= 1) return false
  if (!map) return true
  const px = Math.min(map.width - 1, Math.floor(u * map.width))
  const py = Math.min(map.height - 1, Math.floor(v * map.height))
  return map.data[py * map.width + px] > 40
}

type HitTest = (x: number, y: number) => boolean
const hitTests = new WeakMap<Element, HitTest>()

/** data-interactive 요소에 정밀 히트 테스트를 붙인다. 해제 함수를 돌려준다. */
export function registerHitTest(element: Element, test: HitTest): () => void {
  hitTests.set(element, test)
  return () => {
    if (hitTests.get(element) === test) hitTests.delete(element)
  }
}

/** (x, y) 에서 마우스를 받아야 하는 UI(감자·채팅창·메뉴). 없으면 null → 클릭은 뒤쪽 창으로 통과 */
export function interactiveElementAt(x: number, y: number): Element | null {
  const target = document.elementFromPoint(x, y)?.closest('[data-interactive]')
  if (!target) return null
  const test = hitTests.get(target)
  return !test || test(x, y) ? target : null
}

// ── 지금 커서 밑에 있는 인터랙티브 요소 (useClickThrough 가 갱신, 감자의 호버 반응이 구독) ──
let underCursor: Element | null = null
const subscribers = new Set<() => void>()

export function setElementUnderCursor(element: Element | null): void {
  if (element === underCursor) return
  underCursor = element
  subscribers.forEach((notify) => notify())
}

export function getElementUnderCursor(): Element | null {
  return underCursor
}

export function subscribeElementUnderCursor(notify: () => void): () => void {
  subscribers.add(notify)
  return () => {
    subscribers.delete(notify)
  }
}
