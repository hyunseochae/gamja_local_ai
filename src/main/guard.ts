/**
 * 보안 가드 — 모든 도구 실행이 반드시 거치는 단일 관문.
 *
 *  1. 경로 검증: path.resolve + realpath 로 정규화한 뒤, 그 도구가 하려는 일(읽기·정리·새로 만들기)에
 *     허용된 범위 안인지 확인
 *  2. 셸 명령 검증: 금지 명령어 · 허용 폴더 밖을 가리키는 경로 차단
 *  3. HITL: 승인 대상 도구는 사용자가 채팅창에서 [승인]을 누를 때까지 대기
 *  4. 통과한 호출에만 1회용 실행 티켓을 발급 (티켓 없이는 도구가 실행되지 않는다)
 *
 * Electron 에 의존하지 않는 순수 Node 코드라 vitest 로 단위 테스트한다. (tests/guard.test.ts)
 * 이 파일을 고치면 반드시 테스트를 돌려 보안 회귀가 없는지 확인할 것.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export class GuardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GuardError'
  }
}

/**
 * 경로 권한은 세 겹이다. 안쪽일수록 좁다.
 *   읽기        readEverywhere 면 이 PC 의 디스크 전체(readBlocked 제외), 아니면 allowedDirectories 안
 *   정리        allowedDirectories 안 — 옮기기 · 폴더 만들기 · 휴지통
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
  requireApprovalFor: string[]
  blockedCommands: string[]
}

/** 경로 인자가 쓰이는 용도 */
export type PathRole = 'read' | 'manage' | 'create'

export interface ToolCall {
  name: string
  args: Record<string, unknown>
}

/** MCP 도구 어노테이션에서 온 성격. 어노테이션이 없으면 MCP 기본값대로 '파괴적'으로 본다. */
export interface ToolTraits {
  readOnly: boolean
  destructive: boolean
}

export type GuardDecision =
  | { action: 'allow' | 'ask'; args: Record<string, unknown> }
  | { action: 'block'; reason: string }

/** 설정과 무관하게 항상 승인을 거치는 도구 */
export const ALWAYS_REQUIRE_APPROVAL: readonly string[] = ['run_shell', 'delete_file', 'delete_directory']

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
  if (process.platform === 'win32' && absolute.startsWith('\\\\') && !networkRoots.some((root) => isInside(absolute, root))) {
    throw new GuardError(`네트워크·장치 경로는 사용할 수 없습니다: ${input.trim()}`)
  }
  return realpathOfExistingPrefix(absolute)
}

/** 정책에 적힌 폴더들 — 네트워크 공유에 있더라도 믿는 경로 */
function trustedRoots(policy: GuardPolicy): string[] {
  return [...policy.allowedDirectories, ...(policy.outputDirectories ?? [])]
}

/** child 가 parent 자신이거나 그 안에 있는가 (Windows 에서는 대소문자 무시) */
export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child)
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
  '~/Library/Keychains',
  '~/Library/Application Support/Google/Chrome',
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
 */
function isLocalDiskPath(resolved: string): boolean {
  return process.platform !== 'win32' || /^[a-zA-Z]:\\/.test(resolved)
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
    if (!isLocalDiskPath(resolved)) return `이 PC 밖(네트워크·장치)의 경로는 읽을 수 없습니다: ${shown}`
    if ((policy.readBlocked ?? []).some((blocked) => isInside(resolved, blocked))) {
      return `비밀번호나 인증 정보가 보관된 곳이라 읽지 않습니다: ${shown}`
    }
    return null
  }

  if (role === 'manage') {
    if (isPathAllowed(resolved, manage)) return null
    if (!policy.readEverywhere) return outside
    return `읽기만 할 수 있는 위치입니다: ${shown} (파일을 옮기거나 지울 수 있는 폴더: ${manage.join(', ')})`
  }

  if (isPathAllowed(resolved, create)) return null
  if (!policy.readEverywhere && !isPathAllowed(resolved, manage)) return outside
  return `새 파일은 ${create.join(', ')} 안에만 만들 수 있습니다 (요청한 경로: ${shown})`
}

