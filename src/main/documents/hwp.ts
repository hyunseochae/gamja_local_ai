/**
 * 한글 문서(.hwp, 5.0 형식)에서 글을 뽑는다.
 *
 * 파일은 "복합 파일"(여러 스트림을 담은 상자 — 옛 오피스 문서와 같은 그릇)이고, 본문은 BodyText/Section0, 1, … 스트림에 있다.
 * 스트림은 (보통) deflate 로 압축돼 있고, 풀면 레코드가 줄지어 있다: [머리 4바이트: 종류 10비트 · 깊이 10비트 · 크기 12비트][내용].
 * 글은 "문단의 글" 레코드에 UTF-16 으로 들어 있고, 표의 칸 · 글상자 · 머리말 · 각주 속의 문단도 같은 레코드로 뒤따라 나온다.
 *
 * 형식은 한글과컴퓨터가 공개한 「한글 문서 파일 형식 5.0」을 따랐다. 읽기만 하고, 문서 안의 스크립트 · OLE 개체는 건드리지 않는다.
 */
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import * as CFB from 'cfb'
import type { TextBuilder } from './textBuilder'
import { DocumentError, type ExtractOptions } from './types'

const TAG_DISTRIBUTE_DOC_DATA = 28
const TAG_PARA_TEXT = 67
const TAG_CTRL_HEADER = 71
const TAG_LIST_HEADER = 72
const TAG_TABLE = 77
/** 컨트롤 ID "tbl " (표) */
const CTRL_TABLE = 0x74626c20

const FLAG_COMPRESSED = 1
const FLAG_PASSWORD = 2
const FLAG_DISTRIBUTION = 4

/** 구역 스트림 하나를 풀었을 때의 최대 크기 */
const SECTION_LIMIT_BYTES = 256 * 1024 * 1024

/** 그릇 안의 스트림을 경로("BodyText/Section0")로 찾는 표. 이름은 대소문자를 가리지 않는다 */
function streams(container: CFB.CFB$Container): Map<string, Buffer> {
  const map = new Map<string, Buffer>()
  container.FullPaths.forEach((full, index) => {
    const entry = container.FileIndex[index]
    // 2 = 스트림 (CFB$EntryType)
    if (entry.type !== 2 || !entry.content) return
    const inner = full.slice(full.indexOf('/') + 1).toLowerCase()
    map.set(inner, Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content as Uint8Array))
  })
  return map
}

/**
 * 배포용 문서: 본문이 AES-128(ECB)로 잠겨 있고, 열쇠는 스트림 맨 앞의 256바이트 레코드에 섞여 들어 있다.
 * (복사 · 인쇄를 막으려는 장치이고 암호를 묻지 않는다. 한글도 이 문서를 그냥 연다)
 */
function unlockDistribution(stream: Buffer): Buffer {
  if (stream.length < 4 + 256) throw new DocumentError('배포용 한글 문서의 머리 정보가 잘렸습니다')
  const header = stream.readUInt32LE(0)
  if ((header & 0x3ff) !== TAG_DISTRIBUTE_DOC_DATA || header >>> 20 !== 256) throw new DocumentError('배포용 한글 문서의 머리 정보를 알아볼 수 없습니다')
  const data = Buffer.from(stream.subarray(4, 4 + 256))
  // 앞 4바이트가 씨앗. MSVC 의 rand() 로 만든 값과 XOR 해서 풀어야 열쇠가 나온다
  const first = data.readUInt32LE(0)
  let seed = first
  const rand = (): number => {
    seed = (Math.imul(seed, 214013) + 2531011) >>> 0
    return (seed >>> 16) & 0x7fff
  }
  let mask = 0
  let run = 0
  for (let index = 0; index < 256; index++) {
    if (run === 0) {
      mask = rand() & 0xff
      run = (rand() & 0xf) + 1
    }
    if (index >= 4) data[index] ^= mask
    run--
  }
  const offset = 4 + (first & 0xf)
  const decipher = crypto.createDecipheriv('aes-128-ecb', data.subarray(offset, offset + 16), null)
  decipher.setAutoPadding(false)
  const body = stream.subarray(4 + 256)
  return Buffer.concat([decipher.update(body.subarray(0, body.length - (body.length % 16))), decipher.final()])
}

/**
 * "문단의 글" 레코드 → 글. UTF-16 글자 사이에 제어 문자(32 미만)가 섞여 있다.
 *  - 글자 하나짜리: 줄 바꿈(10) · 문단 끝(13) · 하이픈(24) · 빈칸(30 · 31)
 *  - 여덟 글자 자리를 차지하는 것: 탭(9)과, 표 · 그림 · 각주 따위가 놓인 자리를 가리키는 표시들
 */
function paragraphText(data: Buffer): string {
  const count = data.length >> 1
  const parts: string[] = []
  let runStart = 0
  const flush = (end: number): void => {
    if (end > runStart) parts.push(data.toString('utf16le', runStart * 2, end * 2))
  }
  for (let index = 0; index < count; index++) {
    const code = data.readUInt16LE(index * 2)
    if (code >= 32) continue
    flush(index)
    if (code === 10) parts.push('\n')
    else if (code === 24) parts.push('-')
    else if (code === 30 || code === 31) parts.push(' ')
    else if (code === 9) parts.push('\t')
    // 글자 하나짜리가 아닌 제어 문자는 뒤따르는 일곱 자리까지가 한 덩어리다
    if (!(code === 0 || code === 10 || code === 13 || (code >= 24 && code <= 31))) index += 7
    runStart = index + 1
  }
  flush(count)
  return parts.join('')
}

