/**
 * 읽기 도구 — 파일 읽기 · 이름으로 찾기 · 정보 보기 · 복사.
 *
 * MCP 파일시스템 서버는 "정리할 수 있는 폴더"(allowedDirectories)만 알고, 그 밖은 열어 주지 않는다.
 * 읽기 범위를 PC 전체로 넓혀도 서버는 그대로 좁게 두고(쓰기에 대한 이중 방어), 그 밖을 읽는 일은 여기서 맡는다.
 *
 * 어느 경로를 읽어도 되는지는 가드가 정한다. 이 함수들은 가드가 검증한 경로만 받으며,
 * 하위 폴더를 훑는 searchFiles 는 내려갈 때마다 canRead 로 다시 묻는다.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { formatDateTime, formatSize, formatWhen } from './fileFormat'
import type { ToolResult } from './mcpManager'

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// ───────────────────────────── 파일 읽기 ─────────────────────────────

/** 한 번에 읽는 최대 크기. 이보다 큰 파일은 앞(또는 뒤)부분만 읽는다. */
export const READ_LIMIT_BYTES = 256 * 1024

/** 글로 풀 수 있으면 문자열, 이진 파일이면 null. UTF-8 · UTF-16(BOM) · EUC-KR(옛 한글 메모장 파일)을 알아본다. */
function decodeText(buffer: Buffer): string | null {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return buffer.subarray(3).toString('utf8')
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le')
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer.subarray(2))
  if (buffer.subarray(0, 8192).includes(0)) return null
  for (const encoding of ['utf-8', 'euc-kr']) {
    try {
      // stream: 끝에서 글자가 잘린 경우는 오류로 보지 않는다
      return new TextDecoder(encoding, { fatal: true }).decode(buffer, { stream: true })
    } catch {
      // 다음 인코딩으로
    }
  }
  return null
}

function lineCount(value: unknown): number | null {
  const count = typeof value === 'string' ? Number(value) : value
  return typeof count === 'number' && Number.isFinite(count) && count >= 1 ? Math.min(Math.floor(count), 5000) : null
}

