import { describe, expect, it } from 'vitest'
import {
  appName,
  DEFAULT_PERCH_APPS,
  findLedges,
  floorAnchor,
  isMorphing,
  land,
  ledgeAt,
  ledgesOfWindow,
  perchAnchor,
  type DesktopWindow
} from '../src/main/ground'
import { POTATO_HEADROOM, POTATO_SIDE_MARGIN, potatoSize, type Rect } from '../src/shared/layout'

/** 1920×1080 화면에서 작업표시줄 40px 을 뺀 작업 영역 */
const FHD: Rect = { x: 0, y: 0, width: 1920, height: 1040 }
const SECOND: Rect = { x: 1920, y: 0, width: 1920, height: 1040 }
/** 폭 140 · 키 170 */
const POTATO = potatoSize(1)
const APPS = new Set(DEFAULT_PERCH_APPS)

const win = (id: string, app: string, bounds: Rect, extra: Partial<DesktopWindow> = {}): DesktopWindow => ({
  id,
  app,
  bounds,
  framed: true,
  owned: false,
  ...extra
})

/** 화면 가운데쯤 떠 있는 브라우저 창. 위쪽 테두리는 y=300, x 는 400~1400 */
const BROWSER = win('browser', 'chrome', { x: 400, y: 300, width: 1000, height: 600 })
const ledgesOf = (...windows: DesktopWindow[]): ReturnType<typeof findLedges> => findLedges(windows, APPS, [FHD], POTATO)

describe('프로그램 이름', () => {
  it('실행 파일 경로에서 이름만 소문자로 남긴다', () => {
    expect(appName('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')).toBe('chrome')
    expect(appName('MSEdge.EXE')).toBe('msedge')
    expect(appName('  whale  ')).toBe('whale')
  })

  it('macOS 에서는 실행 파일이 아니라 앱 이름으로 부르고, 브라우저는 Windows 와 같은 이름이 된다', () => {
    expect(appName('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')).toBe('chrome')
    expect(appName('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')).toBe('msedge')
    expect(appName('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')).toBe('brave')
    expect(appName('/Applications/Firefox.app/Contents/MacOS/firefox')).toBe('firefox')
    expect(appName('/Applications/Whale.app/Contents/MacOS/Whale')).toBe('whale')
    expect(appName('/Applications/Arc.app/Contents/MacOS/Arc')).toBe('arc')
    expect(appName('/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app/Contents/MacOS/Safari')).toBe('safari')
    // 실행 파일 이름이 "Electron" 인 앱도 앱 이름으로 구별된다
    expect(appName('/Applications/Visual Studio Code.app/Contents/MacOS/Electron')).toBe('visual studio code')
    expect(appName('/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')).toBe('electron')
    // 시험판은 정식판과 같은 프로그램으로 친다
    expect(appName('/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary')).toBe('chrome')
    expect(appName('/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox')).toBe('firefox')
    expect(appName('/Applications/Safari Technology Preview.app/Contents/MacOS/Safari Technology Preview')).toBe('safari')
  })

  it('설정에 Mac 의 앱 이름을 적어도 같은 이름으로 맞춰진다', () => {
    expect(appName('Google Chrome')).toBe('chrome')
    expect(appName('Microsoft Edge.app')).toBe('msedge')
    expect(appName('Visual Studio Code')).toBe('visual studio code')
    // 한글 이름은 자모가 풀려 있어도(NFD) 같은 이름이다
    expect(appName('/Applications/카카오톡.app/Contents/MacOS/KakaoTalk'.normalize('NFD'))).toBe('카카오톡')
  })

  it('기본값에 Safari 가 들어 있다', () => {
    expect(DEFAULT_PERCH_APPS).toContain('safari')
  })
})

