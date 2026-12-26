/**
 * 다른 프로그램의 창이 화면 어디에 있는지 읽는다 — 감자가 브라우저 창 위에 올라앉을 때 쓴다 (ground.ts).
 *
 * 읽는 것은 창의 자리 · 어느 프로그램의 창인지(실행 파일 이름) · 창의 종류(스타일)뿐이다.
 * 창 제목과 창 안의 내용은 읽지 않고, 읽은 것은 감자 자리를 정하는 데만 쓰며 어디에도 적거나 내보내지 않는다.
 *
 * Windows 에서만 된다 (user32 · dwmapi 를 koffi 로 부른다). 다른 OS 에서는 null 을 돌려주고 감자는 바닥에만 선다.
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
}

export interface DesktopWindowsOptions {
  platform: NodeJS.Platform
  /** 이 앱의 프로세스 번호 — 감자 자신의 창은 목록에서 뺀다 */
  pid: number
  /** OS 가 준 화면 좌표(물리 픽셀)를 Electron 의 화면 좌표(DIP)로 바꾼다 */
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

/** 이 OS 에서 다른 창의 자리를 읽을 수 있으면 그 도구를, 아니면 null 을 돌려준다. */
export function createDesktopWindows(options: DesktopWindowsOptions): DesktopWindows | null {
  if (options.platform !== 'win32') return null
  try {
    return createWin32(options)
  } catch (error) {
    console.warn('[desktop] 다른 창의 자리를 읽을 수 없어 감자는 바닥에만 있습니다:', error instanceof Error ? error.message : error)
    return null
  }
}
