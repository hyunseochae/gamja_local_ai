/**
 * 보안 가드 — 모든 도구 실행이 반드시 거치는 단일 관문.
 *
 *  1. 경로 검증: path.resolve + realpath 로 정규화한 뒤, 그 도구가 하려는 일(읽기·정리·새로 만들기)에
 *     허용된 범위 안인지 확인
 *  2. 셸 명령 검증: 금지 명령어 · 허용 폴더 밖을 가리키는 경로 차단
 *  3. 인터넷 도구 검증: 날씨·검색은 지역 이름·검색어만, 메일은 받는 사람·제목·본문만 다듬어 통과 (그 밖의 인자는 버린다)
 *  4. HITL: 승인 대상 도구는 사용자가 채팅창에서 [승인]을 누를 때까지 대기
 *  5. 통과한 호출에만 1회용 실행 티켓을 발급 (티켓 없이는 도구가 실행되지 않는다)
 *
 * Electron 에 의존하지 않는 순수 Node 코드라 vitest 로 단위 테스트한다. (tests/guard.test.ts)
 * 이 파일을 고치면 반드시 테스트를 돌려 보안 회귀가 없는지 확인할 것.
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isEmailAddress, MAIL_BODY_MAX, MAIL_MAX_RECIPIENTS, MAIL_SUBJECT_MAX } from '@shared/mail'
import { deviceName } from '@shared/platform'
import type { ApprovalEdits } from '@shared/types'
import { extensionsOfKind, FILE_KINDS } from './fileKinds'
import { parseForecastDays } from './weather'
import { SEARCH_QUERY_MAX } from './webSearch'

/** 차단 이유에 쓰는 이 컴퓨터의 이름 ("PC" · "Mac") */
const DEVICE = deviceName(process.platform)

export class GuardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GuardError'
  }
}

/**
 * 경로 권한은 네 겹이다. 안쪽일수록 좁다.
 *   읽기        readEverywhere 면 이 PC 의 디스크 전체(readBlocked 제외), 아니면 allowedDirectories 안
 *   옮기기      moveEverywhere 면 읽을 수 있는 곳 가운데 시스템 · 프로그램 폴더(moveBlocked)를 뺀 전체, 아니면 allowedDirectories 안
 *               — 옮기기 · 이름 바꾸기 · 폴더 만들기 · 폴더 정리
 *   정리        allowedDirectories 안 — 휴지통
 *   새로 만들기  outputDirectories 안 — 파일 쓰기 · 복사해 넣기 · 셸 명령
 */
export interface GuardPolicy {
  /** 파일을 옮기고 지울 수 있는 폴더. 정규화된 절대 경로 (normalizeAllowedDirectories 결과) */
  allowedDirectories: string[]
  /** 새 파일을 만들 수 있는 폴더 (정규화된 절대 경로). 없으면 allowedDirectories 와 같다 */
  outputDirectories?: string[]
  /** 참이면 읽기 전용 도구는 이 PC 의 어느 폴더든 읽을 수 있다 */
  readEverywhere?: boolean
  /** readEverywhere 여도 읽지 않는 곳 (비밀번호·인증 키 보관소). 정규화된 절대 경로 */
  readBlocked?: string[]
  /** 참이면 파일을 옮기고 폴더를 만드는 일을 이 PC 의 어느 폴더에서든 할 수 있다 (moveBlocked · readBlocked 제외) */
  moveEverywhere?: boolean
  /** moveEverywhere 여도 그 안의 것을 옮기지 않는 곳 (운영체제 · 프로그램 · 앱 데이터 폴더). 정규화된 절대 경로 */
  moveBlocked?: string[]
  /** 그 안의 파일은 옮겨도, 폴더 자체는 옮기지 않는 곳 (홈 폴더 · 바탕화면 · 문서 · 다운로드 따위). 정규화된 절대 경로 */
  movePinned?: string[]
  requireApprovalFor: string[]
  blockedCommands: string[]
  /** 인터넷을 쓰는 도구(날씨·검색·메일)의 정책. 없으면 셋 다 꺼진 것으로 본다 */
  internet?: InternetPolicy
}

export interface InternetPolicy {
  weather: boolean
  /** 지역을 말하지 않고 날씨를 물었을 때 쓰는 곳. 비어 있으면 도구가 "사용자에게 물어보라"고 답한다 */
  defaultPlace: string
  search: boolean
  email: boolean
  /** 연결된 메일 계정들의 보내는 주소. 하나도 없으면 빈 목록. 둘 이상이면 승인 카드에서 사용자가 고른다 */
  mailSenders: () => string[]
  /** 비어 있지 않으면 여기 적힌 주소·도메인("@example.com")에게만 보낼 수 있다. 소문자 */
  allowedRecipients: string[]
}

/** 경로 인자가 쓰이는 용도 */
export type PathRole = 'read' | 'move' | 'manage' | 'create'

export interface ToolCall {
  name: string
  args: Record<string, unknown>
}

/** MCP 도구 어노테이션에서 온 성격. 어노테이션이 없으면 MCP 기본값대로 '파괴적'으로 본다. */
export interface ToolTraits {
  readOnly: boolean
  destructive: boolean
}

/** 승인 카드에서 사용자가 고를 수 있는 것 (메일: 보내는 계정들) */
export interface ApprovalOptions {
  senders: string[]
}

export type GuardDecision =
  | { action: 'allow' | 'ask'; args: Record<string, unknown>; options?: ApprovalOptions }
  | { action: 'block'; reason: string }

/** 설정과 무관하게 항상 승인을 거치는 도구 */
export const ALWAYS_REQUIRE_APPROVAL: readonly string[] = ['run_shell', 'delete_file', 'delete_directory', 'send_email']

// ───────────────────────────── 경로 ─────────────────────────────

export function expandHome(input: string, home: string = os.homedir()): string {
  if (input === '~') return home
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(home, input.slice(2))
  return input
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** Windows 에서 다른 파일·장치를 가리키게 되는 경로 표기를 거부한다. */
function assertPlainPath(input: string): void {
  if (process.platform !== 'win32') return
  const body = input.replace(/^\\\\\?\\/, '').replace(/^[a-zA-Z]:/, '')
  if (body.includes(':')) throw new GuardError('NTFS 대체 데이터 스트림(:) 경로는 사용할 수 없습니다')
  for (const part of body.split(/[\\/]+/)) {
    if (part === '' || part === '.' || part === '..') continue
    if (WINDOWS_RESERVED_NAME.test(part)) throw new GuardError(`Windows 예약 장치 이름은 사용할 수 없습니다: ${part}`)
    if (/[. ]$/.test(part)) throw new GuardError('점이나 공백으로 끝나는 이름은 사용할 수 없습니다')
  }
}

/**
 * 존재하는 가장 깊은 상위 경로까지 realpath 로 풀고, 아직 없는 나머지는 그대로 붙인다.
 * (새로 만들 파일의 부모가 심볼릭 링크·정션으로 허용 폴더 밖을 가리키는 경우를 잡기 위함)
 */
function realpathOfExistingPrefix(absolute: string): string {
  const tail: string[] = []
  let current = absolute
  for (let hops = 0; hops < 64; hops++) {
    try {
      const real = fs.realpathSync.native(current)
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new GuardError(`경로를 확인할 수 없습니다: ${absolute}`)
      }
      // 대상이 없는(끊어진) 심볼릭 링크는 링크가 가리키는 곳을 따라가서 검사한다.
      const danglingTarget = readDanglingLink(current)
      if (danglingTarget !== null) {
        current = danglingTarget
        continue
      }
      const parent = path.dirname(current)
      if (parent === current) return absolute
      tail.push(path.basename(current))
      current = parent
    }
  }
  throw new GuardError(`경로를 확인할 수 없습니다: ${absolute}`)
}

function readDanglingLink(candidate: string): string | null {
  try {
    if (!fs.lstatSync(candidate).isSymbolicLink()) return null
    return path.resolve(path.dirname(candidate), fs.readlinkSync(candidate))
  } catch {
    return null
  }
}

/**
 * 도구 인자로 들어온 경로를 정규화한다.
 * `~` 확장 → baseDir 기준 절대 경로화(`..` 제거) → 심볼릭 링크 해소.
 *
 * Windows 의 네트워크·장치 경로(`\\서버\공유`, `\\?\…`)는 파일시스템을 건드리기 전에 거부한다.
 * 실경로를 확인하는 것만으로도 그 서버에 접속하게 되어(로그인 정보까지 건네며) 로컬 전용 원칙이 깨지기 때문이다.
 * macOS 에서는 네트워크 볼륨이 붙어 있는 자리(`/Volumes/공유` 등) 아래의 경로가 여기에 해당한다.
 * 허용 폴더 자체가 네트워크 공유에 있는 경우만 예외로, networkRoots(허용 폴더들) 안의 경로는 받는다.
 */