/** 텍스트 파일을 읽는다. head·tail 은 앞·뒤 N줄. */
export async function readTextFile(file: string, options: { head?: unknown; tail?: unknown } = {}): Promise<ToolResult> {
  const head = lineCount(options.head)
  const tail = head === null ? lineCount(options.tail) : null
  let handle: fs.promises.FileHandle | undefined
  try {
    const stat = await fs.promises.stat(file)
    if (stat.isDirectory()) return { text: `폴더입니다. 안을 보려면 list_directory 를 쓰세요: ${file}`, isError: true }
    if (!stat.isFile()) return { text: `읽을 수 있는 파일이 아닙니다: ${file}`, isError: true }

    const length = Math.min(stat.size, READ_LIMIT_BYTES)
    // 뒤에서부터 읽어 달라고 하면 파일의 끝부분을 읽는다
    const position = tail !== null ? stat.size - length : 0
    const buffer = Buffer.alloc(length)
    handle = await fs.promises.open(file, 'r')
    await handle.read(buffer, 0, length, position)

    let start = 0
    // 중간부터 읽으면 UTF-8 글자의 가운데에서 시작할 수 있다: 이어지는 바이트는 건너뛴다
    if (position > 0) while (start < 3 && start < length && (buffer[start] & 0xc0) === 0x80) start++
    let text = decodeText(start > 0 ? buffer.subarray(start) : buffer)
    if (text === null) {
      const extension = path.extname(file).toLowerCase() || '확장자 없음'
      return {
        text: `글로 된 파일이 아니라서 내용을 읽을 수 없습니다: ${path.basename(file)} (${extension}, ${formatSize(stat.size)}). 읽을 수 있는 것은 txt·md·csv·json·코드 같은 텍스트 파일입니다.`,
        isError: true
      }
    }
    // 중간부터 읽었다면 잘린 첫 줄은 버린다
    if (position > 0) text = text.slice(text.indexOf('\n') + 1)

    const notes: string[] = []
    if (stat.size > length) notes.push(`파일이 커서 ${tail !== null ? '끝' : '앞'}부분 ${formatSize(length)}만 읽었습니다`)
    const lines = text.split(/\r?\n/)
    if (head !== null && lines.length > head) {
      text = lines.slice(0, head).join('\n')
      notes.push(`앞 ${head}줄`)
    } else if (tail !== null && lines.length > tail) {
      text = lines.slice(-tail).join('\n')
      notes.push(`뒤 ${tail}줄`)
    }
    const header = `파일: ${file} (${formatSize(stat.size)}, 수정 ${formatDateTime(stat.mtime)}${notes.length > 0 ? ` · ${notes.join(' · ')}` : ''})`
    return { text: `${header}\n\n${text === '' ? '(빈 파일)' : text}`, isError: false }
  } catch (error) {
    return { text: `파일을 읽을 수 없습니다: ${message(error)}`, isError: true }
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

// ───────────────────────────── 이름으로 찾기 ─────────────────────────────

/** 찾기 결과로 보여 주는 최대 개수 */
export const SEARCH_LIMIT = 40
const SEARCH_COLLECT_LIMIT = 400
const SEARCH_BUDGET_MS = 6000
/**
 * 내려가지 않는 폴더: 훑는 데 오래 걸리고 사용자의 파일이 있을 곳이 아니다 (직접 지정하면 그 안은 찾는다).
 * 이름으로 거르는 것은 어디에 있든 건너뛴다.
 */
const SEARCH_SKIPPED_NAMES: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  win32: [
    '$recycle.bin',
    'system volume information',
    'windows',
    'program files',
    'program files (x86)',
    'programdata',
    'appdata',
    'recovery',
    '$windows.~bt',
    '$windows.~ws'
  ]
}
/** macOS: 시스템 영역 · 앱 · 다른 볼륨. 흔한 이름이라 자리(절대 경로)로 거른다. 여기에 홈 폴더의 Library(앱 데이터)가 더해진다 */
const MAC_SKIPPED_PATHS = ['/System', '/Library', '/Applications', '/Volumes', '/private', '/usr', '/bin', '/sbin', '/opt', '/cores', '/dev']
/** macOS: Finder 에서 파일 하나로 보이는 꾸러미 폴더 (앱 · 사진 보관함 등). 이름은 찾되 안으로 내려가지 않는다 */
const MAC_PACKAGE = /\.(app|framework|bundle|plugin|kext|photoslibrary|musiclibrary|tvlibrary)$/i

/** 찾을 때 그 폴더 안으로 내려가도 되는지 판별하는 함수를 만든다. (숨김 폴더 · 시스템 폴더 · 앱 데이터는 내려가지 않는다) */
function descendFilter(platform: NodeJS.Platform, home: string): (full: string, name: string) => boolean {
  const names = new Set(['node_modules', ...(SEARCH_SKIPPED_NAMES[platform] ?? [])])
  const paths = new Set(platform === 'darwin' ? [...MAC_SKIPPED_PATHS, path.join(home, 'Library')] : [])
  return (full, name) => {
    if (name.startsWith('.') || names.has(name.toLowerCase())) return false
    return !(platform === 'darwin' && (paths.has(full) || MAC_PACKAGE.test(name)))
  }
}

/**
 * 이름 패턴 → 이름 판별식. 패턴의 글자가 **이름 어디에든** 들어 있으면 맞는 것으로 본다.
 *  - "회의" · "대학교*" · "*대학교" · "*대학교*" · "대학교.*" → 이름에 그 글자가 든 것 (앞뒤에 무엇이 붙어 있든)
 *  - "*.pdf" · ".pdf" → 확장자가 pdf 인 것 (이름의 끝에 맞춘다)
 *  - "보고서*.pdf" → "보고서" 가 들어 있고 .pdf 로 끝나는 것
 * 별표를 "여기서 시작한다 · 여기서 끝난다" 로 엄격하게 풀지 않는다.
 * 실측(gemma4:e4b, Mac): "대학교가 포함된 파일 찾아줘" 에 모델이 "대학교*" 로 찾아, 다운로드 폴더에 그런 이름이 14개 있는데
 * 하나도 찾지 못했다 — 모두 "○○대학교 …" 꼴이라 "대학교" 로 시작하지 않았다. "강원대학교*" 도 앞에 "(붙임)" 이 붙은 이름을 놓쳤다.
 * 찾기는 읽기만 하는 일이라, 조금 넘치게 찾는 편이 있는 파일을 없다고 하는 것보다 낫다.
 *
 * 이름은 완성형(NFC)으로 맞춰서 견준다: macOS 에서 만든 파일은 한글 이름이 자모로 풀려(NFD) 있어서
 * 그대로는 "회의" 같은 패턴에 맞지 않는다. 띄어쓰기도 견주지 않는다 ("강원 대학교" 로 "강원대학교.pdf" 를 찾는다).
 */
export function nameMatcher(rawPattern: string): (name: string) => boolean {
  const squeeze = (text: string): string => text.normalize('NFC').replace(/\s+/g, '')
  // "**/*.pdf" 처럼 경로가 붙어 오면 마지막 부분만 이름 패턴으로 쓴다
  let pattern = squeeze(rawPattern.split(/[\\/]/).pop() ?? '')
  // "대학교.*" 의 ".*" 는 "확장자는 무엇이든" 이라는 뜻이다
  pattern = pattern.replace(/\.\*$/, '')
  if (pattern.replace(/\*/g, '') === '') return () => true
  // 확장자만 적은 것(".pdf")은 "*.pdf" 다
  if (/^\.[a-z0-9]{1,8}$/i.test(pattern)) pattern = `*${pattern}`
  // 끝이 확장자인 패턴("*.pdf" · "보고서*.pdf")만 이름의 끝에 맞춘다
  const tail = pattern.slice(Math.max(pattern.lastIndexOf('*'), pattern.lastIndexOf('?')) + 1)
  const endsWithExtension = /[*?]/.test(pattern) && /^\.[a-z0-9]{1,8}$/i.test(tail)
  const source = pattern
    .replace(/^\*+|\*+$/g, '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*+/g, '.*')
    .replace(/\?/g, '.')
  const expression = new RegExp(endsWithExtension ? `${source}$` : source, 'i')
  return (name) => expression.test(squeeze(name))
}

export interface SearchOptions {
  /** 그 경로를 읽어도 되는가 (가드) */
  canRead: (target: string) => boolean
  now: Date
  limit?: number
  budgetMs?: number
  /** 건너뛸 시스템 폴더를 고르는 기준. 생략하면 지금 실행 중인 운영체제 */
  platform?: NodeJS.Platform
  /** 홈 폴더 (macOS 에서 ~/Library 를 건너뛴다). 생략하면 os.homedir() */
  home?: string
}

/** root 와 그 하위 폴더에서 이름이 pattern 에 맞는 파일·폴더를 찾는다. 심볼릭 링크는 따라가지 않는다. */
export async function searchFiles(root: string, pattern: string, options: SearchOptions): Promise<ToolResult> {
  const { canRead, now, limit = SEARCH_LIMIT, budgetMs = SEARCH_BUDGET_MS } = options
  const matches = nameMatcher(pattern)
  const mayDescend = descendFilter(options.platform ?? process.platform, options.home ?? os.homedir())
  const deadline = Date.now() + budgetMs
  const queue = [root]
  const found: { full: string; isDir: boolean }[] = []
  let visited = 0
  let cut: 'time' | 'count' | null = null

  try {
    if (!(await fs.promises.stat(root)).isDirectory()) return { text: `폴더가 아닙니다: ${root}`, isError: true }
  } catch (error) {
    return { text: `폴더를 열 수 없습니다: ${message(error)}`, isError: true }
  }

  while (queue.length > 0) {
    if (Date.now() > deadline) {
      cut = 'time'
      break
    }
    if (found.length >= SEARCH_COLLECT_LIMIT) {
      cut = 'count'
      break
    }
    const dir = queue.shift() as string
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      continue // 권한이 없는 폴더 등
    }
    visited++
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const isDir = entry.isDirectory()
      if (!isDir && !entry.isFile()) continue // 링크·장치 등은 건너뛴다
      if (matches(entry.name) && canRead(full)) found.push({ full, isDir })
      if (isDir && mayDescend(full, entry.name) && canRead(full)) queue.push(full)
    }
  }

  const detailed = (
    await Promise.all(
      found.map(async (item) => {
        try {
          const stat = await fs.promises.lstat(item.full)
          return { ...item, size: stat.size, when: new Date(Math.max(stat.birthtimeMs, stat.mtimeMs)) }
        } catch {
          return null
        }
      })
    )
  ).filter((item) => item !== null)
  detailed.sort((a, b) => b.when.getTime() - a.when.getTime())

  const lines = [`"${pattern}" 찾기: ${root} 아래에서 ${detailed.length}개${cut === 'count' ? ' 이상' : ''} 찾음`]
  for (const item of detailed.slice(0, limit)) {
    lines.push(item.isDir ? `[DIR] ${item.full}  (${formatWhen(item.when, now)})` : `[FILE] ${item.full}  (${formatSize(item.size)}, ${formatWhen(item.when, now)})`)
  }
  if (detailed.length > limit) lines.push(`… 더 오래된 ${detailed.length - limit}개는 생략했습니다.`)
  if (cut === 'time') lines.push(`시간이 오래 걸려 폴더 ${visited}개까지만 살펴봤습니다. 더 좁은 폴더를 지정해서 다시 찾아보세요.`)
  if (cut === 'count') lines.push('너무 많아서 여기까지만 찾았습니다. 패턴이나 폴더를 좁혀 보세요.')
  if (detailed.length === 0 && cut === null) lines.push('맞는 파일이 없습니다.')
  return { text: lines.join('\n'), isError: false }
}

