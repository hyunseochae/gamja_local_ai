/**
 * 다른 프로그램의 창이 화면 어디에 있는지 읽는다 — 감자가 브라우저 창 위에 올라앉을 때 쓴다 (ground.ts).
 *
 * 읽는 것은 창의 자리 · 어느 프로그램의 창인지(실행 파일 이름) · 창의 종류(Windows 는 스타일, macOS 는 층)뿐이다.
 * 창 제목과 창 안의 내용은 읽지 않고, 읽은 것은 감자 자리를 정하는 데만 쓰며 어디에도 적거나 내보내지 않는다.
 *
 * Windows 는 user32 · dwmapi 를, macOS 는 CoreGraphics 의 창 목록(CGWindowList)을 koffi 로 부른다.
 * 다른 OS 에서는 null 을 돌려주고 감자는 바닥에만 선다.
 * 여기서 부르는 함수는 모두 창에 메시지를 보내지 않는 것들이라, 멈춘 프로그램이 있어도 감자가 따라 멈추지 않는다.
 */
import { createRequire } from 'node:module'
import type { Rect } from '@shared/layout'
import { appName, type DesktopWindow } from './ground'

export interface DesktopWindows {
  /** 화면에 보이는 창들, 앞에 있는 것부터. 이 앱의 창과 클릭이 통과하는 오버레이 · 도구 창은 뺀다 */
  list(): DesktopWindow[]
  /** 창 하나의 지금 자리. 보이지 않으면(최소화 · 다른 가상 데스크톱 · 닫힘) null */
  boundsOf(id: string): Rect | null
  /** 창이 아직 열려 있는가 (최소화했어도 참) */
  exists(id: string): boolean
  /**
   * 창이 최소화 · 확대될 때 줄어들며 날아가는 모습까지 "자리"로 읽히는 OS 인가 (macOS).
   * 참이면 감자는 그런 움직임을 따라가지 않고 창이 멈추기를 기다린다 (placement.ts).
   */
  readonly animates: boolean
}

export interface DesktopWindowsOptions {
  platform: NodeJS.Platform
  /** 이 앱의 프로세스 번호 — 감자 자신의 창은 목록에서 뺀다 */
  pid: number
  /** OS 가 준 화면 좌표(물리 픽셀)를 Electron 의 화면 좌표(DIP)로 바꾼다. Windows 에서만 부른다 (macOS 는 처음부터 같은 좌표다) */
  toDip: (rect: Rect) => Rect
}

const GWL_STYLE = -16
const GWL_EXSTYLE = -20
const GW_OWNER = 4
const WS_CAPTION = 0x00c00000
const WS_THICKFRAME = 0x00040000
const WS_EX_TRANSPARENT = 0x00000020
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_NOACTIVATE = 0x08000000
const DWMWA_EXTENDED_FRAME_BOUNDS = 9
const DWMWA_CLOAKED = 14
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
/** 프로세스 번호 → 프로그램 이름을 기억해 두는 시간. 번호는 다른 프로그램이 다시 쓸 수 있다 */
const APP_NAME_TTL_MS = 15_000