export function resolveSafePath(
  input: unknown,
  baseDir: string,
  home: string = os.homedir(),
  networkRoots: readonly string[] = []
): string {
  if (typeof input !== 'string' || input.trim() === '') throw new GuardError('경로가 비어 있거나 문자열이 아닙니다')
  if (input.includes('\0')) throw new GuardError('경로에 사용할 수 없는 문자가 들어 있습니다')
  const expanded = expandHome(input.trim(), home)
  assertPlainPath(expanded)
  const absolute = path.resolve(baseDir, expanded)
  const offThisDevice = process.platform === 'win32' ? absolute.startsWith('\\\\') : isOnNonLocalVolume(absolute)
  if (offThisDevice && !networkRoots.some((root) => isInside(absolute, root))) {
    throw new GuardError(`네트워크·장치 경로는 사용할 수 없습니다: ${input.trim()}`)
  }
  return realpathOfExistingPrefix(absolute)
}

// ───────────────────────────── 이 컴퓨터의 디스크인가 (macOS) ─────────────────────────────

/**
 * `mount` 의 출력에서 이 Mac 의 디스크가 아닌 볼륨이 붙어 있는 자리를 골라낸다.
 * `mount` 는 볼륨마다 "장치 on 자리 (종류, local, …)" 한 줄을 내고, 이 Mac 의 디스크에만 local 이 붙는다.
 * 네트워크 공유(smbfs · nfs · afpfs · webdav)와 자동 마운트(autofs), FUSE 볼륨에는 붙지 않는다.
 * 루트(/)가 보이지 않으면 출력을 믿을 수 없다고 보고 null 을 돌려준다.
 */
export function parseNonLocalMounts(mountOutput: string): string[] | null {
  const nonLocal: string[] = []
  let sawRoot = false
  for (const line of mountOutput.split('\n')) {
    const match = /^.+? on (\/.*) \(([^()]*)\)$/.exec(line.trimEnd())
    if (!match) continue
    const point = match[1]
    if (point === '/') sawRoot = true
    if (!match[2].split(',').some((flag) => flag.trim() === 'local')) nonLocal.push(point)
  }
  return sawRoot ? nonLocal : null
}

/** 볼륨 목록을 다시 읽는 간격(ms). 공유 폴더를 새로 붙이면 이 시간 안에 알아챈다 */
const VOLUME_CACHE_MS = 5000

/** 이 컴퓨터에 붙어 있는 볼륨 목록. 테스트에서 바꿔 끼울 수 있게 묶어 둔다 */
export const hostVolumes = {
  /** `mount` 의 출력을 읽는다 */
  read: (): string => execFileSync('/sbin/mount', { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }),
  cache: null as { at: number; nonLocal: string[] | null } | null
}

/** 이 Mac 의 디스크가 아닌 볼륨의 자리들. 알아낼 수 없으면 null. macOS 가 아니면 빈 목록 */
function nonLocalMounts(): string[] | null {
  if (process.platform !== 'darwin') return []
  const now = Date.now()
  const cached = hostVolumes.cache
  if (cached && now >= cached.at && now - cached.at < VOLUME_CACHE_MS) return cached.nonLocal
  let nonLocal: string[] | null
  try {
    nonLocal = parseNonLocalMounts(hostVolumes.read())
  } catch {
    nonLocal = null
  }
  hostVolumes.cache = { at: now, nonLocal }
  return nonLocal
}

/** macOS: 네트워크 볼륨처럼 이 Mac 밖에 있는 볼륨 아래의 경로인가 (볼륨 목록을 알 수 없으면 false — 그때는 읽기 범위 검사가 막는다) */
function isOnNonLocalVolume(target: string): boolean {
  return (nonLocalMounts() ?? []).some((point) => isInside(target, point))
}

/** 정책에 적힌 폴더들 — 네트워크 공유에 있더라도 믿는 경로 */
function trustedRoots(policy: GuardPolicy): string[] {
  return [...policy.allowedDirectories, ...(policy.outputDirectories ?? [])]
}

/**
 * macOS 의 파일시스템(APFS · HFS+)은 한글을 자모로 풀어 쓴 이름(NFD)과 완성형(NFC)을 같은 이름으로 본다.
 * 디스크에는 어느 쪽으로든 적혀 있을 수 있으므로, 경로를 견줄 때는 한쪽(NFC)으로 맞춘다.
 */
const comparable = (value: string): string => (process.platform === 'darwin' ? value.normalize('NFC') : value)

/** child 가 parent 자신이거나 그 안에 있는가 (Windows 에서는 대소문자 무시, macOS 에서는 한글 자모 분리 무시) */
export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(comparable(parent), comparable(child))
  if (relative === '') return true
  if (relative === '..' || relative.startsWith('..' + path.sep)) return false
  return !path.isAbsolute(relative)
}

export function isPathAllowed(resolvedPath: string, allowedDirectories: string[]): boolean {
  return allowedDirectories.some((dir) => isInside(resolvedPath, dir))
}

/** 설정의 allowedDirectories 를 가드가 비교에 쓰는 형태(절대·실경로)로 바꾼다. */
export function normalizeAllowedDirectories(directories: string[], home: string = os.homedir()): string[] {
  const result: string[] = []
  for (const raw of directories) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const real = realpathOfExistingPrefix(path.resolve(home, expandHome(raw.trim(), home)))
    if (path.parse(real).root === real) {
      throw new GuardError(`드라이브 루트는 허용 폴더로 지정할 수 없습니다: ${raw}`)
    }
    if (!result.some((dir) => isInside(real, dir) && isInside(dir, real))) result.push(real)
  }
  if (result.length === 0) throw new GuardError('허용 폴더(allowedDirectories)가 하나도 없습니다')
  return result
}

/** 읽기 범위를 넓혀도(readEverywhere) 기본으로 읽지 않는 곳. ~ 는 홈 폴더. (config 의 security.readBlockedPaths 기본값) */
export const DEFAULT_READ_BLOCKED: readonly string[] = [
  '~/.ssh',
  '~/.gnupg',
  '~/.aws',
  '~/.azure',
  '~/.kube',
  '~/.docker',
  '~/.config/gcloud',
  '~/.npmrc',
  '~/.netrc',
  '~/.git-credentials',
  // Windows: 자격 증명 · 암호화 키 보관소
  '~/AppData/Roaming/Microsoft/Credentials',
  '~/AppData/Local/Microsoft/Credentials',
  '~/AppData/Roaming/Microsoft/Protect',
  '~/AppData/Roaming/Microsoft/Crypto',
  '~/AppData/Local/Microsoft/Vault',
  // 브라우저 프로필 (저장된 비밀번호 · 로그인 쿠키)
  '~/AppData/Local/Google/Chrome/User Data',
  '~/AppData/Local/Microsoft/Edge/User Data',
  '~/AppData/Local/BraveSoftware',
  '~/AppData/Local/Naver/Naver Whale/User Data',
  '~/AppData/Roaming/Mozilla/Firefox/Profiles',
  // macOS: 키체인 · 비밀번호 관리자
  '~/Library/Keychains',
  '/Library/Keychains',
  '~/Library/Application Support/1Password',
  '~/Library/Group Containers/2BUA8C4S2C.com.1password',
  // macOS: 브라우저 프로필 (저장된 비밀번호 · 로그인 쿠키)
  '~/Library/Safari',
  '~/Library/Cookies',
  '~/Library/Containers/com.apple.Safari',
  '~/Library/Application Support/Google/Chrome',
  '~/Library/Application Support/Microsoft Edge',
  '~/Library/Application Support/BraveSoftware',
  '~/Library/Application Support/Naver/Whale',
  '~/Library/Application Support/Firefox',
  '~/Library/Application Support/Arc',
  '~/Library/Application Support/Chromium',
  '~/Library/Application Support/Vivaldi',
  '~/Library/Application Support/com.operasoftware.Opera',
  '~/.mozilla',
  '~/.config/google-chrome',
  // 유닉스의 장치 · 커널 가상 파일
  '/proc',
  '/sys',
  '/dev'
]

/** 읽기 차단 목록을 가드가 비교에 쓰는 형태(절대·실경로)로 바꾼다. 풀 수 없는 항목은 건너뛴다. */
export function normalizeReadBlocked(paths: readonly string[], home: string = os.homedir()): string[] {
  const result: string[] = []
  for (const raw of paths) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    // 다른 운영체제용 항목(예: Windows 에서 /proc)은 엉뚱한 곳을 가리키게 되므로 뺀다
    if (process.platform === 'win32' && raw.startsWith('/')) continue
    try {
      result.push(realpathOfExistingPrefix(path.resolve(home, expandHome(raw.trim(), home))))
    } catch {
      // 확인할 수 없는 경로
    }
  }
  return result
}

/** 새 파일을 만들 수 있는 폴더 */
export function outputDirectoriesOf(policy: GuardPolicy): string[] {
  return policy.outputDirectories && policy.outputDirectories.length > 0 ? policy.outputDirectories : policy.allowedDirectories
}

/**
 * 이 PC 의 디스크에 있는 경로인가.
 * Windows 의 UNC(\\서버\공유)·장치 경로는 PC 밖의 서버에 접속하게 되므로(로컬 전용 원칙, 자격 증명 노출) 로컬로 보지 않는다.
 * 네트워크 드라이브(Z: 등)도 실경로가 UNC 로 풀리므로 여기서 걸러진다.
 * macOS 에서는 네트워크 볼륨(/Volumes/공유 등) 아래의 경로를 로컬로 보지 않는다. 링크를 타고 그리로 들어가는 경로도
 * 실경로로 판정하므로 걸러진다. 볼륨 목록을 읽지 못하면 로컬인지 확인할 수 없으므로 로컬이 아니라고 본다.
 */