// ───────────────────────────── 정보 보기 · 복사 ─────────────────────────────

export async function fileInfo(target: string): Promise<ToolResult> {
  try {
    const stat = await fs.promises.stat(target)
    const lines = [
      `경로: ${target}`,
      `종류: ${stat.isDirectory() ? '폴더' : '파일'}`,
      ...(stat.isDirectory() ? [] : [`크기: ${formatSize(stat.size)} (${stat.size.toLocaleString('ko-KR')}바이트)`]),
      `만든 날짜: ${formatDateTime(stat.birthtime)}`,
      `수정한 날짜: ${formatDateTime(stat.mtime)}`
    ]
    return { text: lines.join('\n'), isError: false }
  } catch (error) {
    return { text: `정보를 볼 수 없습니다: ${message(error)}`, isError: true }
  }
}

/** 파일 하나를 복사한다. 같은 이름이 이미 있으면 덮어쓰지 않는다. destination 이 폴더면 그 안에 같은 이름으로 넣는다. */
export async function copyFile(source: string, destination: string): Promise<ToolResult> {
  try {
    const stat = await fs.promises.stat(source)
    if (!stat.isFile()) return { text: `파일만 복사할 수 있습니다 (폴더는 안 됩니다): ${source}`, isError: true }

    let target = destination
    try {
      if ((await fs.promises.stat(destination)).isDirectory()) target = path.join(destination, path.basename(source))
    } catch {
      // 아직 없는 경로 = 새 파일 이름
    }
    await fs.promises.mkdir(path.dirname(target), { recursive: true })
    await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL)
    return { text: `복사했습니다: ${source} → ${target} (${formatSize(stat.size)})`, isError: false }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { text: `같은 이름의 파일이 이미 있어서 복사하지 않았습니다: ${destination}`, isError: true }
    return { text: `복사하지 못했습니다: ${message(error)}`, isError: true }
  }
}