function createWin32(options: DesktopWindowsOptions): DesktopWindows {
  // 다른 OS 에서는 이 패키지를 아예 올리지 않도록, 쓸 때 불러온다.
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')
  const user32 = koffi.load('user32.dll')
  const dwmapi = koffi.load('dwmapi.dll')
  const kernel32 = koffi.load('kernel32.dll')

  koffi.proto('int __stdcall PotatoDeskEnumWindowsProc(void *hwnd, intptr_t lParam)')
  const EnumWindows = user32.func('int __stdcall EnumWindows(PotatoDeskEnumWindowsProc *proc, intptr_t lParam)')
  const IsWindow = user32.func('int __stdcall IsWindow(void *hwnd)')
  const IsWindowVisible = user32.func('int __stdcall IsWindowVisible(void *hwnd)')
  const IsIconic = user32.func('int __stdcall IsIconic(void *hwnd)')
  const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(void *hwnd, int index)')
  const GetWindow = user32.func('void * __stdcall GetWindow(void *hwnd, uint32_t command)')
  const GetWindowRect = user32.func('int __stdcall GetWindowRect(void *hwnd, void *rect)')
  const GetWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(void *hwnd, _Out_ uint32_t *pid)')
  const DwmGetWindowAttribute = dwmapi.func('int32_t __stdcall DwmGetWindowAttribute(void *hwnd, uint32_t attribute, void *value, uint32_t size)')
  const OpenProcess = kernel32.func('void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)')
  const QueryFullProcessImageNameW = kernel32.func(
    'int __stdcall QueryFullProcessImageNameW(void *process, uint32_t flags, void *buffer, _Inout_ uint32_t *size)'
  )
  const CloseHandle = kernel32.func('int __stdcall CloseHandle(void *handle)')

  // 호출은 모두 동기라서 버퍼를 돌려 쓴다.
  const rect = Buffer.alloc(16)
  const word = Buffer.alloc(4)
  const image = Buffer.alloc(1040)

  const pidOf = (hwnd: bigint): number => {
    const out: [number] = [0]
    return GetWindowThreadProcessId(hwnd, out) ? out[0] : 0
  }

  const names = new Map<number, { app: string; at: number }>()
  const appOf = (pid: number): string => {
    const now = Date.now()
    const known = names.get(pid)
    if (known && now - known.at < APP_NAME_TTL_MS) return known.app
    let app = ''
    const handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (handle) {
      try {
        const size: [number] = [image.length / 2 - 1]
        if (QueryFullProcessImageNameW(handle, 0, image, size)) app = appName(image.toString('utf16le', 0, size[0] * 2))
      } finally {
        CloseHandle(handle)
      }
    }
    if (names.size > 512) names.clear()
    names.set(pid, { app, at: now })
    return app
  }

  /** 보이는 창의 테두리(그림자 · 보이지 않는 크기 조절 여백을 뺀 자리). 보이지 않으면 null */
  const frameOf = (hwnd: bigint): Rect | null => {
    if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return null
    // 다른 가상 데스크톱의 창 · 잠든 스토어 앱은 "보이는" 창으로 나오지만 실제로는 가려져(cloaked) 있다.
    if (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, word, 4) === 0 && word.readUInt32LE(0) !== 0) return null
    if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rect, 16) !== 0 && !GetWindowRect(hwnd, rect)) return null
    const left = rect.readInt32LE(0)
    const top = rect.readInt32LE(4)
    const width = rect.readInt32LE(8) - left
    const height = rect.readInt32LE(12) - top
    if (width <= 0 || height <= 0) return null
    return options.toDip({ x: left, y: top, width, height })
  }

  // 창 번호는 창이 닫힌 뒤 다른 창이 다시 쓸 수 있어서, 프로세스 번호를 함께 적어 두고 견준다.
  const parse = (id: string): bigint | null => {
    const match = /^(\d+):(\d+)$/.exec(id)
    if (!match) return null
    const hwnd = BigInt(match[1])
    return IsWindow(hwnd) && pidOf(hwnd) === Number(match[2]) ? hwnd : null
  }

  return {
    animates: false,
    list() {
      const found: DesktopWindow[] = []
      EnumWindows((hwnd: bigint) => {
        try {
          if (!IsWindowVisible(hwnd)) return 1
          const pid = pidOf(hwnd)
          if (pid === 0 || pid === options.pid) return 1
          const extended = Number(GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
          if (extended & (WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE)) return 1
          const bounds = frameOf(hwnd)
          if (!bounds) return 1
          const style = Number(GetWindowLongPtrW(hwnd, GWL_STYLE))
          found.push({
            id: `${hwnd}:${pid}`,
            app: appOf(pid),
            bounds,
            framed: (style & WS_CAPTION) === WS_CAPTION || (style & WS_THICKFRAME) !== 0,
            owned: Boolean(GetWindow(hwnd, GW_OWNER))
          })
        } catch {
          // 읽는 사이에 닫힌 창은 건너뛴다
        }
        return 1
      }, 0)
      return found
    },
    boundsOf(id) {
      const hwnd = parse(id)
      return hwnd === null ? null : frameOf(hwnd)
    },
    exists(id) {
      return parse(id) !== null
    }
  }
}

// ── macOS ────────────────────────────────────────────────

const kCGWindowListOptionOnScreenOnly = 1
const kCGWindowListExcludeDesktopElements = 16
const kCFStringEncodingUTF8 = 0x08000100
const kCFNumberDoubleType = 13
/** proc_pidpath 가 받는 버퍼 크기 (PROC_PIDPATHINFO_MAXSIZE) */
const PROC_PIDPATH_SIZE = 4096

/** macOS 의 창 서버가 알려 주는 창 하나. 창 제목(kCGWindowName)은 묻지 않는다 */
export interface MacWindowInfo {
  /** 창 번호 (kCGWindowNumber) */
  number: number
  pid: number
  /** 창의 층 (kCGWindowLayer). 보통 창은 0 이고, 떠 있는 패널 · 메뉴 · Dock · 메뉴 막대는 0 이 아니다 */
  layer: number
  alpha: number
  /** 지금 이 데스크탑(Space)에 보이는가. 최소화했거나 다른 데스크탑에 있으면 거짓 */
  onscreen: boolean
  bounds: Rect | null
}

