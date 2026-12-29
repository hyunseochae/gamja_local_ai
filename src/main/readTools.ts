/**
 * 읽기 도구 — 파일 읽기 · 이름으로 찾기 · 정보 보기 · 복사.
 *
 * MCP 파일시스템 서버는 "정리할 수 있는 폴더"(allowedDirectories)만 알고, 그 밖은 열어 주지 않는다.
 * 읽기 범위를 PC 전체로 넓혀도 서버는 그대로 좁게 두고(쓰기에 대한 이중 방어), 그 밖을 읽는 일은 여기서 맡는다.
 *
 * 어느 경로를 읽어도 되는지는 가드가 정한다. 이 함수들은 가드가 검증한 경로만 받으며,
 * 하위 폴더를 훑는 searchFiles 는 내려갈 때마다 가드에게 다시 묻는다 (Guard.readWalk — 없으면 canRead).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DocumentReader } from './documentReader'
import { DOCUMENT_EXTENSIONS, sniffDocument } from './documents/extract'
import { DOCUMENT_LIMIT_BYTES } from './documents/types'
import { extensionsOfKind } from './fileKinds'
import { formatDateTime, formatSize, formatWhen } from './fileFormat'
import type { ReadWalk } from './guard'
import { IMAGE_EXTENSIONS } from './imageTools'
import type { ToolResult } from './mcpManager'

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// ───────────────────────────── 파일 읽기 ─────────────────────────────

/** 한 번에 읽는 최대 크기. 이보다 큰 파일은 앞(또는 뒤)부분만 읽는다. */
export const READ_LIMIT_BYTES = 256 * 1024
/**
 * 문서(PDF · 한글 · 오피스)에서 한 번에 뽑아 오는 글자 수. 모델이 한 번에 받는 양(agent.ts 의 RESULT_LIMIT_FOR_MODEL)보다
 * 넉넉하게 잡되, 긴 PDF 를 끝까지 풀지 않아도 되게 한다 (PDF 는 이만큼 모이면 그 쪽에서 멈춘다).
 */
export const DOCUMENT_READ_CHARS = 32 * 1024