function isLocalDiskPath(resolved: string): boolean {
  if (process.platform === 'win32') return /^[a-zA-Z]:\\/.test(resolved)
  if (process.platform !== 'darwin') return true
  const nonLocal = nonLocalMounts()
  return nonLocal !== null && !nonLocal.some((point) => isInside(resolved, point))
}

/**
 * 읽지 않는 곳(blocked) 안의 경로인가.
 * macOS 의 기본 파일시스템은 대소문자를 가리지 않아 ~/.SSH 도 ~/.ssh 와 같은 폴더다.
 * 실경로는 디스크에 적힌 대소문자로 풀리지만, 차단 목록을 읽을 때 아직 없던 폴더는 적힌 그대로 남아 있으므로
 * 막는 쪽은 대소문자를 가리지 않고 견준다.
 */
function isReadBlocked(resolved: string, blocked: string): boolean {
  return process.platform === 'darwin' ? isInside(resolved.toLowerCase(), blocked.toLowerCase()) : isInside(resolved, blocked)
}

/**
 * 정규화된 경로가 그 용도(role)로 허용되는지 본다. 허용되면 null, 아니면 이유.
 * shown 은 이유에 적을 경로 표기(모델이 준 원래 값).
 */
export function checkPathScope(resolved: string, role: PathRole, policy: GuardPolicy, shown: string = resolved): string | null {
  const manage = policy.allowedDirectories
  const create = outputDirectoriesOf(policy)
  const outside = `허용된 폴더 밖의 경로입니다: ${shown}`

  if (role === 'read') {
    if (isPathAllowed(resolved, manage) || isPathAllowed(resolved, create)) return null
    if (!policy.readEverywhere) return outside
    if (!isLocalDiskPath(resolved)) return `이 ${DEVICE} 밖(네트워크·장치)의 경로는 읽을 수 없습니다: ${shown}`
    if ((policy.readBlocked ?? []).some((blocked) => isReadBlocked(resolved, blocked))) {
      return `비밀번호나 인증 정보가 보관된 곳이라 읽지 않습니다: ${shown}`
    }
    return null
  }

  if (role === 'move') {
    if (isPathAllowed(resolved, manage)) return null
    if (!policy.moveEverywhere) {
      if (!policy.readEverywhere) return outside
      return `읽기만 할 수 있는 위치입니다: ${shown} (파일을 옮길 수 있는 폴더: ${manage.join(', ')})`
    }
    if (!isLocalDiskPath(resolved)) return `이 ${DEVICE} 밖(네트워크·장치)의 경로로는 옮길 수 없습니다: ${shown}`
    if ((policy.readBlocked ?? []).some((blocked) => isReadBlocked(resolved, blocked))) {
      return `비밀번호나 인증 정보가 보관된 곳이라 건드리지 않습니다: ${shown}`
    }
    if ((policy.moveBlocked ?? []).some((blocked) => isReadBlocked(resolved, blocked))) {
      return `운영체제나 프로그램이 쓰는 곳이라 옮기지 않습니다: ${shown}`
    }
    return null
  }

  if (role === 'manage') {
    if (isPathAllowed(resolved, manage)) return null
    if (!policy.readEverywhere) return outside
    return `읽기만 할 수 있는 위치입니다: ${shown} (파일을 지울 수 있는 폴더: ${manage.join(', ')})`
  }

  if (isPathAllowed(resolved, create)) return null
  if (!policy.readEverywhere && !isPathAllowed(resolved, manage)) return outside
  return `새 파일은 ${create.join(', ')} 안에만 만들 수 있습니다 (요청한 경로: ${shown})`
}

/**
 * 옮기기 범위를 넓혀도(moveEverywhere) 그 안의 것은 옮기지 않는 곳: 운영체제 · 설치된 프로그램 · 앱 데이터.
 * 여기의 파일을 옮기면 Windows 나 프로그램이 망가진다. 설정으로 바꿀 수 없다.
 */
export function defaultMoveBlocked(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'win32') {
    const drive = (env.SystemDrive ?? 'C:') + '\\'
    return [
      env.SystemRoot ?? path.join(drive, 'Windows'),
      env.ProgramFiles ?? path.join(drive, 'Program Files'),
      env['ProgramFiles(x86)'] ?? path.join(drive, 'Program Files (x86)'),
      env.ProgramData ?? path.join(drive, 'ProgramData'),
      path.join(drive, '$Recycle.Bin'),
      path.join(drive, 'System Volume Information'),
      path.join(home, 'AppData')
    ]
  }
  if (platform === 'darwin') {
    return ['/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/private', '/opt', '/cores', '/dev', path.join(home, 'Library')]
  }
  return ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/opt', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var']
}

/**
 * 이 항목 자체를 옮겨도 되는가 (경로가 옮기기 범위 안인지는 checkPathScope 가 따로 본다). 되면 null, 아니면 이유.
 * 드라이브 · 홈 폴더와 그 위의 폴더, 바탕화면 · 문서 같은 고정된 폴더, 허용 폴더는 그 안의 파일만 옮기고 폴더째로는 옮기지 않는다.
 */
function checkMovable(resolved: string, policy: GuardPolicy, home: string, shown: string = resolved): string | null {
  const pinned = [home, ...(policy.movePinned ?? []), ...trustedRoots(policy)]
  if (path.parse(resolved).root === resolved || pinned.some((dir) => isInside(dir, resolved))) {
    return `이 폴더는 통째로 옮길 수 없습니다 (그 안의 파일은 옮길 수 있습니다): ${shown}`
  }
  return null
}

/**
 * 폴더를 훑는 도구(search_files)가 하위 항목마다 "읽어도 되는가"를 묻는 창구. Guard.readWalk 가 만든다.
 *
 * canRead 와 같은 범위 판정을 내되, 하위 항목의 실경로를 다시 풀지 않는다.
 * readdir 가 "링크가 아닌 진짜 폴더 · 파일"이라고 알려 준 항목의 실경로는 부모의 실경로 + 이름이기 때문이다
 * (심볼릭 링크 · 정션은 readdir 가 링크로 알려 주고, 훑는 쪽이 건너뛴다).
 *
 * 실측(Windows, 홈 폴더 7,868개): 하위 폴더마다 canRead 를 부르면 그것만 약 6초가 걸려(한 번에 0.7ms — realpath 0.3~0.4ms +
 * 읽기 차단 목록 37개와 견주기), 홈 폴더 전체 찾기가 6초 제한에 매번 걸려 절반에서 끊겼다. 이 창구로는 7,877번에 0.2초.
 * 같은 홈 폴더(숨김 폴더 · AppData 포함 14,510개 항목)에서 canRead 와 견주어 답이 다른 것은 1개였다: 운영체제가 열어 주지
 * 않는 폴더(realpath 가 권한 오류로 실패)를 canRead 는 "확인할 수 없음"으로 막고, 여기서는 범위만 보고 통과시킨다.
 * 그런 폴더는 읽으려 할 때 운영체제가 막으므로(훑는 쪽이 건너뛴다) 안이 드러나지 않는다.
 */
export interface ReadWalk {
  /** 가드가 실경로로 풀어 읽어도 된다고 확인한, 훑기의 시작 폴더 */
  readonly root: string
  /**
   * parent 바로 아래의 항목 name 을 읽어도 되는가.
   * parent 는 root 이거나, 이 함수가 참을 돌려준 폴더여야 한다. name 은 readdir 가 준 진짜 폴더 · 파일의 이름이어야 한다.
   */
  allows(parent: string, name: string): boolean
}

/** 견줄 후보를 고르는 데만 쓰는 느슨한 꼴. 같은 곳을 가리키는 두 경로는 (대소문자 · 한글 자모 분리와 상관없이) 이 꼴이 같다 */
const looseKey = (value: string): string => value.normalize('NFC').toLowerCase()

/**
 * root 는 실경로이고 읽기 범위 검사를 통과한 폴더여야 한다 (Guard.readWalk 가 확인하고 넘긴다).
 *
 * 부모가 읽을 수 있는 폴더일 때, 그 바로 아래 항목의 판정이 부모와 달라질 수 있는 것은
 * 그 항목 자신이 읽기 차단 목록의 한 줄이거나(차단됨), 허용 폴더 그 자체일 때(차단 목록과 겹쳐도 허용됨)뿐이다 —
 * 범위 검사는 "어느 폴더의 안인가"만 보는데, 부모가 그 폴더의 안이 아니었다면 자식이 안에 들려면 자식이 곧 그 폴더여야 한다.
 * 그래서 그런 자리(marked)에 걸리는 항목만 checkPathScope 로 제대로 묻고, 나머지는 부모의 판정을 그대로 잇는다.
 * macOS 는 네트워크 볼륨이 평범한 폴더 자리에 붙으므로(그 목록은 실행 중에 바뀐다) 모든 항목을 checkPathScope 로 묻는다.
 */