/** 감자가 따져 볼 창인가: 지금 보이는 보통 층의 창 */
function macVisible(info: MacWindowInfo): info is MacWindowInfo & { bounds: Rect } {
  return info.onscreen && info.layer === 0 && info.alpha > 0 && info.bounds !== null && info.bounds.width > 0 && info.bounds.height > 0
}

const roundRect = (rect: Rect): Rect => ({
  x: Math.round(rect.x),
  y: Math.round(rect.y),
  width: Math.round(rect.width),
  height: Math.round(rect.height)
})

/**
 * macOS 의 창 목록(앞에 있는 것부터)에서 감자가 따져 볼 창만 고른다.
 * 보통 층(0)의 창만 남긴다 — 메뉴 막대 · Dock · 메뉴 · 떠 있는 패널 · 화면을 덮는 투명 오버레이는 다른 층에 있다.
 * (감자 자신도 떠 있는 패널이라, 다른 감자가 떠 있어도 여기에 끼지 않는다.)
 * macOS 는 창에 제목 줄이 있는지 · 어느 창에 딸렸는지 알려 주지 않아서, 남은 창은 모두 테두리가 있는 독립된 창으로 친다.
 */
export function macDesktopWindows(infos: readonly MacWindowInfo[], ownPid: number, appOf: (pid: number) => string): DesktopWindow[] {
  const found: DesktopWindow[] = []
  for (const info of infos) {
    if (info.pid === ownPid || info.pid <= 0 || !macVisible(info)) continue
    found.push({ id: `${info.number}:${info.pid}`, app: appOf(info.pid), bounds: roundRect(info.bounds), framed: true, owned: false })
  }
  return found
}