/** 글로 풀 수 있으면 문자열, 이진 파일이면 null. UTF-8 · UTF-16(BOM) · EUC-KR(옛 한글 메모장 파일)을 알아본다. */
export function decodeText(buffer: Buffer): string | null {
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

/**
 * 문서 파일(PDF · 한글 · 워드 · 엑셀 · 파워포인트)에서 글을 뽑아 돌려준다.
 * 확장자만 문서이고 속은 글인 파일(.doc 로 저장한 HTML 따위)이면 null — 부른 쪽이 글 파일로 읽는다.
 */
async function readDocumentFile(
  file: string,
  stat: fs.Stats,
  lines: { head: number | null; tail: number | null },
  reader: DocumentReader,
  signal: AbortSignal
): Promise<ToolResult | null> {
  // 파일의 앞부분으로 정말 문서인지 본다 (확장자는 믿지 않는다)
  const start = Buffer.alloc(Math.min(stat.size, 1024))
  const handle = await fs.promises.open(file, 'r')
  try {
    await handle.read(start, 0, start.length, 0)
  } finally {
    await handle.close().catch(() => undefined)
  }
  if (sniffDocument(start) === null) return null

  const name = path.basename(file)
  if (stat.size > DOCUMENT_LIMIT_BYTES) {
    return { text: `문서가 너무 커서 내용을 읽을 수 없습니다: ${name} (${formatSize(stat.size)}, ${formatSize(DOCUMENT_LIMIT_BYTES)}까지 읽을 수 있습니다)`, isError: true }
  }
  const outcome = await reader(file, { fromEnd: lines.tail !== null, maxChars: DOCUMENT_READ_CHARS }, signal)
  signal.throwIfAborted()
  if (!outcome.ok) return { text: `문서의 내용을 읽지 못했습니다: ${name} (${formatSize(stat.size)}). ${outcome.message}.`, isError: true }

  const document = outcome.document
  let text = document.text
  if (text.trim() === '') {
    return { text: `글이 들어 있지 않은 문서입니다: ${name} (${document.kind}, ${formatSize(stat.size)}). 그림이나 도형만 들어 있는 문서로 보입니다.`, isError: true }
  }
  const notes = [...document.facts]
  if (document.chars !== null) {
    notes.push(`글 ${document.chars.toLocaleString('ko-KR')}자`)
    if (document.chars > text.length) notes.push(`그중 ${lines.tail !== null ? '끝' : '앞'}부분만 읽었습니다`)
  }
  notes.push(...document.notes)
  const all = text.split('\n')
  if (lines.head !== null && all.length > lines.head) {
    text = all.slice(0, lines.head).join('\n')
    notes.push(`앞 ${lines.head}줄`)
  } else if (lines.tail !== null && all.length > lines.tail) {
    text = all.slice(-lines.tail).join('\n')
    notes.push(`뒤 ${lines.tail}줄`)
  }
  const header = `파일: ${file} (${document.kind}, ${formatSize(stat.size)}, 수정 ${formatDateTime(stat.mtime)}${notes.length > 0 ? ` · ${notes.join(' · ')}` : ''})`
  return { text: `${header}\n아래는 문서에서 글만 뽑은 것입니다 (그림은 들어 있지 않습니다).\n\n${text}`, isError: false }
}

/** 파일의 내용을 읽는다 (글로 된 파일, 그리고 문서 읽기가 주어졌으면 PDF · 한글 · 오피스 문서). head·tail 은 앞·뒤 N줄. */
export async function readTextFile(
  file: string,
  /**
   * canSeeImages: 이미지를 보는 도구(describe_image)를 지금 쓸 수 있다 — 이미지 파일을 만나면 그 도구를 쓰라고 알려 준다
   * documents: 문서 파일에서 글을 뽑는 일꾼 (documentReader.ts). 없으면 문서 파일은 읽지 못한다고 답한다
   */
  options: { head?: unknown; tail?: unknown; canSeeImages?: boolean; documents?: DocumentReader } = {},
  signal: AbortSignal = new AbortController().signal
): Promise<ToolResult> {
  const head = lineCount(options.head)
  const tail = head === null ? lineCount(options.tail) : null
  let handle: fs.promises.FileHandle | undefined
  try {
    const stat = await fs.promises.stat(file)
    if (stat.isDirectory()) return { text: `폴더입니다. 안을 보려면 list_directory 를 쓰세요: ${file}`, isError: true }
    if (!stat.isFile()) return { text: `읽을 수 있는 파일이 아닙니다: ${file}`, isError: true }

    if (options.documents && DOCUMENT_EXTENSIONS.has(path.extname(file).toLowerCase())) {
      const document = await readDocumentFile(file, stat, { head, tail }, options.documents, signal)
      if (document !== null) return document
    }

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
      if (options.canSeeImages && IMAGE_EXTENSIONS.has(extension)) {
        return { text: `이미지 파일입니다: ${path.basename(file)} (${formatSize(stat.size)}). 무엇이 담겨 있는지 보려면 describe_image 를 쓰세요.`, isError: true }
      }
      return {
        text: `글로 된 파일이 아니라서 내용을 읽을 수 없습니다: ${path.basename(file)} (${extension}, ${formatSize(stat.size)}). 읽을 수 있는 것은 txt·md·csv·json·코드 같은 텍스트 파일${
          options.documents ? '과 PDF · 한글(hwp · hwpx) · 워드(docx) · 엑셀(xlsx) · 파워포인트(pptx) 문서' : ''
        }입니다.`,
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
    // 사용자가 멈춘 것은 오류 글로 바꾸지 않고 그대로 올린다
    if (signal.aborted) throw error
    return { text: `파일을 읽을 수 없습니다: ${message(error)}`, isError: true }
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

// ───────────────────────────── 이름으로 찾기 ─────────────────────────────

/** 찾기 결과로 보여 주는 개수 */
export const SEARCH_LIMIT = 40
/**
 * 한 폴더에 몰려 있어 짧게 적히는 목록(이름만 늘어놓는다)은 이만큼까지 보여 준다. 글이 SEARCH_TEXT_BUDGET 자를 넘으면 SEARCH_LIMIT 까지 줄인다.
 * "다운로드에서 사진 파일 모두 찾아줘" 처럼 한 폴더의 것을 통째로 보려는 물음에 "43개 중 40개만" 보여 주지 않으려는 것이다.
 */
const SEARCH_WIDE_LIMIT = 100
const SEARCH_TEXT_BUDGET = 3200
/** 한 폴더에서 이만큼 넘게 찾았으면, 그 폴더의 것은 폴더 경로를 한 번만 적고 이름만 늘어놓는다 */
const GROUP_FROM = 4
const SEARCH_COLLECT_LIMIT = 400
const SEARCH_BUDGET_MS = 6000
/**
 * 한 번에 함께 읽는 폴더 수. 훑는 순서(얕은 폴더부터)는 그대로다.
 * 실측(Windows, 홈 폴더 7,868개): 하나씩 읽으면 폴더를 읽는 데만 3.1초, 8개씩이면 0.9초, 32개씩이어도 0.9초.
 */
const SEARCH_WIDTH = 8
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
export function descendFilter(platform: NodeJS.Platform, home: string): (full: string, name: string) => boolean {
  const names = new Set(['node_modules', ...(SEARCH_SKIPPED_NAMES[platform] ?? [])])
  const paths = new Set(platform === 'darwin' ? [...MAC_SKIPPED_PATHS, path.join(home, 'Library')] : [])
  return (full, name) => {
    if (name.startsWith('.') || names.has(name.toLowerCase())) return false
    return !(platform === 'darwin' && (paths.has(full) || MAC_PACKAGE.test(name)))
  }
}

/** 견주기 전에 맞추는 꼴: 완성형(NFC) · 소문자, 띄어쓰기와 낱말을 잇는 기호(_ - . , 괄호 따위)는 뺀다 */
const nameKey = (text: string): string => text.normalize('NFC').toLowerCase().replace(/[\s_\-.,·()[\]{}'"]+/g, '')

/** 이름이 아니라 종류를 가리키는 말. 다른 낱말과 함께 오면 견주지 않는다 ("보고서 파일" → 보고서) */
const KIND_WORDS = new Set(['폴더', '파일', '디렉토리', '디렉터리', 'folder', 'folders', 'file', 'files', 'directory'])

const ROMAN_LEAD = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h']
const ROMAN_VOWEL = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i']
const ROMAN_TAIL = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't']

/**
 * 한글 낱말을 로마자로 적은 꼴 ("감자" → "gamja"). 한글 이름을 로마자로 적어 둔 폴더(gamja_ai)를 한글로 불러도 찾게 한다.
 * 글자마다 그대로 옮긴다(소리가 바뀌는 규칙은 따르지 않는다). 두 글자 이상의 한글 낱말만 옮기고, 너무 짧으면(3자 이하) 아무 이름에나 맞으므로 쓰지 않는다.
 */
export function romanize(word: string): string | null {
  if (!/^[가-힣]{2,}$/.test(word)) return null
  let out = ''
  for (const char of word) {
    const index = char.charCodeAt(0) - 0xac00
    out += ROMAN_LEAD[Math.floor(index / 588)] + ROMAN_VOWEL[Math.floor((index % 588) / 28)] + ROMAN_TAIL[index % 28]
  }
  return out.length >= 4 ? out : null
}

interface NameQuery {
  /** 견줄 낱말들 (nameKey 꼴). 비어 있으면 이름은 무엇이든 된다 */
  terms: { key: string; roman: string | null }[]
  /** 이름이 이 확장자로 끝나야 한다 (".pdf"). 없으면 null */
  extension: string | null
  /** 사용자가 말한 이름이 아니라 모델이 덧붙인 다른 표기(영어 이름)다. 같은 만큼 맞아도 한 단계 아래로 친다 */
  alias?: boolean
  /** 낱말이 파일의 종류를 가리킬 때("사진" · "동영상") 그 종류의 확장자들. 이름에 그 낱말이 없어도 이 확장자면 맞은 것으로 본다 */
  kind?: ReadonlySet<string>
}

/** 쉼표나 | 로 나눈 한 갈래를 낱말과 확장자로 푼다. 견줄 것이 없는 갈래(빈 글 · 기호뿐)는 null */
function parseQuery(raw: string): NameQuery | null {
  // "**/*.pdf" 처럼 경로가 붙어 오면 마지막 부분만 이름 패턴으로 쓴다
  let text = (raw.split(/[\\/]/).pop() ?? '').trim()
  if (text === '') return null
  // "대학교.*" 의 ".*" 는 "확장자는 무엇이든" 이라는 뜻이다
  text = text.replace(/\.\*$/, '')
  // 끝이 확장자인 패턴("*.pdf" · ".pdf" · "보고서*.pdf")만 이름의 끝에 맞춘다
  let extension: string | null = null
  const tail = /(?:^|[*?])\s*(\.[a-z0-9]{1,8})$/i.exec(text)
  if (tail) {
    extension = tail[1].toLowerCase()
    text = text.slice(0, tail.index)
  }
  const wildcard = /[*?]/.test(text) || extension !== null
  let keys = text
    .split(/[\s*?]+/)
    .map(nameKey)
    .filter((key) => key !== '')
  if (keys.some((key) => !KIND_WORDS.has(key))) keys = keys.filter((key) => !KIND_WORDS.has(key))
  if (keys.length === 0 && !wildcard) return null
  // "사진" · "사진 파일" · "동영상*" 처럼 종류를 가리키는 말이면 그 종류의 파일도 함께 찾는다 ("사진 파일 모두 찾아줘")
  const kind = extension === null ? extensionsOfKind(text.replace(/[*?]/g, ' ')) : null
  return { terms: keys.map((key) => ({ key, roman: romanize(key) })), extension, ...(kind ? { kind: new Set(kind.map((item) => `.${item}`)) } : {}) }
}

/** 통째로 맞음 · 낱말이 모두 맞음 · 다른 표기(영어 이름)로 맞았을 때 깎는 점수 · 찾은 것으로 치는 가장 낮은 점수 */
const WHOLE = 3
const ALL_WORDS = 2
const ALIAS_PENALTY = 0.5
const FOUND = ALL_WORDS - ALIAS_PENALTY

/**
 * 이름 패턴 → 이름이 얼마나 맞는지 매기는 함수.
 *   3 = 낱말들이 이름에 그대로 이어서 들어 있다, 2 = 낱말이 (순서 · 자리와 상관없이) 모두 들어 있다,
 *   0 초과 1 미만 = 낱말 가운데 일부만 들어 있다 (맞은 낱말의 글자 수 비율), 0 = 아니다.
 *   also(같은 이름의 영어 표기)로 맞은 것은 0.5 를 깎는다 (2.5 · 1.5). 1.5 이상이면 찾은 것이다.
 *
 * 패턴은 "이름에 들어 있을 낱말"로 본다.
 *  - "회의" · "대학교*" · "*대학교" · "대학교.*" → 이름 어디에든 그 글자가 든 것 (앞뒤에 무엇이 붙어 있든)
 *  - "기사 기출문제" → 두 낱말이 모두 든 것 ("2022년 기사필기 기출문제"). 사이에 다른 말이 끼어 있어도 된다
 *  - "*.pdf" · ".pdf" → 확장자가 pdf 인 것 (이름의 끝에 맞춘다), "보고서*.pdf" → "보고서" 가 들어 있고 .pdf 로 끝나는 것
 *  - "게임허브, gamehub" → 쉼표(또는 |)로 나눈 것 가운데 하나라도 맞는 것
 * 별표를 "여기서 시작한다 · 여기서 끝난다" 로 엄격하게 풀지 않는다.
 * 실측(gemma4:e4b, Mac): "대학교가 포함된 파일 찾아줘" 에 모델이 "대학교*" 로 찾아, 다운로드 폴더에 그런 이름이 14개 있는데
 * 하나도 찾지 못했다 — 모두 "○○대학교 …" 꼴이라 "대학교" 로 시작하지 않았다.
 * 낱말을 이어 붙인 글자가 그대로 있어야 맞는 것으로 보던 때에는, 모델이 사용자의 말을 통째로 넣은 "기사 기출문제" 가
 * "2022년 기사필기 기출문제" 폴더를 찾지 못했다 (실제 폴더 8개를 찾게 해서 1개만 찾았다).
 * 찾기는 읽기만 하는 일이라, 조금 넘치게 찾는 편이 있는 파일을 없다고 하는 것보다 낫다.
 *
 * 견줄 때는 완성형(NFC) · 소문자로 맞추고 띄어쓰기와 _ - . 같은 기호는 보지 않는다: macOS 에서 만든 파일은 한글 이름이
 * 자모로 풀려(NFD) 있고, "coding test" 로 "coding_test" 를, "강원 대학교" 로 "강원대학교.pdf" 를 찾아야 한다.
 * 한글 낱말은 로마자로 적은 꼴로도 견준다 ("감자" → gamja_ai).
 */
export function nameScorer(rawPattern: string, also = ''): (name: string) => number {
  const parse = (text: string): NameQuery[] => text.normalize('NFC').split(/[,|]/).map(parseQuery).filter((query) => query !== null)
  const queries = parse(rawPattern)
  if (queries.length === 0) return () => ALL_WORDS
  // 같은 이름의 다른 표기(영어 이름): 하나만 맞아도 찾는다. 확장자를 따로 적지 않았으면 원래 패턴의 확장자를 따른다
  // ("보고서*.pdf" 를 "report" 로도 찾을 때 report.docx 까지 나오지 않게)
  const extensions = new Set(queries.map((query) => query.extension))
  const shared = extensions.size === 1 ? queries[0].extension : null
  // 패턴에 이미 든 글자뿐인 표기는 버린다: 다른 이름이 아니라 같은 이름을 줄여 적은 것이라, 넣으면 엉뚱한 이름까지 찾는다
  // (실측 gemma4:e4b: 없는 이름 "없는이름xyz" 에 영어 칸을 "xyz" 로 채워 XYZC3076.JPG 를 찾았다고 답했다)
  const said = queries.map((query) => query.terms.map((term) => term.key).join(' ')).join(' ')
  for (const query of parse(also)) {
    if (query.terms.length === 0 || query.terms.every((term) => said.includes(term.key))) continue
    queries.push({ terms: query.terms, extension: query.extension ?? shared, alias: true })
  }
  return (name) => {
    const plain = name.normalize('NFC').toLowerCase().trimEnd()
    const key = nameKey(plain)
    let best = 0
    for (const { terms, extension, alias, kind } of queries) {
      const penalty = alias ? ALIAS_PENALTY : 0
      if (kind?.has(path.extname(plain))) best = Math.max(best, ALL_WORDS - penalty)
      if (extension !== null && !plain.endsWith(extension)) continue
      if (terms.length === 0) return ALL_WORDS
      let missed = 0
      let matched = 0
      let total = 0
      for (const term of terms) {
        total += term.key.length
        if (key.includes(term.key) || (term.roman !== null && key.includes(term.roman))) {
          // 한 글자짜리 낱말("팀")만 맞은 이름은 비슷한 이름으로 치지 않는다 (아무 이름에나 들어 있다)
          if (term.key.length >= 2) matched += term.key.length
        } else {
          missed++
        }
      }
      if (missed === 0) {
        best = Math.max(best, (key.includes(terms.map((term) => term.key).join('')) ? WHOLE : ALL_WORDS) - penalty)
      } else if (matched > 0) {
        best = Math.max(best, (matched / total) * 0.99)
      }
    }
    return best
  }
}

/** 이름이 패턴에 맞는가 (낱말이 모두 들어 있는가) */
export function nameMatcher(rawPattern: string): (name: string) => boolean {
  const score = nameScorer(rawPattern)
  return (name) => score(name) >= FOUND
}

export interface SearchOptions {
  /** 그 경로를 읽어도 되는가 (가드) */
  canRead: (target: string) => boolean
  /**
   * 가드가 만들어 주는, 훑는 동안 쓰는 읽기 판정 (Guard.readWalk). 주어지면 하위 항목은 canRead 대신 이것으로 묻는다 —
   * 같은 답을 내지만 항목마다 실경로를 다시 풀지 않아 훨씬 빠르다. 시작 폴더를 읽을 수 없으면 null 을 돌려준다.
   */
  readWalk?: (root: string) => ReadWalk | null
  now: Date
  limit?: number
  budgetMs?: number
  /** 건너뛸 시스템 폴더를 고르는 기준. 생략하면 지금 실행 중인 운영체제 */
  platform?: NodeJS.Platform
  /** 홈 폴더 (macOS 에서 ~/Library 를 건너뛴다). 생략하면 os.homedir() */
  home?: string
  /** 같은 이름의 다른 표기 (모델이 적어 준 영어 이름). pattern 이나 이것 가운데 하나만 맞아도 찾는다 */
  also?: string
}

/** 찾은 것 하나 (크기 · 날짜까지 알아낸 것) */
interface FoundItem {
  full: string
  isDir: boolean
  size: number
  when: Date
}

/**
 * 찾은 것을 한 줄씩 적는다. 같은 폴더에서 여럿(GROUP_FROM 개 이상)을 찾았으면 폴더 경로는 한 번만 적고 이름만 늘어놓는다.
 *
 * 실측(2026-12-28, gemma4:e4b, num_ctx 8192): "다운로드에서 사진 파일 모두 찾아줘" — 찾은 40개를 경로째 한 줄씩 적으니
 * 결과가 5,536자(약 2,950토큰)였고, 시스템 프롬프트 · 도구 목록(5,211토큰)과 합쳐 컨텍스트가 꽉 차 답을 쓸 자리가 14토큰 남았다.
 * 답이 "총 43개의 사진 파일(JPG" 에서 끊겼다. 묶어 적으면 같은 목록이 3분의 1 길이다.
 */
function describeFound(shown: readonly FoundItem[], now: Date): string[] {
  const line = (item: FoundItem, label: string): string =>
    item.isDir ? `[DIR] ${label}  (${formatWhen(item.when, now)})` : `[FILE] ${label}  (${formatSize(item.size)}, ${formatWhen(item.when, now)})`
  const perFolder = new Map<string, FoundItem[]>()
  for (const item of shown) {
    const folder = path.dirname(item.full)
    perFolder.set(folder, [...(perFolder.get(folder) ?? []), item])
  }
  const lines: string[] = []
  const grouped = new Set<string>()
  for (const item of shown) {
    const folder = path.dirname(item.full)
    const members = perFolder.get(folder) ?? []
    if (members.length < GROUP_FROM) {
      lines.push(line(item, item.full))
    } else if (!grouped.has(folder)) {
      grouped.add(folder)
      lines.push(`아래 ${members.length}개는 모두 ${folder} 폴더 안에 있습니다:`)
      for (const member of members) lines.push(line(member, path.basename(member.full)))
    }
  }
  return lines
}

/** 낱말이 일부만 맞는 이름은 이만큼만 보여 준다 */
const PARTIAL_LIMIT = 15
/** 파일도 함께 찾았을 때 폴더에 내주는 자리의 비율. 폴더가 목록을 다 차지해 파일이 밀려나지 않게 한다 */
const FOLDER_SHARE = 0.4

/**
 * root 와 그 하위 폴더에서 이름이 pattern 에 맞는 파일·폴더를 찾는다. 심볼릭 링크는 따라가지 않는다.
 * 낱말이 모두 든 이름이 하나도 없으면, 일부만 든 이름을 "비슷한 것"으로 보여 준다.
 */
export async function searchFiles(root: string, pattern: string, options: SearchOptions): Promise<ToolResult> {
  const { canRead, now, limit = SEARCH_LIMIT, budgetMs = SEARCH_BUDGET_MS } = options
  const also = (options.also ?? '').trim()
  const score = nameScorer(pattern, also)
  // 결과의 첫 줄에 무엇으로 찾았는지 적는다 (영어 이름으로도 찾았으면 함께)
  const sought = also !== '' && nameKey(also) !== nameKey(pattern) ? `${pattern}" · "${also}` : pattern
  const mayDescend = descendFilter(options.platform ?? process.platform, options.home ?? os.homedir())
  const deadline = Date.now() + budgetMs
  type Hit = { full: string; isDir: boolean; score: number }
  const found: Hit[] = []
  const partial: Hit[] = []
  let visited = 0
  let cut: 'time' | 'count' | null = null

  try {
    if (!(await fs.promises.stat(root)).isDirectory()) return { text: `폴더가 아닙니다: ${root}`, isError: true }
  } catch (error) {
    return { text: `폴더를 열 수 없습니다: ${message(error)}`, isError: true }
  }

  // 하위 항목을 읽어도 되는지: 가드의 훑기용 판정이 있으면 그것으로, 없으면 항목마다 canRead 로 묻는다.
  // 여기서 묻는 항목은 모두 readdir 가 "링크가 아닌 진짜 폴더 · 파일"이라고 알려 준 것이다 (링크는 아래에서 건너뛴다).
  const walk = options.readWalk ? options.readWalk(root) : undefined
  if (walk === null) return { text: `읽을 수 없는 폴더입니다: ${root}`, isError: true }
  const allowed = walk ? (dir: string, name: string): boolean => walk.allows(dir, name) : (dir: string, name: string): boolean => canRead(path.join(dir, name))

  // 얕은 폴더부터, 한 번에 SEARCH_WIDTH 개씩 함께 읽는다
  const queue = [walk ? walk.root : root]
  let head = 0
  while (head < queue.length) {
    if (Date.now() > deadline) {
      cut = 'time'
      break
    }
    if (found.length >= SEARCH_COLLECT_LIMIT) {
      cut = 'count'
      break
    }
    const batch = queue.slice(head, head + SEARCH_WIDTH)
    head += batch.length
    const listings = await Promise.all(
      // 권한이 없는 폴더 등은 건너뛴다
      batch.map((dir) => fs.promises.readdir(dir, { withFileTypes: true }).catch(() => null))
    )
    for (let index = 0; index < batch.length; index++) {
      const entries = listings[index]
      if (entries === null) continue
      const dir = batch[index]
      visited++
      for (const entry of entries) {
        const isDir = entry.isDirectory()
        if (!isDir && !entry.isFile()) continue // 링크·장치 등은 건너뛴다
        const full = path.join(dir, entry.name)
        const points = score(entry.name)
        if (points >= FOUND) {
          if (allowed(dir, entry.name)) found.push({ full, isDir, score: points })
        } else if (points > 0 && partial.length < SEARCH_COLLECT_LIMIT && allowed(dir, entry.name)) {
          partial.push({ full, isDir, score: points })
        }
        if (isDir && mayDescend(full, entry.name) && allowed(dir, entry.name)) queue.push(full)
      }
    }
  }

  const exact = found.length > 0
  const detailed = (
    await Promise.all(
      (exact ? found : partial).map(async (item) => {
        try {
          const stat = await fs.promises.lstat(item.full)
          return { ...item, size: stat.size, when: new Date(Math.max(stat.birthtimeMs, stat.mtimeMs)) }
        } catch {
          return null
        }
      })
    )
  ).filter((item) => item !== null)
  // 더 잘 맞는 것부터, 같으면 최근 것부터
  detailed.sort((a, b) => b.score - a.score || b.when.getTime() - a.when.getTime())

  // 폴더를 먼저 보여 준다. 파일도 있으면 폴더가 자리를 다 차지하지 않게 나눠 준다
  const folders = detailed.filter((item) => item.isDir)
  const files = detailed.filter((item) => !item.isDir)
  const pick = (room: number): FoundItem[] => {
    const folderRoom = Math.max(Math.min(folders.length, Math.ceil(room * FOLDER_SHARE)), room - files.length)
    return [...folders.slice(0, folderRoom), ...files.slice(0, Math.max(room - Math.min(folders.length, folderRoom), 0))]
  }
  // 개수를 따로 정해 주지 않았으면 넉넉히 보여 주되, 글이 길어지면(여러 폴더에 흩어져 경로째 적힌다) 평소 개수까지 줄인다
  let room = exact ? (options.limit === undefined ? SEARCH_WIDE_LIMIT : limit) : Math.min(limit, PARTIAL_LIMIT)
  let shown = pick(room)
  let listed = describeFound(shown, now)
  while (room > limit && listed.join('\n').length > SEARCH_TEXT_BUDGET) {
    room = Math.max(limit, room - 10)
    shown = pick(room)
    listed = describeFound(shown, now)
  }

  const count = [folders.length > 0 ? `폴더 ${folders.length}개` : '', files.length > 0 ? `파일 ${files.length}개` : ''].filter(Boolean).join(' · ')
  const lines: string[] = []
  if (exact) lines.push(`"${sought}" 찾기: ${root} 아래에서 ${detailed.length}개${cut === 'count' ? ' 이상' : ''} 찾음 (${count})`)
  else if (detailed.length > 0) lines.push(`"${sought}" 찾기: ${root} 아래에 낱말이 모두 든 이름은 없습니다. 낱말 일부만 든 비슷한 이름 ${detailed.length}개 (${count}):`)
  else lines.push(`"${sought}" 찾기: ${root} 아래에서 0개 찾음`)
  lines.push(...listed)
  if (detailed.length > shown.length) lines.push(`… 나머지 ${detailed.length - shown.length}개는 생략했습니다.`)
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