function createReadWalk(root: string, policy: GuardPolicy): ReadWalk {
  const marked = new Set([...(policy.readBlocked ?? []), ...trustedRoots(policy)].map(looseKey))
  const under = root.endsWith(path.sep) ? root : root + path.sep
  return {
    root,
    allows(parent, name) {
      // 이 창구는 root 아래를 내려가며 묻는 데만 쓴다. 다른 경로는 canRead 로 물어야 한다
      if (parent !== root && !parent.startsWith(under)) return false
      if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes(path.sep) || name.includes('\0')) return false
      try {
        assertPlainPath(name)
      } catch {
        return false
      }
      const full = path.join(parent, name)
      if (process.platform !== 'darwin' && !marked.has(looseKey(full))) return true
      return checkPathScope(full, 'read', policy) === null
    }
  }
}

/** 파일시스템 도구별 경로 인자와 그 용도 */
const PATH_ARGUMENTS: Record<string, Readonly<Record<string, PathRole>>> = {
  read_file: { path: 'read' },
  read_text_file: { path: 'read' },
  // 이미지를 이 PC 의 모델에게 보여 준다 (imageTools.ts). 읽을 수 있는 어느 파일이든
  describe_image: { path: 'read' },
  read_media_file: { path: 'read' },
  read_multiple_files: { paths: 'read' },
  list_directory: { path: 'read' },
  list_directory_with_sizes: { path: 'read' },
  directory_tree: { path: 'read' },
  search_files: { path: 'read' },
  // 읽어 둔 문서의 내용에서 찾는다 (knowledge/). 경로 인자가 없다: name 은 색인에 든 파일을 이름으로 좁히는 글일 뿐 열어 보는 경로가 아니고,
  // 색인에는 읽기 범위 안의 파일만 들어가며, 찾은 결과는 돌려주기 전에 canRead 로 다시 묻는다
  search_documents: {},
  get_file_info: { path: 'read' },
  write_file: { path: 'create' },
  append_file: { path: 'create' },
  edit_file: { path: 'create' },
  // 읽을 수 있는 어느 파일이든, 새 파일을 만들 수 있는 폴더로 복사해 올 수 있다
  copy_file: { source: 'read', destination: 'create' },
  create_directory: { path: 'move' },
  delete_file: { path: 'manage' },
  delete_directory: { path: 'manage' },
  // 옮기면 원래 자리에서 사라지므로 양쪽 모두 옮길 수 있는 곳이어야 한다
  move_file: { source: 'move', destination: 'move' }
}

/** 알려지지 않은 도구라도 이름에 이런 단어가 든 인자는 경로일 수 있다고 보고 검사한다. (filePath, output_dir …) */
const PATH_WORDS = new Set([
  'path', 'paths', 'file', 'files', 'filename', 'filepath', 'dir', 'dirs', 'directory', 'directories',
  'folder', 'folders', 'source', 'destination', 'src', 'dst', 'dest', 'target', 'cwd', 'root', 'location',
  'output', 'input'
])

function isPathLikeKey(key: string): boolean {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((word) => PATH_WORDS.has(word))
}

function looksLikePath(value: string): boolean {
  return /^(~|[a-zA-Z]:[\\/]|[\\/])/.test(value) || /[\\/]/.test(value) || /(^|[\\/])\.\.([\\/]|$)/.test(value)
}

/** 인자 속 경로를 모두 검증하고, 정규화된 절대 경로로 바꿔 넣은 새 인자를 돌려준다. */
function checkPathArguments(
  call: ToolCall,
  policy: GuardPolicy,
  home: string,
  traits?: ToolTraits
): { ok: true; args: Record<string, unknown> } | { ok: false; reason: string } {
  const baseDir = policy.allowedDirectories[0]
  const known = PATH_ARGUMENTS[call.name] ?? {}
  // 모르는 도구의 경로 인자: 읽기 전용 도구면 읽기 범위, 아니면 가장 좁은 범위(새로 만들기)로 본다
  const fallback: PathRole = traits?.readOnly ? 'read' : 'create'
  const args: Record<string, unknown> = { ...call.args }

  const check = (value: unknown, role: PathRole): string => {
    const resolved = resolveSafePath(value, baseDir, home, trustedRoots(policy))
    const refusal = checkPathScope(resolved, role, policy, String(value))
    if (refusal !== null) throw new GuardError(refusal)
    return resolved
  }

  try {
    for (const [key, value] of Object.entries(call.args)) {
      const strict = Object.hasOwn(known, key)
      const generic = !strict && isPathLikeKey(key)
      if (!strict && !generic) continue
      if (value === undefined || value === null) continue
      const role = strict ? known[key] : fallback

      if (Array.isArray(value)) {
        args[key] = value.map((item) =>
          strict || (typeof item === 'string' && looksLikePath(item)) ? check(item, role) : item
        )
      } else if (strict) {
        args[key] = check(value, role)
      } else if (typeof value === 'string' && looksLikePath(value)) {
        args[key] = check(value, role)
      }
    }
  } catch (error) {
    return { ok: false, reason: error instanceof GuardError ? error.message : '경로를 확인할 수 없습니다' }
  }
  return { ok: true, args }
}

// ───────────────────────────── 셸 명령 ─────────────────────────────

interface ShellWord {
  text: string
  quoted: boolean
}

/** 따옴표를 존중해 명령을 '단순 명령' 단위의 단어 목록으로 쪼갠다. */
function parseCommand(command: string): ShellWord[][] {
  const segments: ShellWord[][] = [[]]
  let current = ''
  let quoted = false
  let quote: string | null = null
  const push = (): void => {
    if (current !== '' || quoted) segments[segments.length - 1].push({ text: current, quoted })
    current = ''
    quoted = false
  }
  const cut = (): void => {
    push()
    if (segments[segments.length - 1].length > 0) segments.push([])
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      quoted = true
    } else if (/\s/.test(ch)) {
      if (ch === '\n' || ch === '\r') cut()
      else push()
    } else if (';|&(){}`'.includes(ch)) {
      cut()
    } else if (ch === '$' && command[i + 1] === '(') {
      cut()
      i++
    } else {
      current += ch
    }
  }
  push()
  return segments.filter((segment) => segment.length > 0)
}