function createDarwin(options: DesktopWindowsOptions): DesktopWindows {
  const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi')
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
  const libproc = koffi.load('/usr/lib/libproc.dylib')

  const CGRect = koffi.struct({ x: 'double', y: 'double', width: 'double', height: 'double' })
  const CGWindowListCopyWindowInfo = cg.func('CGWindowListCopyWindowInfo', 'void *', ['uint32_t', 'uint32_t'])
  const CGWindowListCreateDescriptionFromArray = cg.func('CGWindowListCreateDescriptionFromArray', 'void *', ['void *'])
  const CGRectMakeWithDictionaryRepresentation = cg.func('CGRectMakeWithDictionaryRepresentation', 'bool', ['void *', koffi.out(koffi.pointer(CGRect))])
  const CFArrayCreate = cf.func('CFArrayCreate', 'void *', ['void *', 'void *', 'long', 'void *'])
  const CFArrayGetCount = cf.func('CFArrayGetCount', 'long', ['void *'])
  const CFArrayGetValueAtIndex = cf.func('CFArrayGetValueAtIndex', 'void *', ['void *', 'long'])
  const CFDictionaryGetValue = cf.func('CFDictionaryGetValue', 'void *', ['void *', 'void *'])
  const CFNumberGetValue = cf.func('CFNumberGetValue', 'bool', ['void *', 'long', koffi.out(koffi.pointer('double'))])
  const CFBooleanGetValue = cf.func('CFBooleanGetValue', 'bool', ['void *'])
  const CFStringCreateWithCString = cf.func('CFStringCreateWithCString', 'void *', ['void *', 'str', 'uint32_t'])
  const CFRelease = cf.func('CFRelease', 'void', ['void *'])
  const proc_pidpath = libproc.func('proc_pidpath', 'int', ['int', 'void *', 'uint32_t'])

  // 창 정보 사전에서 꺼낼 항목의 이름. 앱이 켜져 있는 동안 계속 쓰므로 놓아주지 않는다.
  // 창 제목(kCGWindowName)은 여기에 없다 — 읽지 않는다.
  const key = (name: string): unknown => {
    const value = CFStringCreateWithCString(null, name, kCFStringEncodingUTF8)
    if (!value) throw new Error(`CFString 을 만들지 못했습니다: ${name}`)
    return value
  }
  const KEY = {
    number: key('kCGWindowNumber'),
    pid: key('kCGWindowOwnerPID'),
    layer: key('kCGWindowLayer'),
    alpha: key('kCGWindowAlpha'),
    onscreen: key('kCGWindowIsOnscreen'),
    bounds: key('kCGWindowBounds')
  }

  const numberOf = (dict: unknown, name: unknown): number | null => {
    const value = CFDictionaryGetValue(dict, name)
    if (!value) return null
    const out: [number] = [0]
    return CFNumberGetValue(value, kCFNumberDoubleType, out) ? out[0] : null
  }

  /** 창 정보의 배열을 읽는다. 받은 배열은 여기서 다 읽고 바로 놓아준다 */
  const read = (array: unknown): MacWindowInfo[] => {
    if (!array) return []
    try {
      const infos: MacWindowInfo[] = []
      const count = CFArrayGetCount(array)
      for (let index = 0; index < count; index++) {
        const dict = CFArrayGetValueAtIndex(array, index)
        if (!dict) continue
        const number = numberOf(dict, KEY.number)
        const pid = numberOf(dict, KEY.pid)
        if (number === null || pid === null) continue
        const onscreen = CFDictionaryGetValue(dict, KEY.onscreen)
        const boundsDict = CFDictionaryGetValue(dict, KEY.bounds)
        const rect = { x: 0, y: 0, width: 0, height: 0 }
        infos.push({
          number,
          pid,
          layer: numberOf(dict, KEY.layer) ?? 0,
          alpha: numberOf(dict, KEY.alpha) ?? 1,
          onscreen: onscreen ? Boolean(CFBooleanGetValue(onscreen)) : false,
          bounds: boundsDict && CGRectMakeWithDictionaryRepresentation(boundsDict, rect) ? rect : null
        })
      }
      return infos
    } finally {
      CFRelease(array)
    }
  }

  const image = Buffer.alloc(PROC_PIDPATH_SIZE)
  const names = new Map<number, { app: string; at: number }>()
  const appOf = (pid: number): string => {
    const now = Date.now()
    const known = names.get(pid)
    if (known && now - known.at < APP_NAME_TTL_MS) return known.app
    const length = proc_pidpath(pid, image, image.length)
    const app = length > 0 ? appName(image.toString('utf8', 0, length)) : ''
    if (names.size > 512) names.clear()
    names.set(pid, { app, at: now })
    return app
  }

  /**
   * 창 번호 하나로 그 창을 묻는다. 최소화했거나 숨긴 창도 나온다(onscreen 이 거짓) — 닫힌 창만 나오지 않는다.
   * (화면에 보이는 창만 주는 목록으로 물으면 최소화한 창이 닫힌 것처럼 보여, 되돌렸을 때 감자가 다시 올라가지 못한다.)
   * 창 번호는 로그인해 있는 동안 다시 쓰이지 않지만, Windows 쪽과 같이 프로세스 번호를 함께 적어 두고 견준다.
   */
  const numbers = Buffer.alloc(8)
  const find = (id: string): MacWindowInfo | null => {
    const match = /^(\d+):(\d+)$/.exec(id)
    if (!match) return null
    const number = Number(match[1])
    if (!Number.isSafeInteger(number) || number <= 0 || number > 0xffffffff) return null
    // 값이 창 번호 하나인 배열 (CFNumber 가 아니라 번호 그 자체를 담는다. 그래서 놓아줄 때 따로 할 일이 없다)
    numbers.writeBigUInt64LE(BigInt(number))
    const wanted = CFArrayCreate(null, numbers, 1, null)
    if (!wanted) return null
    let infos: MacWindowInfo[]
    try {
      infos = read(CGWindowListCreateDescriptionFromArray(wanted))
    } finally {
      CFRelease(wanted)
    }
    const info = infos.find((one) => one.number === number)
    return info && info.pid === Number(match[2]) ? info : null
  }

  return {
    animates: true,
    list() {
      const array = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, 0)
      return macDesktopWindows(read(array), options.pid, appOf)
    },
    boundsOf(id) {
      const info = find(id)
      return info && macVisible(info) ? roundRect(info.bounds) : null
    },
    exists(id) {
      return find(id) !== null
    }
  }
}

/** 이 OS 에서 다른 창의 자리를 읽을 수 있으면 그 도구를, 아니면 null 을 돌려준다. */
export function createDesktopWindows(options: DesktopWindowsOptions): DesktopWindows | null {
  if (options.platform !== 'win32' && options.platform !== 'darwin') return null
  try {
    return options.platform === 'win32' ? createWin32(options) : createDarwin(options)
  } catch (error) {
    console.warn('[desktop] 다른 창의 자리를 읽을 수 없어 감자는 바닥에만 있습니다:', error instanceof Error ? error.message : error)
    return null
  }
}