describe('턱 찾기 — 감자가 올라앉을 수 있는 곳', () => {
  it('브라우저 창의 위쪽 테두리가 턱이 된다. 감자가 다 올라설 수 있는 범위만이다', () => {
    expect(ledgesOf(BROWSER)).toEqual([{ window: 'browser', left: 400, y: 300, from: 470, to: 1330 }])
  })

  it('브라우저가 아닌 창, 다른 창에 딸린 창, 테두리 없는 창은 턱이 아니다', () => {
    expect(ledgesOf(win('code', 'code', BROWSER.bounds))).toEqual([])
    expect(ledgesOf(win('dialog', 'chrome', BROWSER.bounds, { owned: true }))).toEqual([])
    expect(ledgesOf(win('popup', 'chrome', BROWSER.bounds, { framed: false }))).toEqual([])
  })

  it('설정에서 프로그램을 비우면 턱이 없다 (감자는 바닥에만 선다)', () => {
    expect(findLedges([BROWSER], new Set(), [FHD], POTATO)).toEqual([])
  })

  it('최대화했거나 화면 위에 붙어 있어 감자를 뽑아 올릴 자리가 없으면 턱이 아니다', () => {
    expect(ledgesOf(win('max', 'chrome', { x: -8, y: -8, width: 1936, height: 1056 }))).toEqual([])
    const lowest = POTATO.height + POTATO_HEADROOM
    expect(ledgesOf(win('high', 'chrome', { x: 400, y: lowest - 1, width: 1000, height: 600 }))).toEqual([])
    expect(ledgesOf(win('ok', 'chrome', { x: 400, y: lowest, width: 1000, height: 600 }))).toHaveLength(1)
  })

  it('바닥에 거의 붙은 창, 감자보다 좁은 창은 턱이 아니다', () => {
    expect(ledgesOf(win('low', 'chrome', { x: 400, y: 1000, width: 1000, height: 300 }))).toEqual([])
    expect(ledgesOf(win('narrow', 'chrome', { x: 400, y: 300, width: 120, height: 600 }))).toEqual([])
  })

  it('화면 밖으로 삐져나간 부분에는 서지 않는다', () => {
    const [ledge] = ledgesOf(win('wide', 'chrome', { x: -300, y: 300, width: 2600, height: 600 }))
    expect(ledge).toMatchObject({ left: -300, from: POTATO_SIDE_MARGIN + 70, to: 1920 - POTATO_SIDE_MARGIN - 70 })
  })

  it('앞의 창이 가린 구간은 턱에서 빠진다', () => {
    const left = win('left', 'code', { x: 300, y: 200, width: 500, height: 400 })
    expect(ledgesOf(left, BROWSER)).toEqual([{ window: 'browser', left: 400, y: 300, from: 870, to: 1330 }])

    const middle = win('middle', 'code', { x: 700, y: 250, width: 200, height: 200 })
    expect(ledgesOf(middle, BROWSER).map(({ from, to }) => [from, to])).toEqual([
      [470, 630],
      [970, 1330]
    ])

    const all = win('all', 'code', { x: 0, y: 0, width: 1920, height: 1040 })
    expect(ledgesOf(all, BROWSER)).toEqual([])
  })

  it('뒤에 있는 창, 위쪽 테두리에 닿지 않는 창은 가리지 않는다', () => {
    const cover = win('cover', 'code', { x: 300, y: 200, width: 500, height: 400 })
    expect(ledgesOf(BROWSER, cover)).toHaveLength(1)
    expect(ledgesOf(BROWSER, cover)[0]).toMatchObject({ from: 470, to: 1330 })

    const above = win('above', 'code', { x: 300, y: 100, width: 800, height: 150 })
    expect(ledgesOf(above, BROWSER)[0]).toMatchObject({ from: 470, to: 1330 })
  })

  it('테두리 없는 창은 화면을 거의 다 덮을 때만(전체 화면 영상 · 게임) 가린 것으로 본다', () => {
    const widget = win('widget', 'widget', { x: 600, y: 280, width: 300, height: 100 }, { framed: false })
    expect(ledgesOf(widget, BROWSER)[0]).toMatchObject({ from: 470, to: 1330 })

    const fullscreen = win('video', 'player', { x: 0, y: 0, width: 1920, height: 1080 }, { framed: false })
    expect(ledgesOf(fullscreen, BROWSER)).toEqual([])
  })

  it('앞에 있는 브라우저 창은 뒤의 브라우저 창을 가리면서 자신도 턱이 된다', () => {
    const front = win('front', 'msedge', { x: 500, y: 250, width: 600, height: 300 })
    const back = win('back', 'chrome', { x: 300, y: 500, width: 1200, height: 400 })
    expect(ledgesOf(front, back)).toEqual([
      { window: 'front', left: 500, y: 250, from: 570, to: 1030 },
      { window: 'back', left: 300, y: 500, from: 370, to: 430 },
      { window: 'back', left: 300, y: 500, from: 1170, to: 1430 }
    ])
  })

  it('두 화면에 걸친 창은 화면마다 따로 턱이 된다', () => {
    const spanning = win('span', 'chrome', { x: 1500, y: 300, width: 900, height: 500 })
    expect(findLedges([spanning], APPS, [FHD, SECOND], POTATO).map(({ from, to }) => [from, to])).toEqual([
      [1570, 1820],
      [2020, 2330]
    ])
  })
})