/** 파일시스템 도구별 경로 인자와 그 용도 */
const PATH_ARGUMENTS: Record<string, Readonly<Record<string, PathRole>>> = {
  read_file: { path: 'read' },
  read_text_file: { path: 'read' },
  read_media_file: { path: 'read' },
  read_multiple_files: { paths: 'read' },
  list_directory: { path: 'read' },
  list_directory_with_sizes: { path: 'read' },
  directory_tree: { path: 'read' },
  search_files: { path: 'read' },
  get_file_info: { path: 'read' },
  write_file: { path: 'create' },
  append_file: { path: 'create' },
  edit_file: { path: 'create' },
  // 읽을 수 있는 어느 파일이든, 새 파일을 만들 수 있는 폴더로 복사해 올 수 있다
  copy_file: { source: 'read', destination: 'create' },
  create_directory: { path: 'manage' },
  delete_file: { path: 'manage' },
  delete_directory: { path: 'manage' },
  // 옮기면 원래 자리에서 사라지므로 양쪽 모두 정리할 수 있는 폴더여야 한다
  move_file: { source: 'manage', destination: 'manage' }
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
  /(\$env:|\$\{?|%)(home|homepath|homedrive|userprofile|appdata|localappdata|programdata|programfiles|systemroot|systemdrive|windir|temp|tmp|public|onedrive|allusersprofile)\b/i

function shellPathCandidate(word: string): boolean {
  if (/(^|[\\/])\.\.([\\/]|$)/.test(word)) return true
  if (/^~([\\/]|$)/.test(word)) return true
  if (/^[a-zA-Z]:([\\/]|$)/.test(word)) return true
  if (/^\\/.test(word)) return true
  if (process.platform === 'win32') return word === '/' || /^\/[^\\/]*[\\/]/.test(word) // `/s` 같은 스위치는 제외
  return word.startsWith('/')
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
    try {
      const resolved = resolveSafePath(value.replace(/[*?]+.*$/, ''), cwd, home, allowedDirectories)
      if (!isPathAllowed(resolved, allowedDirectories)) escaping.push(text)
    } catch {
      escaping.push(text)
    }
  }

  for (const segment of parseCommand(command)) {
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
/** 정리 대상에서 빼는 시스템 파일 */
const ORGANIZE_SKIPPED = new Set(['desktop.ini', 'thumbs.db'])

/** 규칙을 주지 않았을 때의 기본 분류: "종류별로 정리해줘" 한마디로 빠짐없이 나뉘도록 흔한 확장자를 미리 묶어 둔다. */
export const DEFAULT_ORGANIZE_RULES: readonly { folder: string; pattern: string }[] = [
  { folder: '사진', pattern: 'jpg, jpeg, png, gif, bmp, webp, heic, heif, svg, tif, tiff, ico, psd, raw' },
  { folder: '동영상', pattern: 'mp4, mkv, avi, mov, wmv, webm, flv, m4v' },
  { folder: '음악', pattern: 'mp3, wav, flac, m4a, aac, ogg, wma' },
  { folder: '문서', pattern: 'pdf, doc, docx, hwp, hwpx, xls, xlsx, ppt, pptx, txt, md, csv, rtf, odt, ods, odp, epub, json, xml' },
  { folder: '압축 파일', pattern: 'zip, 7z, rar, tar, gz, tgz, bz2, xz, alz, egg' },
  { folder: '설치 파일', pattern: 'exe, msi, msix, apk, dmg, pkg, iso, deb, rpm' }
]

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
  return tokens.map((token) => {
    if (/[\\/]/.test(token) || token.includes('..') || token.includes('\0')) {
      throw new GuardError(`패턴에는 폴더 경로를 쓸 수 없습니다: ${token}`)
    }
    // "jpg" · ".jpg" 는 확장자로 본다
    return /^\.?[a-z0-9]{1,8}$/i.test(token) ? `*.${token.replace(/^\./, '')}` : token
  })
}

function organizePatternToRegExp(pattern: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${source}$`, 'i')
}

/**
 * organize_files: 규칙(패턴 → 폴더)을 검증하고, 폴더를 읽어 "어떤 파일을 어디로 옮길지"를 확정한다.
 *  - 정리할 폴더와 모든 대상 폴더는 허용 폴더 안이어야 한다.
 *  - 폴더 바로 아래의 일반 파일만 옮긴다 (하위 폴더·심볼릭 링크는 건드리지 않는다).
 */
function evaluateOrganize(call: ToolCall, policy: GuardPolicy, home: string): GuardDecision {
  try {
    const pathInput = call.args.path ?? call.args.directory ?? call.args.source
    const dir = resolveSafePath(pathInput, policy.allowedDirectories[0], home, trustedRoots(policy))
    if (!isPathAllowed(dir, policy.allowedDirectories)) throw new GuardError(`허용된 폴더 밖의 경로입니다: ${String(pathInput)}`)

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
      if (!isPathAllowed(folder, policy.allowedDirectories)) {
        throw new GuardError(`허용된 폴더 밖으로는 옮길 수 없습니다: ${String(folderInput)}`)
      }
      const patterns = parseOrganizePatterns(rule.pattern ?? rule.patterns ?? rule.extensions ?? rule.extension)
      return { folder, patterns, matchers: patterns.map(organizePatternToRegExp), count: 0 }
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
      const rule = rules.find((candidate) => candidate.matchers.some((matcher) => matcher.test(entry.name)))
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

/** 도구 호출 한 건을 정책에 비춰 판정한다. 순수 함수(파일시스템 조회 외 부작용 없음). */
export function evaluateToolCall(call: ToolCall, policy: GuardPolicy, traits?: ToolTraits, home: string = os.homedir()): GuardDecision {
  if (typeof call.name !== 'string' || call.name === '') return { action: 'block', reason: '도구 이름이 없습니다' }
  if (call.args === null || typeof call.args !== 'object' || Array.isArray(call.args)) {
    return { action: 'block', reason: '도구 인자가 올바른 객체가 아닙니다' }
  }
  if (policy.allowedDirectories.length === 0) return { action: 'block', reason: '허용된 폴더가 설정되어 있지 않습니다' }

  if (call.name === 'run_shell') return evaluateShell(call, policy, home)
  if (call.name === 'organize_files') return evaluateOrganize(call, policy, home)

  const checked = checkPathArguments(call, policy, home, traits)
  if (!checked.ok) return { action: 'block', reason: checked.reason }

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
  /** 승인이 필요할 때 호출된다. 여기서 Renderer 로 승인 카드를 띄운다. */
  onApprovalNeeded: (requestId: string, args: Record<string, unknown>) => void
}

export class Guard {
  private readonly tickets = new WeakSet<GuardTicket>()
  private readonly pending = new Map<string, (approved: boolean) => void>()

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
    if (decision.action === 'ask') {
      const approved = await this.waitForApproval(decision.args, hooks)
      if (!approved) return { status: 'denied', args: decision.args }
      approval = 'user'
    }

    const ticket: GuardTicket = Object.freeze({ tool: call.name, args: Object.freeze({ ...decision.args }), approval })
    this.tickets.add(ticket)
    return { status: 'allowed', ticket }
  }

  private waitForApproval(args: Record<string, unknown>, hooks: AuthorizeHooks): Promise<boolean> {
    if (hooks.signal?.aborted) return Promise.resolve(false)
    const requestId = randomUUID()
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => {
        this.pending.delete(requestId)
        resolve(false)
      }
      hooks.signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(requestId, (approved) => {
        hooks.signal?.removeEventListener('abort', onAbort)
        resolve(approved)
      })
      try {
        hooks.onApprovalNeeded(requestId, args)
      } catch {
        // 승인 카드를 띄울 수 없으면 승인도 받을 수 없다 → 거절로 처리
        this.respond(requestId, false)
      }
    })
  }

  /** 사용자의 응답을 전달한다. 모르는 요청이거나 이미 처리된 요청이면 false. */
  respond(requestId: string, approved: boolean): boolean {
    const resolve = this.pending.get(requestId)
    if (!resolve) return false
    this.pending.delete(requestId)
    resolve(approved === true)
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