interface OpenTable {
  /** 표 컨트롤 레코드의 깊이. 이 깊이 이하의 레코드가 나오면 표가 끝난 것이다 */
  level: number
  /** 줄마다 칸이 몇 개인지 (표 레코드에서 읽는다). 아직 못 읽었으면 null */
  rowSizes: number[] | null
  row: number
  cellsInRow: number
}

/** 구역 하나(풀어 놓은 레코드 줄)를 읽어 글을 모은다 */
function readSection(data: Buffer, out: TextBuilder): void {
  const tables: OpenTable[] = []
  let offset = 0
  while (offset + 4 <= data.length && !out.full) {
    const header = data.readUInt32LE(offset)
    offset += 4
    const tag = header & 0x3ff
    const level = (header >>> 10) & 0x3ff
    let size = header >>> 20
    if (size === 0xfff) {
      if (offset + 4 > data.length) break
      size = data.readUInt32LE(offset)
      offset += 4
    }
    if (offset + size > data.length) break
    const body = data.subarray(offset, offset + size)
    offset += size

    while (tables.length > 0 && level <= tables[tables.length - 1].level) {
      tables.pop()
      out.endTable()
    }
    const table = tables.at(-1)

    if (tag === TAG_PARA_TEXT) {
      out.paragraph(paragraphText(body))
    } else if (tag === TAG_CTRL_HEADER && body.length >= 4 && body.readUInt32LE(0) === CTRL_TABLE) {
      tables.push({ level, rowSizes: null, row: 0, cellsInRow: 0 })
      out.beginTable()
    } else if (table && level === table.level + 1) {
      if (tag === TAG_TABLE && table.rowSizes === null && body.length >= 18) {
        // 속성(4) · 줄 수(2) · 칸 수(2) · 칸 사이(2) · 안쪽 여백(8) · 줄마다의 칸 수(2 × 줄 수)
        const rows = body.readUInt16LE(4)
        const sizes: number[] = []
        for (let index = 0; index < rows && 18 + index * 2 + 2 <= body.length; index++) sizes.push(body.readUInt16LE(18 + index * 2))
        table.rowSizes = sizes
      } else if (tag === TAG_LIST_HEADER && table.rowSizes !== null) {
        // 표 레코드 뒤의 문단 목록 하나가 칸 하나다 (그 앞의 것은 표의 캡션)
        while (table.row < table.rowSizes.length && table.cellsInRow >= table.rowSizes[table.row]) {
          table.row++
          table.cellsInRow = 0
        }
        if (table.cellsInRow === 0) out.beginRow()
        out.beginCell()
        table.cellsInRow++
      }
    }
  }
}

/** 미리보기 글(PrvText) — 본문을 읽지 못할 때만 쓴다. 문서의 앞부분뿐이다 */
function previewText(map: Map<string, Buffer>): string {
  const preview = map.get('prvtext')
  return preview ? preview.toString('utf16le').replace(/\r\n?/g, '\n').replace(/\u0000+$/, '') : ''
}

/** 복합 파일이 한글 문서인지 (FileHeader 스트림의 서명으로 본다) */
export function isHwp(container: CFB.CFB$Container): boolean {
  const header = streams(container).get('fileheader')
  return header !== undefined && header.toString('latin1', 0, 17) === 'HWP Document File'
}

export function openCompound(buffer: Buffer): CFB.CFB$Container {
  try {
    return CFB.read(buffer, { type: 'buffer' })
  } catch {
    throw new DocumentError('문서 파일이 깨져 있어 열 수 없습니다')
  }
}

/** 복합 파일 안에 그 이름의 스트림이 있는가 (옛 오피스 문서를 가려내는 데 쓴다) */
export function hasStream(container: CFB.CFB$Container, name: string): boolean {
  return streams(container).has(name.toLowerCase())
}

export function readHwp(container: CFB.CFB$Container, out: TextBuilder, options: ExtractOptions): { facts: string[]; notes: string[] } {
  const map = streams(container)
  const header = map.get('fileheader')
  if (!header || header.length < 40) throw new DocumentError('한글 문서의 머리 정보를 읽을 수 없습니다')
  const flags = header.readUInt32LE(36)
  if (flags & FLAG_PASSWORD) throw new DocumentError('암호가 걸린 한글 문서라서 내용을 읽을 수 없습니다')

  const distribution = (flags & FLAG_DISTRIBUTION) !== 0
  const folder = distribution ? 'viewtext' : 'bodytext'
  const notes: string[] = []
  let sections = 0
  let failure: unknown = null
  try {
    for (; ; sections++) {
      const stream = map.get(`${folder}/section${sections}`)
      if (!stream || out.full) break
      if (sections > 0 && options.deadline !== undefined && Date.now() > options.deadline) {
        notes.push('시간이 오래 걸려 문서의 앞부분만 읽었습니다')
        break
      }
      const unlocked = distribution ? unlockDistribution(stream) : stream
      readSection(flags & FLAG_COMPRESSED ? zlib.inflateRawSync(unlocked, { maxOutputLength: SECTION_LIMIT_BYTES }) : unlocked, out)
    }
  } catch (error) {
    failure = error
  }

  if (failure !== null || sections === 0) {
    if (out.length > 0) {
      notes.push('문서의 뒷부분은 풀지 못해 읽지 못했습니다')
    } else {
      // 본문을 하나도 읽지 못했다: 문서에 함께 들어 있는 미리보기 글이라도 준다
      const preview = previewText(map)
      if (preview.trim() === '') throw failure instanceof DocumentError ? failure : new DocumentError('한글 문서의 본문을 읽을 수 없습니다')
      for (const line of preview.split('\n')) out.paragraph(line)
      notes.push('본문을 풀지 못해, 문서에 들어 있는 미리보기 글(앞부분)만 읽었습니다')
    }
  }
  return { facts: [], notes }
}