describe('내려앉기 — 놓은 감자는 아래로 떨어져 처음 닿는 땅에 박힌다', () => {
  const ledges = ledgesOf(BROWSER)

  it('브라우저 창 위에서 놓으면 그 창 위에 앉는다', () => {
    const landing = land({ x: 900, y: 150 }, ledges, FHD, POTATO)
    expect(landing.anchor).toEqual({ x: 900, y: 300 })
    expect(landing.ledge?.window).toBe('browser')
  })

  it('감자 몸이 창의 위쪽 테두리에 걸쳐 있으면 그 위로 올라간다', () => {
    expect(land({ x: 900, y: 400 }, ledges, FHD, POTATO).anchor).toEqual({ x: 900, y: 300 })
    // 탭 줄 · 주소창 높이쯤 내려와 있어도 (감자 키의 절반까지 더) 올라간다
    expect(land({ x: 900, y: 300 + 250 }, ledges, FHD, POTATO).anchor).toEqual({ x: 900, y: 300 })
  })

  it('창 안쪽 깊이 놓으면 창을 지나 바닥으로 떨어진다', () => {
    const landing = land({ x: 900, y: 300 + 260 }, ledges, FHD, POTATO)
    expect(landing).toEqual({ anchor: { x: 900, y: 1040 }, ledge: null })
  })

  it('창 옆 허공에서 놓으면 바닥으로 떨어진다', () => {
    expect(land({ x: 200, y: 150 }, ledges, FHD, POTATO)).toEqual({ anchor: { x: 200, y: 1040 }, ledge: null })
    expect(land({ x: 1700, y: 600 }, ledges, FHD, POTATO).ledge).toBeNull()
  })

  it('모서리에 반쯤 걸쳐 놓으면 창 위로 온전히 올라선다', () => {
    expect(land({ x: 420, y: 150 }, ledges, FHD, POTATO).anchor).toEqual({ x: 470, y: 300 })
    expect(land({ x: 1390, y: 150 }, ledges, FHD, POTATO).anchor).toEqual({ x: 1330, y: 300 })
  })

  it('턱이 여럿이면 떨어지다 먼저 닿는 것에 앉는다', () => {
    const front = win('front', 'msedge', { x: 500, y: 250, width: 600, height: 300 })
    const back = win('back', 'chrome', { x: 300, y: 500, width: 1200, height: 400 })
    const stacked = ledgesOf(front, back)
    expect(land({ x: 800, y: 220 }, stacked, FHD, POTATO).ledge?.window).toBe('front')
    expect(land({ x: 400, y: 220 }, stacked, FHD, POTATO).anchor).toEqual({ x: 400, y: 500 })
    // 앞 창 안쪽 깊이에서 놓으면, 그 아래에 가려져 있는 뒤 창의 테두리에는 앉지 않는다
    expect(land({ x: 800, y: 250 + 260 }, stacked, FHD, POTATO).ledge).toBeNull()
  })

  it('바닥에서는 화면 가장자리 여백을 지킨다', () => {
    expect(land({ x: 5, y: 500 }, [], FHD, POTATO).anchor).toEqual({ x: POTATO_SIDE_MARGIN + 70, y: 1040 })
    expect(floorAnchor(99999, FHD, POTATO)).toEqual({ x: 1920 - POTATO_SIDE_MARGIN - 70, y: 1040 })
  })

  it('다른 화면에 있는 턱으로는 떨어지지 않는다', () => {
    const below: Rect = { x: 0, y: 1080, width: 1920, height: 1040 }
    const lower = findLedges([win('lower', 'chrome', { x: 400, y: 1400, width: 1000, height: 500 })], APPS, [FHD, below], POTATO)
    expect(lower).toHaveLength(1)
    expect(land({ x: 900, y: 500 }, lower, FHD, POTATO)).toEqual({ anchor: { x: 900, y: 1040 }, ledge: null })
  })
})

