import { describe, expect, it } from 'vitest'
import { createDesktopWindows, macDesktopWindows, type MacWindowInfo } from '../src/main/desktopWindows'
import { appName, DEFAULT_PERCH_APPS, findLedges } from '../src/main/ground'
import { potatoSize, type Rect } from '../src/shared/layout'

/** macOS 의 창 서버가 돌려주는 창 하나를 흉내 낸다. 실제 창 목록은 여기서 읽지 않는다 */
const info = (number: number, pid: number, bounds: Rect | null, extra: Partial<MacWindowInfo> = {}): MacWindowInfo => ({
  number,
  pid,
  layer: 0,
  alpha: 1,
  onscreen: true,
  bounds,
  ...extra
})

const PATHS: Record<number, string> = {
  100: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  200: '/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app/Contents/MacOS/Safari',
  300: '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
  999: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
}
const appOf = (pid: number): string => (PATHS[pid] ? appName(PATHS[pid]) : '')
const OWN_PID = 999

const BROWSER: Rect = { x: 400, y: 300, width: 1000, height: 600 }

describe('macOS 의 창 목록에서 감자가 따져 볼 창 고르기', () => {
  it('보통 층의 보이는 창을 앞에 있는 것부터 그대로 돌려준다', () => {
    const windows = macDesktopWindows([info(7, 300, { x: 10, y: 50, width: 800, height: 600 }), info(5, 100, BROWSER)], OWN_PID, appOf)
    expect(windows).toEqual([
      { id: '7:300', app: 'visual studio code', bounds: { x: 10, y: 50, width: 800, height: 600 }, framed: true, owned: false },
      { id: '5:100', app: 'chrome', bounds: BROWSER, framed: true, owned: false }
    ])
  })

  it('감자 자신의 창은 뺀다', () => {
    expect(macDesktopWindows([info(1, OWN_PID, BROWSER), info(2, 200, BROWSER)], OWN_PID, appOf).map((w) => w.id)).toEqual(['2:200'])
  })

  it('보통 층이 아닌 창(메뉴 막대 · Dock · 메뉴 · 떠 있는 패널 · 다른 감자)은 뺀다', () => {
    const windows = macDesktopWindows(
      [
        info(1, 50, { x: 0, y: 0, width: 1920, height: 30 }, { layer: 24 }),
        info(2, 51, { x: 0, y: 0, width: 1920, height: 1080 }, { layer: 25 }),
        info(3, 52, { x: 1400, y: 300, width: 420, height: 640 }, { layer: 3 }),
        info(4, 100, BROWSER, { layer: 101 }),
        info(5, 53, { x: 0, y: 0, width: 1920, height: 1080 }, { layer: -2147483601 }),
        info(6, 200, BROWSER)
      ],
      OWN_PID,
      appOf
    )
    expect(windows.map((w) => w.id)).toEqual(['6:200'])
  })

  it('보이지 않는 창(최소화 · 다른 데스크탑 · 투명 · 크기 없음 · 자리 모름)은 뺀다', () => {
    const windows = macDesktopWindows(
      [
        info(1, 100, BROWSER, { onscreen: false }),
        info(2, 100, BROWSER, { alpha: 0 }),
        info(3, 100, { x: 0, y: 0, width: 0, height: 600 }),
        info(4, 100, null),
        info(5, 0, BROWSER),
        info(6, 100, BROWSER)
      ],
      OWN_PID,
      appOf
    )
    expect(windows.map((w) => w.id)).toEqual(['6:100'])
  })

  it('소수로 온 자리는 정수로 맞춘다', () => {
    const [window] = macDesktopWindows([info(1, 100, { x: 400.5, y: 299.6, width: 1000.2, height: 600 })], OWN_PID, appOf)
    expect(window.bounds).toEqual({ x: 401, y: 300, width: 1000, height: 600 })
  })

  it('프로그램을 알아내지 못한 창은 턱이 되지 못하지만 뒤의 창은 가린다', () => {
    const area: Rect = { x: 0, y: 30, width: 1920, height: 1050 }
    const potato = potatoSize(0.55)
    const apps = new Set(DEFAULT_PERCH_APPS)
    const alone = macDesktopWindows([info(1, 200, BROWSER)], OWN_PID, appOf)
    expect(findLedges(alone, apps, [area], potato)).toHaveLength(1)

    // 프로세스 번호 12345 는 경로를 읽지 못했다(app 이 빈 문자열). 브라우저의 위쪽 테두리를 전부 덮고 있다.
    const covered = macDesktopWindows([info(2, 12345, { x: 300, y: 200, width: 1300, height: 400 }), info(1, 200, BROWSER)], OWN_PID, appOf)
    expect(covered[0].app).toBe('')
    expect(findLedges(covered, apps, [area], potato)).toEqual([])
  })
})

describe('다른 창을 읽는 도구 만들기', () => {
  it('Windows 와 macOS 가 아닌 OS 에서는 만들지 않는다 (감자는 바닥에만 선다)', () => {
    expect(createDesktopWindows({ platform: 'linux', pid: 1, toDip: (rect) => rect })).toBeNull()
  })
})