/** 따옴표 안에 통째로 들어 있는 명령(`sh -c "rm -rf x"`)도 놓치지 않도록 따옴표를 무시하고 다시 쪼갠다. */
function naiveSegments(command: string): string[][] {
  return command
    .replace(/["']/g, ' ')
    .split(/\|\||&&|[;|&\n\r(){}`]|\$\(/)
    .map((segment) => segment.split(/\s+/).filter(Boolean))
    .filter((words) => words.length > 0)
}

/** `/bin/rm`, `C:\Windows\format.com`, `\rm` → `rm`, `format`, `rm` */
function commandName(word: string): string {
  const base = word.replace(/^\\+/, '').split(/[\\/]/).pop() ?? word
  return base.toLowerCase().replace(/\.(exe|com|cmd|bat|ps1)$/, '')
}

const LONG_FLAG_LETTERS: Record<string, string> = { '--recursive': 'r', '--force': 'f' }

function matchesBlockedPattern(words: string[], pattern: string[]): boolean {
  const [head, ...rest] = pattern
  for (let i = 0; i < words.length; i++) {
    if (commandName(words[i]) !== head) continue
    if (rest.length === 0) return true

    const following = words.slice(i + 1).map((word) => word.toLowerCase())
    // `/s/q` 처럼 붙여 쓴 cmd 스위치는 각각으로 나눈다.
    const switches = following.flatMap((word) => (/^\/[^/]+\//.test(word) ? word.split('/').filter(Boolean).map((s) => '/' + s) : [word]))
    const shortFlagLetters = new Set<string>()
    for (const word of following) {
      if (/^-[a-z]+$/.test(word)) for (const letter of word.slice(1)) shortFlagLetters.add(letter)
      else if (LONG_FLAG_LETTERS[word]) shortFlagLetters.add(LONG_FLAG_LETTERS[word])
    }

    const satisfied = rest.every((token) => {
      // "-rf" 같은 짧은 플래그 묶음: 순서·분리 여부와 상관없이 글자가 모두 있으면 일치 (-fr, -r -f, --recursive --force)
      if (/^-[a-z]{1,3}$/.test(token)) return [...token.slice(1)].every((letter) => shortFlagLetters.has(letter))
      // "-recurse" 같은 긴 플래그: PowerShell 의 약어(-rec, -r)도 일치로 본다
      if (token.startsWith('-')) return following.some((word) => word.startsWith('-') && word.length >= 2 && token.startsWith(word))
      if (token.startsWith('/')) return switches.includes(token)
      return following.some((word) => commandName(word) === token)
    })
    if (satisfied) return true
  }
  return false
}

/** 명령에 금지 패턴이 있으면 그 패턴을, 없으면 null 을 돌려준다. (단어 단위 · 대소문자 무시) */
export function findBlockedCommand(command: string, blockedCommands: string[]): string | null {
  const segments = [...parseCommand(command).map((segment) => segment.map((word) => word.text)), ...naiveSegments(command)]
  for (const blocked of blockedCommands) {
    const pattern = blocked.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (pattern.length === 0) continue
    if (segments.some((words) => matchesBlockedPattern(words, pattern))) return blocked
  }
  return null
}

/** 값이 허용 폴더 밖일 수 있는 위치 환경 변수 */
const LOCATION_VARIABLES =
  /(\$env:|\$\{?|%)(home|homepath|homedrive|userprofile|appdata|localappdata|programdata|programfiles|systemroot|systemdrive|windir|temp|tmp|tmpdir|oldpwd|public|onedrive|allusersprofile)\b/i

/** sh 가 다른 폴더로 펴는 물결표: `~이름`(그 사용자의 홈) · `~+` · `~-`(현재 · 직전 폴더). `~/…` 는 expandHome 이 맡는다 */
function isTildeExpansion(word: string): boolean {
  return process.platform !== 'win32' && /^~[^\\/]/.test(word)
}

function shellPathCandidate(word: string): boolean {
  if (/(^|[\\/])\.\.([\\/]|$)/.test(word)) return true
  if (/^~([\\/]|$)/.test(word)) return true
  if (isTildeExpansion(word)) return true
  if (/^[a-zA-Z]:([\\/]|$)/.test(word)) return true
  if (/^\\/.test(word)) return true
  if (process.platform === 'win32') return word === '/' || /^\/[^\\/]*[\\/]/.test(word) // `/s` 같은 스위치는 제외
  return word.startsWith('/')
}

/**
 * sh 에서 작업 폴더를 허용 폴더 밖으로 옮기는 cd 인가. 그렇다면 이유에 적을 표기를 돌려준다.
 * 대상 없는 `cd` 는 홈 폴더로, `cd -` 는 직전 폴더($OLDPWD)로 가고, 대상이 변수면 어디로 갈지 알 수 없다.
 * (PowerShell 의 대상 없는 cd 는 제자리라서 Windows 에서는 보지 않는다)
 */
function escapingCd(segment: ShellWord[]): string | null {
  if (process.platform === 'win32') return null
  const words = segment.map((word) => word.text)
  while (words[0] === 'builtin' || words[0] === 'command') words.shift()
  if (words.length === 0 || commandName(words[0]) !== 'cd') return null
  const target = words.slice(1).find((word) => !/^-[LPe@]+$/.test(word) && word !== '--')
  if (target === undefined) return 'cd'
  return target === '-' || /[$`]/.test(target) ? `cd ${target}` : null
}

/**
 * 셸 명령 안에서 허용 폴더 밖을 가리키는 경로 표기를 찾는다.
 * 셸을 완전히 가둘 수는 없으므로 휴리스틱이며, 최종 관문은 항상 사용자 승인이다.
 */
export function findEscapingPaths(command: string, cwd: string, allowedDirectories: string[], home: string = os.homedir()): string[] {
  const escaping: string[] = []
  const variable = LOCATION_VARIABLES.exec(command)
  if (variable) escaping.push(variable[0])

  const inspect = (text: string): void => {
    // `--output=../x`, `of=/dev/sda` 처럼 값에 붙어 있는 경로도 본다.
    const value = text.includes('=') && !shellPathCandidate(text) ? text.slice(text.indexOf('=') + 1) : text
    if (!shellPathCandidate(value)) return
    // 어느 폴더로 펴질지는 셸만 안다 (path.resolve 로는 작업 폴더 안의 이름처럼 보인다)
    if (isTildeExpansion(value)) {
      escaping.push(text)
      return
    }
    try {
      const resolved = resolveSafePath(value.replace(/[*?]+.*$/, ''), cwd, home, allowedDirectories)
      if (!isPathAllowed(resolved, allowedDirectories)) escaping.push(text)
    } catch {
      escaping.push(text)
    }
  }

  for (const segment of parseCommand(command)) {
    const cd = escapingCd(segment)
    if (cd !== null) escaping.push(cd)
    for (const word of segment) {
      if (word.quoted && /\s/.test(word.text) && !shellPathCandidate(word.text)) {
        word.text.split(/\s+/).filter(Boolean).forEach(inspect)
      } else {
        inspect(word.text)
      }
    }
  }
  return [...new Set(escaping)]
}

// ───────────────────────────── 판정 ─────────────────────────────

function evaluateShell(call: ToolCall, policy: GuardPolicy, home: string): GuardDecision {
  const command = call.args.command
  if (typeof command !== 'string' || command.trim() === '') {
    return { action: 'block', reason: '실행할 명령(command)이 비어 있습니다' }
  }

  // 셸 명령은 무엇이든 만들고 고칠 수 있으므로, 새 파일을 만들 수 있는 폴더 안에서만 실행한다.
  const scope = outputDirectoriesOf(policy)
  let cwd: string
  try {
    cwd = resolveSafePath(call.args.cwd ?? scope[0], scope[0], home, scope)
  } catch (error) {
    return { action: 'block', reason: error instanceof GuardError ? error.message : '작업 폴더를 확인할 수 없습니다' }
  }
  if (!isPathAllowed(cwd, scope)) {
    return { action: 'block', reason: `허용된 폴더 밖에서는 명령을 실행할 수 없습니다: ${String(call.args.cwd)}` }
  }

  const blocked = findBlockedCommand(command, policy.blockedCommands)
  if (blocked !== null) return { action: 'block', reason: `차단된 명령어가 들어 있습니다: ${blocked}` }

  const escaping = findEscapingPaths(command, cwd, scope, home)
  if (escaping.length > 0) {
    return { action: 'block', reason: `허용된 폴더 밖을 가리키는 경로가 들어 있습니다: ${escaping.join(', ')}` }
  }

  return { action: 'ask', args: { ...call.args, command, cwd } }
}

// ───────────────────────────── 폴더 정리 (organize_files) ─────────────────────────────

/** 한 번의 정리에서 옮길 수 있는 파일 수 */
export const ORGANIZE_LIMIT = 500
const ORGANIZE_MAX_RULES = 40
/** 정리 대상에서 빼는 시스템 파일 (Windows 의 desktop.ini · thumbs.db, macOS 의 .DS_Store · .localized) */
const ORGANIZE_SKIPPED = new Set(['desktop.ini', 'thumbs.db', '.ds_store', '.localized'])

/** 규칙을 주지 않았을 때의 기본 분류: "종류별로 정리해줘" 한마디로 빠짐없이 나뉘도록 흔한 확장자를 미리 묶어 둔다 (fileKinds.ts). */
export const DEFAULT_ORGANIZE_RULES: readonly { folder: string; pattern: string }[] = FILE_KINDS.map((kind) => ({ folder: kind.folder, pattern: kind.extensions.join(', ') }))

/**
 * 가드가 확정한 정리 계획. 승인 카드에 보이는 것도, 실제로 실행되는 것도 이 목록 그대로다.
 * (모델이 준 것은 "규칙"뿐이고, 어떤 파일이 어디로 가는지는 가드가 폴더를 읽어 정한다)
 */
export interface OrganizePlan {
  /** 정리할 폴더 */
  path: string
  rules: { folder: string; patterns: string[]; count: number }[]
  moves: { source: string; destination: string }[]
  /** 어느 규칙에도 맞지 않아 그대로 두는 파일 */
  unmatched: number
  unmatchedSamples: string[]
  /** 한도(ORGANIZE_LIMIT)를 넘어 이번에는 옮기지 않는 파일 */
  deferred: number
  /** 사용자가 승인 카드에서 빼서 옮기지 않는 파일 수 */
  excluded?: number
}

/** "*.jpg, *.png" · ["jpg", ".png"] 같은 입력을 파일 이름 패턴 목록으로 다듬는다. 경로가 섞인 패턴은 거부한다. */
function parseOrganizePatterns(raw: unknown): string[] {
  const pieces = Array.isArray(raw) ? raw.map((item) => String(item ?? '')) : typeof raw === 'string' ? raw.split(/[,;|\n]+/) : []
  const tokens = pieces
    .map((piece) => piece.trim())
    // "*.jpg *.png" 처럼 띄어 쓴 확장자 목록도 받아 준다 (이름에 공백이 든 패턴은 그대로 둔다)
    .flatMap((piece) => (/^(\*?\.?[a-z0-9]+\s+)+\*?\.?[a-z0-9]+$/i.test(piece) ? piece.split(/\s+/) : [piece]))
    .filter((piece) => piece !== '')
  if (tokens.length === 0) throw new GuardError('옮길 파일의 패턴(pattern)이 비어 있습니다')
  if (tokens.length > 60) throw new GuardError('패턴이 너무 많습니다')
  return tokens.flatMap((token) => {
    if (/[\\/]/.test(token) || token.includes('..') || token.includes('\0')) {
      throw new GuardError(`패턴에는 폴더 경로를 쓸 수 없습니다: ${token}`)
    }
    // "사진" · "동영상 파일" 처럼 종류를 가리키는 말은 그 종류의 확장자들로 푼다
    const kind = extensionsOfKind(token)
    if (kind !== null) return kind.map((extension) => `*.${extension}`)
    // "jpg" · ".jpg" 는 확장자로 본다
    return [/^\.?[a-z0-9]{1,8}$/i.test(token) ? `*.${token.replace(/^\./, '')}` : token]
  })
}

/**
 * 패턴 → 파일 이름 판별식. 이름은 완성형(NFC)으로 맞춰서 견준다:
 * macOS 에서 만든 파일은 한글 이름이 자모로 풀려(NFD) 있어서, 그대로는 모델이 준 "보고서*" 같은 패턴에 맞지 않는다.
 */
function organizePatternToMatcher(pattern: string): (name: string) => boolean {
  const source = pattern.normalize('NFC').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  const expression = new RegExp(`^${source}$`, 'i')
  return (name) => expression.test(name.normalize('NFC'))
}

/**
 * organize_files: 규칙(패턴 → 폴더)을 검증하고, 폴더를 읽어 "어떤 파일을 어디로 옮길지"를 확정한다.
 *  - 정리할 폴더와 모든 대상 폴더는 옮길 수 있는 곳이어야 한다 (checkPathScope 의 'move').
 *  - 폴더 바로 아래의 일반 파일만 옮긴다 (하위 폴더·심볼릭 링크는 건드리지 않는다).
 */
function evaluateOrganize(call: ToolCall, policy: GuardPolicy, home: string): GuardDecision {
  try {
    const pathInput = call.args.path ?? call.args.directory ?? call.args.source
    const dir = resolveSafePath(pathInput, policy.allowedDirectories[0], home, trustedRoots(policy))
    const refusal = checkPathScope(dir, 'move', policy, String(pathInput))
    if (refusal !== null) throw new GuardError(refusal)

    let rawRules: unknown = call.args.rules
    if (typeof rawRules === 'string' && rawRules.trim() !== '') {
      try {
        rawRules = JSON.parse(rawRules)
      } catch {
        throw new GuardError('정리 규칙(rules)의 형식이 올바르지 않습니다')
      }
    }
    // 규칙을 주지 않으면 기본 분류로 나눈다
    if (rawRules === undefined || rawRules === null || (Array.isArray(rawRules) && rawRules.length === 0)) rawRules = [...DEFAULT_ORGANIZE_RULES]
    if (!Array.isArray(rawRules)) throw new GuardError('정리 규칙(rules)의 형식이 올바르지 않습니다')
    if (rawRules.length > ORGANIZE_MAX_RULES) throw new GuardError('정리 규칙이 너무 많습니다')

    const rules = rawRules.map((item) => {
      const rule = (item !== null && typeof item === 'object' ? item : {}) as Record<string, unknown>
      const folderInput = rule.folder ?? rule.destination ?? rule.to
      // 폴더 이름만 주면 정리할 폴더 바로 아래에 만든다
      const folder = resolveSafePath(folderInput, dir, home, trustedRoots(policy))
      const outside = checkPathScope(folder, 'move', policy, String(folderInput))
      if (outside !== null) throw new GuardError(outside)
      const patterns = parseOrganizePatterns(rule.pattern ?? rule.patterns ?? rule.extensions ?? rule.extension)
      return { folder, patterns, matchers: patterns.map(organizePatternToMatcher), count: 0 }
    })

    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      throw new GuardError(`폴더를 열 수 없습니다: ${dir}`)
    }

    const plan: OrganizePlan = { path: dir, rules: [], moves: [], unmatched: 0, unmatchedSamples: [], deferred: 0 }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || ORGANIZE_SKIPPED.has(entry.name.toLowerCase())) continue
      const rule = rules.find((candidate) => candidate.matchers.some((matches) => matches(entry.name)))
      if (!rule) {
        plan.unmatched++
        if (plan.unmatchedSamples.length < 8) plan.unmatchedSamples.push(entry.name)
        continue
      }
      const source = path.join(dir, entry.name)
      const destination = path.join(rule.folder, entry.name)
      if (isInside(source, destination) && isInside(destination, source)) continue // 이미 그 폴더에 있다
      if (plan.moves.length >= ORGANIZE_LIMIT) {
        plan.deferred++
        continue
      }
      rule.count++
      plan.moves.push({ source, destination })
    }
    plan.rules = rules.map(({ folder, patterns, count }) => ({ folder, patterns, count }))

    // 옮길 것이 없으면 아무 일도 일어나지 않으므로 승인을 묻지 않는다.
    return { action: plan.moves.length > 0 ? 'ask' : 'allow', args: { ...plan } }
  } catch (error) {
    return { action: 'block', reason: error instanceof GuardError ? error.message : '정리 규칙을 확인할 수 없습니다' }
  }
}