describe('올라앉은 감자의 자리', () => {
  const perch = { window: 'browser', offset: 500 }

  it('창의 왼쪽 끝에서 잰 거리를 지키며 창을 따라간다', () => {
    expect(perchAnchor(perch, ledgesOf(BROWSER), POTATO)).toEqual({ x: 900, y: 300 })
    const moved = ledgesOfWindow('browser', { x: 600, y: 350, width: 1000, height: 600 }, [FHD], POTATO)
    expect(perchAnchor(perch, moved, POTATO)).toEqual({ x: 1100, y: 350 })
  })

  it('창이 화면 위에 붙거나 사라지면 설 자리가 없다', () => {
    expect(perchAnchor(perch, ledgesOfWindow('browser', { x: 400, y: 100, width: 1000, height: 600 }, [FHD], POTATO), POTATO)).toBeNull()
    expect(perchAnchor(perch, [], POTATO)).toBeNull()
    expect(perchAnchor({ window: 'other', offset: 500 }, ledgesOf(BROWSER), POTATO)).toBeNull()
  })

  it('서 있던 곳만 가려지면 감자 한 폭 안에서 옆으로 비켜 서고, 더 멀면 내려온다', () => {
    const cover = win('cover', 'code', { x: 300, y: 200, width: 500, height: 400 })
    const ledges = ledgesOf(cover, BROWSER)
    expect(perchAnchor({ window: 'browser', offset: 450 }, ledges, POTATO)).toEqual({ x: 870, y: 300 })
    expect(perchAnchor({ window: 'browser', offset: 100 }, ledges, POTATO)).toBeNull()
  })

  it('창이 좁아져도 창 위에 머문다', () => {
    const narrow = ledgesOfWindow('browser', { x: 400, y: 300, width: 520, height: 600 }, [FHD], POTATO)
    expect(perchAnchor(perch, narrow, POTATO)).toEqual({ x: 850, y: 300 })
  })
})

describe('저장해 둔 자리로 돌아가기', () => {
  const ledges = ledgesOf(BROWSER)

  it('저장한 자리가 턱 위(조금의 오차 안)였으면 그 턱을 찾는다', () => {
    expect(ledgeAt({ x: 900, y: 300 }, ledges, POTATO)?.window).toBe('browser')
    expect(ledgeAt({ x: 900, y: 310 }, ledges, POTATO)?.window).toBe('browser')
  })

  it('턱에서 멀면 찾지 못한다 (바닥으로 간다)', () => {
    expect(ledgeAt({ x: 900, y: 340 }, ledges, POTATO)).toBeNull()
    expect(ledgeAt({ x: 300, y: 300 }, ledges, POTATO)).toBeNull()
    expect(ledgeAt({ x: 900, y: 1040 }, ledges, POTATO)).toBeNull()
  })
})

describe('창이 모양을 바꾸며 움직이는가 — macOS 의 최소화 · 확대 애니메이션 가려내기', () => {
  const base: Rect = { x: 400, y: 300, width: 900, height: 500 }

  it('창을 옮기는 것은 아니다 (크기가 그대로다)', () => {
    expect(isMorphing(base, { ...base, x: 430, y: 280 })).toBe(false)
    expect(isMorphing(base, base)).toBe(false)
  })

  it('모서리 · 테두리를 끌어 크기를 바꾸는 것도 아니다 (맞은편 변이 제자리다)', () => {
    // 오른쪽 아래 모서리
    expect(isMorphing(base, { ...base, width: 950, height: 540 })).toBe(false)
    // 왼쪽 위 모서리: 오른쪽 · 아래쪽 변은 그대로
    expect(isMorphing(base, { x: 380, y: 270, width: 920, height: 530 })).toBe(false)
    // 위쪽 테두리만
    expect(isMorphing(base, { ...base, y: 320, height: 480 })).toBe(false)
    // 왼쪽 테두리만
    expect(isMorphing(base, { ...base, x: 350, width: 950 })).toBe(false)
  })

  it('크기가 바뀌면서 마주 보는 두 변이 함께 움직이면 애니메이션이다', () => {
    // 이 Mac 에서 최소화할 때 실제로 읽힌 자리들 (처음 두 걸음과 중간)
    expect(isMorphing({ x: -5900, y: 330, width: 900, height: 500 }, { x: -5870, y: 330, width: 901, height: 500 })).toBe(true)
    expect(isMorphing({ x: -5629, y: 330, width: 901, height: 500 }, { x: -5159, y: 331, width: 901, height: 499 })).toBe(true)
    expect(isMorphing({ x: 1803, y: 767, width: 901, height: 31 }, { x: 2402, y: 782, width: 559, height: 14 })).toBe(true)
    // 확대(화면을 채움): 네 변이 모두 움직인다
    expect(isMorphing(base, { x: 0, y: 30, width: 1920, height: 1050 })).toBe(true)
  })
})