// ───────────────────────────── 여러 파일 옮기기 (move_files) ─────────────────────────────

/**
 * 가드가 확정한 옮기기 계획. 승인 카드에 보이는 것도(사용자가 여기서 옮길 파일을 고른다), 실제로 실행되는 것도 이 목록이다.
 * 모델이 준 것은 "어느 폴더의 어떤 이름" 또는 경로들뿐이고, 어떤 파일이 어디로 가는지는 가드가 디스크를 보고 정한다.
 */
export interface MovePlan {
  /** 옮겨 넣을 폴더 */
  destination: string
  moves: { source: string; destination: string }[]
  /** 한 폴더에서 이름으로 골랐을 때 그 폴더 */
  from?: string
  /** 한도(ORGANIZE_LIMIT)를 넘어 이번에는 옮기지 않는 파일 */
  deferred: number
  /** 경로로 받았지만 없어서 뺀 것 */
  missing: string[]
  /** 사용자가 승인 카드에서 빼서 옮기지 않는 파일 수 */
  excluded?: number
}

/** 모델이 경로 목록을 여러 꼴로 줄 수 있다: 배열 · JSON 글 · 줄바꿈으로 나눈 글 */
function pathList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
  if (typeof raw !== 'string' || raw.trim() === '') return []
  const text = raw.trim()
  if (text.startsWith('[')) {
    try {
      return pathList(JSON.parse(text))
    } catch {
      // 아래에서 줄 단위로 읽는다
    }
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/**
 * move_files: 여러 파일을 한 폴더로 옮기는 계획을 확정한다.
 *  - sources(경로들)를 주면 그 파일 · 폴더를, 아니면 path 폴더 바로 아래에서 이름이 pattern 에 맞는 파일을 고른다.
 *  - 옮길 것과 옮겨 넣을 폴더는 모두 옮길 수 있는 곳이어야 한다. 통째로 옮기면 안 되는 폴더(홈 · 바탕화면 등)는 뺀다.
 *  - 승인 카드에서 사용자가 일부를 뺄 수 있다 (reviseMoves).
 */
function evaluateMoveFiles(call: ToolCall, policy: GuardPolicy, home: string): GuardDecision {
  try {
    const base = policy.allowedDirectories[0]
    const roots = trustedRoots(policy)
    const scope = (resolved: string, shown: unknown): void => {
      const refusal = checkPathScope(resolved, 'move', policy, String(shown))
      if (refusal !== null) throw new GuardError(refusal)
    }
    const destinationInput = firstArgument(call.args, ['destination', 'to', 'folder', 'target'])
    if (destinationInput === undefined) throw new GuardError('옮겨 넣을 폴더(destination)가 없습니다')
    const destination = resolveSafePath(destinationInput, base, home, roots)
    scope(destination, destinationInput)
    try {
      if (!fs.statSync(destination).isDirectory()) throw new GuardError(`옮겨 넣을 곳이 폴더가 아니라 파일입니다: ${String(destinationInput)}`)
    } catch (error) {
      if (error instanceof GuardError) throw error
      // 아직 없는 폴더는 옮길 때 만든다
    }

    const plan: MovePlan = { destination, moves: [], deferred: 0, missing: [] }
    const taken = new Set<string>()
    const add = (source: string): void => {
      const target = path.join(destination, path.basename(source))
      if (isInside(source, target) && isInside(target, source)) return // 이미 그 폴더에 있다
      if (isInside(destination, source)) return // 폴더를 자기 안으로는 옮길 수 없다
      if (taken.has(source)) return
      taken.add(source)
      if (plan.moves.length >= ORGANIZE_LIMIT) plan.deferred++
      else plan.moves.push({ source, destination: target })
    }

    const sources = pathList(firstArgument(call.args, ['sources', 'files', 'paths']))
    if (sources.length > 0) {
      if (sources.length > ORGANIZE_LIMIT * 2) throw new GuardError('옮길 파일이 너무 많습니다')
      for (const input of sources) {
        const source = resolveSafePath(input, base, home, roots)
        scope(source, input)
        const pinned = checkMovable(source, policy, home, input)
        if (pinned !== null) throw new GuardError(pinned)
        if (!fs.existsSync(source)) {
          plan.missing.push(input)
          continue
        }
        add(source)
      }
    } else {
      const pathInput = firstArgument(call.args, ['path', 'from', 'directory', 'source'])
      if (pathInput === undefined) throw new GuardError('옮길 파일의 경로들(sources)이나, 파일을 고를 폴더(path)가 필요합니다')
      const dir = resolveSafePath(pathInput, base, home, roots)
      scope(dir, pathInput)
      const rawPattern = firstArgument(call.args, ['pattern', 'patterns', 'name', 'extension', 'extensions'])
      // 패턴이 없거나 "*" · "전부" 면 그 폴더의 파일 전부
      const everything = rawPattern === undefined || (typeof rawPattern === 'string' && /^(\*|\*\.\*|전부|모두|모든\s?파일|all)$/i.test(rawPattern.trim()))
      const matchers = everything ? [] : parseOrganizePatterns(rawPattern).map(organizePatternToMatcher)
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        throw new GuardError(`폴더를 열 수 없습니다: ${String(pathInput)}`)
      }
      plan.from = dir
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || ORGANIZE_SKIPPED.has(entry.name.toLowerCase())) continue
        if (!everything && !matchers.some((matches) => matches(entry.name))) continue
        add(path.join(dir, entry.name))
      }
    }

    // 옮길 것이 없으면 아무 일도 일어나지 않으므로 승인을 묻지 않는다.
    return { action: plan.moves.length > 0 ? 'ask' : 'allow', args: { ...plan } }
  } catch (error) {
    return { action: 'block', reason: error instanceof GuardError ? error.message : '옮길 파일을 확인할 수 없습니다' }
  }
}

/**
 * 승인 카드에서 사용자가 뺀 파일을 계획에서 덜어 낸다 (move_files · organize_files).
 * 카드에서 오는 것은 "뺄 줄 번호"뿐이고, 남는 것은 가드가 처음에 확정한 목록의 일부다 — 새 경로가 끼어들 수 없다.
 */
function reviseMoves(shown: Record<string, unknown>, edits: ApprovalEdits | undefined): GuardDecision {
  const moves = Array.isArray(shown.moves) ? (shown.moves as { source: string; destination: string }[]) : []
  const skipped = new Set(
    (edits?.skip ?? '')
      .split(',')
      .map((piece) => piece.trim())
      .filter((piece) => /^\d{1,6}$/.test(piece))
      .map(Number)
      .filter((index) => index < moves.length)
  )
  if (skipped.size === 0) return { action: 'allow', args: shown }
  const kept = moves.filter((_, index) => !skipped.has(index))
  if (kept.length === 0) return { action: 'block', reason: '옮길 파일을 하나도 고르지 않아서 옮기지 않았습니다' }
  return { action: 'allow', args: { ...shown, moves: kept, excluded: skipped.size } }
}

// ───────────────────────────── 인터넷 도구 (날씨 · 검색 · 메일) ─────────────────────────────

/** 날씨를 물을 수 있는 지역 이름의 최대 길이 */
const PLACE_MAX = 60

/** 모델이 인자 이름을 조금 다르게 적어도 받아 준다: keys 가운데 처음으로 값이 있는 것 */
function firstArgument(args: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (args[key] !== undefined && args[key] !== null && args[key] !== '') return args[key]
  }
  return undefined
}

/** 한 줄짜리 글로 다듬는다: 줄바꿈·제어 문자를 공백으로 바꾸고 공백을 모은다. 문자열이 아니면 빈 글 */
function oneLine(value: unknown): string {
  // 줄바꿈이 남으면 메일 제목에 머리글 줄을 끼워 넣을 수 있다 (헤더 주입)
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim() : ''
}

const approvalFor = (name: string, policy: GuardPolicy): 'ask' | 'allow' => (policy.requireApprovalFor.includes(name) ? 'ask' : 'allow')

/** get_weather: 밖으로 나가는 것은 지역 이름 하나뿐이다 */
function evaluateWeather(call: ToolCall, policy: GuardPolicy): GuardDecision {
  const internet = policy.internet
  if (!internet?.weather) return { action: 'block', reason: '날씨 도구가 설정에서 꺼져 있습니다' }
  const place = oneLine(firstArgument(call.args, ['place', 'city', 'region', 'location', 'area']))
  if (place.length > PLACE_MAX) return { action: 'block', reason: `지역 이름이 너무 깁니다 (${PLACE_MAX}자까지)` }
  return { action: approvalFor(call.name, policy), args: { place: place || internet.defaultPlace, days: parseForecastDays(call.args.days) } }
}

/** web_search: 밖으로 나가는 것은 검색어 하나뿐이다. 길이를 묶어 파일 내용을 통째로 실어 보내지 못하게 한다 */
function evaluateSearch(call: ToolCall, policy: GuardPolicy): GuardDecision {
  if (!policy.internet?.search) return { action: 'block', reason: '검색 도구가 설정에서 꺼져 있습니다' }
  const query = oneLine(firstArgument(call.args, ['query', 'q', 'keyword', 'keywords', 'text']))
  if (query === '') return { action: 'block', reason: '검색어(query)가 비어 있습니다' }
  if (query.length > SEARCH_QUERY_MAX) return { action: 'block', reason: `검색어가 너무 깁니다 (${SEARCH_QUERY_MAX}자까지)` }
  return { action: approvalFor(call.name, policy), args: { query } }
}

/**
 * send_email: 받는 사람·제목·본문을 다듬어, 그 셋과 보내는 주소만 담은 인자를 돌려준다.
 * 메일은 이 PC 의 내용을 밖으로 내보내는 일이므로 설정과 무관하게 언제나 사용자의 승인을 받는다.
 * 모델이 덧붙인 다른 인자(참조·첨부 등)는 여기서 버려지므로, 승인 카드에 보이는 것이 보내지는 것의 전부다.
 */
/**
 * @param chosen 승인 카드에서 사용자가 고른(또는 카드에 보였던) 보내는 주소. 승인 뒤에 다시 판정할 때만 준다.
 *   주지 않으면: 계정이 하나면 그 계정, 둘 이상이면 비워 둔다 — 모델이 고르지 않고 사용자가 카드에서 고른다.
 */
function evaluateEmail(call: ToolCall, policy: GuardPolicy, chosen?: string): GuardDecision {
  const internet = policy.internet
  if (!internet?.email) return { action: 'block', reason: '메일 도구가 설정에서 꺼져 있습니다' }
  const senders = internet.mailSenders().filter((address) => isEmailAddress(address))
  if (senders.length === 0) {
    return { action: 'block', reason: '메일 계정이 아직 연결되어 있지 않습니다. 감자를 우클릭해 "메일 계정 연결"에서 먼저 연결해야 합니다' }
  }
  const from = chosen === undefined ? (senders.length === 1 ? senders[0] : '') : senders.includes(chosen) ? chosen : ''

  const rawTo = firstArgument(call.args, ['to', 'recipient', 'recipients', 'email', 'address'])
  const pieces = Array.isArray(rawTo) ? rawTo.map((item) => (typeof item === 'string' ? item : '')) : typeof rawTo === 'string' ? rawTo.split(/[,;\s]+/) : []
  const to: string[] = []
  for (const piece of pieces) {
    const address = piece.trim()
    if (address === '') continue
    if (!isEmailAddress(address)) return { action: 'block', reason: `메일 주소가 아닙니다: ${oneLine(address).slice(0, 80)}` }
    if (!to.some((other) => other.toLowerCase() === address.toLowerCase())) to.push(address)
  }
  if (to.length === 0) return { action: 'block', reason: '받는 사람의 메일 주소(to)가 없습니다. 주소는 사용자에게 물어봐야 합니다' }
  if (to.length > MAIL_MAX_RECIPIENTS) return { action: 'block', reason: `받는 사람이 너무 많습니다 (한 번에 ${MAIL_MAX_RECIPIENTS}명까지)` }
  if (internet.allowedRecipients.length > 0) {
    const stray = to.find((address) => {
      const lower = address.toLowerCase()
      return !internet.allowedRecipients.some((allowed) => (allowed.startsWith('@') ? lower.endsWith(allowed) : lower === allowed))
    })
    if (stray) return { action: 'block', reason: `보낼 수 있도록 정해 둔 주소가 아닙니다: ${stray}` }
  }

  const subject = oneLine(firstArgument(call.args, ['subject', 'title']))
  if (subject === '') return { action: 'block', reason: '메일 제목(subject)이 비어 있습니다' }
  if (subject.length > MAIL_SUBJECT_MAX) return { action: 'block', reason: `메일 제목이 너무 깁니다 (${MAIL_SUBJECT_MAX}자까지)` }

  const rawBody = firstArgument(call.args, ['body', 'content', 'text', 'message'])
  const body =
    typeof rawBody === 'string'
      ? rawBody
          .replace(/\r\n?/g, '\n')
          .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
          .trimEnd()
      : ''
  if (body.trim() === '') return { action: 'block', reason: '메일 본문(body)이 비어 있습니다' }
  if (body.length > MAIL_BODY_MAX) return { action: 'block', reason: `메일 본문이 너무 깁니다 (${MAIL_BODY_MAX.toLocaleString('ko-KR')}자까지)` }

  return { action: 'ask', args: { from, to, subject, body }, options: { senders } }
}

/**
 * 승인 카드에서 사용자가 고른 계정 · 고친 제목과 본문으로 메일을 다시 판정한다.
 * 받는 사람은 카드에 보였던 그대로다(고칠 수 없다). 실제로 나가는 것은 이 판정을 통과한 인자뿐이다.
 */
function reviseEmail(shown: Record<string, unknown>, edits: ApprovalEdits | undefined, policy: GuardPolicy): GuardDecision {
  const pick = (edited: unknown, original: unknown): unknown => (typeof edited === 'string' ? edited : original)
  const chosen = pick(edits?.from, shown.from)
  if (typeof chosen !== 'string' || chosen === '') return { action: 'block', reason: '어느 메일 계정으로 보낼지 고르지 않았습니다' }
  const decision = evaluateEmail(
    { name: 'send_email', args: { to: shown.to, subject: pick(edits?.subject, shown.subject), body: pick(edits?.body, shown.body) } },
    policy,
    chosen
  )
  // 연결된 계정이 아닌 주소로는 보내지 않는다 (카드가 떠 있는 동안 그 계정의 연결을 끊었을 수 있다)
  if (decision.action !== 'block' && decision.args.from === '') {
    return { action: 'block', reason: '고른 메일 계정이 지금은 연결되어 있지 않습니다. 다시 요청해 주세요' }
  }
  return decision
}

/** 도구 호출 한 건을 정책에 비춰 판정한다. 순수 함수(파일시스템 조회 외 부작용 없음). */
export function evaluateToolCall(call: ToolCall, policy: GuardPolicy, traits?: ToolTraits, home: string = os.homedir()): GuardDecision {
  if (typeof call.name !== 'string' || call.name === '') return { action: 'block', reason: '도구 이름이 없습니다' }
  if (call.args === null || typeof call.args !== 'object' || Array.isArray(call.args)) {
    return { action: 'block', reason: '도구 인자가 올바른 객체가 아닙니다' }
  }
  if (policy.allowedDirectories.length === 0) return { action: 'block', reason: '허용된 폴더가 설정되어 있지 않습니다' }

  if (call.name === 'run_shell') return evaluateShell(call, policy, home)
  if (call.name === 'organize_files') return evaluateOrganize(call, policy, home)
  if (call.name === 'move_files') return evaluateMoveFiles(call, policy, home)
  if (call.name === 'get_weather') return evaluateWeather(call, policy)
  if (call.name === 'web_search') return evaluateSearch(call, policy)
  if (call.name === 'send_email') return evaluateEmail(call, policy)

  const checked = checkPathArguments(call, policy, home, traits)
  if (!checked.ok) return { action: 'block', reason: checked.reason }
  // 통째로 옮기면 안 되는 폴더(드라이브 · 홈 · 바탕화면 · 허용 폴더 따위)는 옮기기의 원본이 될 수 없다
  if (call.name === 'move_file' && typeof checked.args.source === 'string') {
    const pinned = checkMovable(checked.args.source, policy, home, String(call.args.source))
    if (pinned !== null) return { action: 'block', reason: pinned }
  }

  const needsApproval =
    policy.requireApprovalFor.includes(call.name) ||
    ALWAYS_REQUIRE_APPROVAL.includes(call.name) ||
    (traits ? traits.destructive && !traits.readOnly : true)

  return { action: needsApproval ? 'ask' : 'allow', args: checked.args }
}

// ───────────────────────────── HITL · 실행 티켓 ─────────────────────────────

/** 가드를 통과한 호출에만 발급되는 실행 허가증. 검증·승인된 인자 그대로만 실행된다. */
export interface GuardTicket {
  readonly tool: string
  readonly args: Readonly<Record<string, unknown>>
  /** auto = 승인 불필요 도구, user = 사용자가 승인 카드에서 승인 */
  readonly approval: 'auto' | 'user'
}

export type Authorization =
  | { status: 'allowed'; ticket: GuardTicket }
  | { status: 'denied'; args: Record<string, unknown> }
  | { status: 'blocked'; reason: string }

export interface AuthorizeHooks {
  signal?: AbortSignal
  /** 승인이 필요할 때 호출된다. 여기서 Renderer 로 승인 카드를 띄운다. options = 카드에서 사용자가 고를 수 있는 것 */
  onApprovalNeeded: (requestId: string, args: Record<string, unknown>, options?: ApprovalOptions) => void
}

interface ApprovalAnswer {
  approved: boolean
  edits?: ApprovalEdits
}

/** Renderer 에서 온 값에서 글자로 된 항목만 고른다 (그 밖의 것은 버린다) */
function readEdits(input: unknown): ApprovalEdits | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined
  const edits: ApprovalEdits = {}
  for (const field of ['from', 'subject', 'body', 'skip'] as const) {
    const value = (input as Record<string, unknown>)[field]
    if (typeof value === 'string') edits[field] = value
  }
  return edits
}

export class Guard {
  private readonly tickets = new WeakSet<GuardTicket>()
  private readonly pending = new Map<string, (answer: ApprovalAnswer) => void>()

  constructor(
    private readonly policy: GuardPolicy,
    private readonly home: string = os.homedir()
  ) {}

  get allowedDirectories(): readonly string[] {
    return this.policy.allowedDirectories
  }

  get pendingApprovals(): number {
    return this.pending.size
  }

  /** 이 경로를 읽어도 되는가. (폴더를 훑는 도구가 하위 항목마다 확인하는 데 쓴다) */
  canRead(target: string): boolean {
    try {
      const resolved = resolveSafePath(target, this.policy.allowedDirectories[0], this.home, trustedRoots(this.policy))
      return checkPathScope(resolved, 'read', this.policy) === null
    } catch {
      return false
    }
  }

  /**
   * target 폴더 아래를 훑을 때 하위 항목마다 쓰는 읽기 판정을 만든다. target 을 읽을 수 없으면 null.
   * target 은 여기서 canRead 와 똑같이 실경로로 풀어 검사하고, 그 아래의 진짜 폴더 · 파일만 실경로를 다시 풀지 않고 판정한다.
   */
  readWalk(target: string): ReadWalk | null {
    try {
      const root = resolveSafePath(target, this.policy.allowedDirectories[0], this.home, trustedRoots(this.policy))
      return checkPathScope(root, 'read', this.policy) === null ? createReadWalk(root, this.policy) : null
    } catch {
      return null
    }
  }

  evaluate(call: ToolCall, traits?: ToolTraits): GuardDecision {
    return evaluateToolCall(call, this.policy, traits, this.home)
  }

  /**
   * 호출을 검증하고, 승인 대상이면 사용자의 응답을 기다린다.
   * 'allowed' 일 때만 실행 티켓이 나온다.
   */
  async authorize(call: ToolCall, traits: ToolTraits | undefined, hooks: AuthorizeHooks): Promise<Authorization> {
    const decision = this.evaluate(call, traits)
    if (decision.action === 'block') return { status: 'blocked', reason: decision.reason }

    let approval: GuardTicket['approval'] = 'auto'
    let args = decision.args
    if (decision.action === 'ask') {
      const answer = await this.waitForApproval(decision.args, hooks, decision.options)
      if (!answer.approved) return { status: 'denied', args: decision.args }
      approval = 'user'
      if (call.name === 'send_email') {
        // 사용자가 카드에서 고른 계정 · 고친 글을 다시 판정한다. 통과한 인자만 티켓에 담긴다
        const revised = reviseEmail(decision.args, answer.edits, this.policy)
        if (revised.action === 'block') return { status: 'blocked', reason: revised.reason }
        args = revised.args
      }
      if (call.name === 'move_files' || call.name === 'organize_files') {
        // 사용자가 카드에서 뺀 파일을 덜어 낸다. 남는 것은 처음에 확정한 목록의 일부뿐이다
        const revised = reviseMoves(decision.args, answer.edits)
        if (revised.action === 'block') return { status: 'blocked', reason: revised.reason }
        args = revised.args
      }
    }

    const ticket: GuardTicket = Object.freeze({ tool: call.name, args: Object.freeze({ ...args }), approval })
    this.tickets.add(ticket)
    return { status: 'allowed', ticket }
  }

  private waitForApproval(args: Record<string, unknown>, hooks: AuthorizeHooks, options?: ApprovalOptions): Promise<ApprovalAnswer> {
    if (hooks.signal?.aborted) return Promise.resolve({ approved: false })
    const requestId = randomUUID()
    return new Promise<ApprovalAnswer>((resolve) => {
      const onAbort = (): void => {
        this.pending.delete(requestId)
        resolve({ approved: false })
      }
      hooks.signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(requestId, (answer) => {
        hooks.signal?.removeEventListener('abort', onAbort)
        resolve(answer)
      })
      try {
        hooks.onApprovalNeeded(requestId, args, options)
      } catch {
        // 승인 카드를 띄울 수 없으면 승인도 받을 수 없다 → 거절로 처리
        this.respond(requestId, false)
      }
    })
  }

  /**
   * 사용자의 응답을 전달한다. 모르는 요청이거나 이미 처리된 요청이면 false.
   * @param edits 승인 카드에서 고른 것 · 고친 것 (메일). 그대로 쓰지 않고 authorize 가 다시 판정한다.
   */
  respond(requestId: string, approved: boolean, edits?: unknown): boolean {
    const resolve = this.pending.get(requestId)
    if (!resolve) return false
    this.pending.delete(requestId)
    resolve(approved === true ? { approved: true, edits: readEdits(edits) } : { approved: false })
    return true
  }

  /** 대기 중인 승인을 모두 거절로 끝낸다. (실행 중단 · 창 닫힘 · 새 대화) */
  cancelPending(): void {
    for (const requestId of [...this.pending.keys()]) this.respond(requestId, false)
  }

  /** 티켓을 사용 처리한다. 이 가드가 발급했고 아직 쓰지 않은 티켓일 때만 true. */
  redeem(ticket: GuardTicket): boolean {
    return this.tickets.delete(ticket)
  }
}
