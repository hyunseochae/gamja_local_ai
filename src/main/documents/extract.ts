/**
 * 문서에서 글 뽑기 — PDF · 한글(hwp · hwpx) · 워드 · 엑셀 · 파워포인트 파일의 글을 꺼낸다.
 *
 * 모두 이 PC 안에서 한다: 파일을 읽어 풀어 볼 뿐, 어디로도 보내지 않고 다른 프로그램(한글 · 오피스)을 띄우지도 않는다.
 * 남이 만든 파일을 풀어 읽는 일이라 앱에서는 따로 떨어진 스레드에서 돌린다 (documentReader.ts) — 깨진 파일이
 * 오래 붙잡거나 메모리를 많이 써도 감자가 멈추지 않게.
 *
 * 어떤 파일을 읽어도 되는지는 가드가 정한다. 이 파일은 가드가 검증한 경로만 받는다 (read_text_file).
 */
import fs from 'node:fs'
import { formatSize } from '../fileFormat'
import { hasStream, isHwp, openCompound, readHwp } from './hwp'
import { readDocx, readHwpx, readPptx, readXlsx, zipDocumentKind } from './office'
import { readPdf } from './pdf'
import { TextBuilder } from './textBuilder'
import { DOCUMENT_COLLECT_LIMIT, DOCUMENT_LIMIT_BYTES, DOCUMENT_TEXT_LIMIT, DocumentError, type DocumentText, type ExtractOptions } from './types'
import { Zip, ZipError } from './zip'

/** 글을 뽑아 볼 파일의 확장자. 옛 오피스 형식(doc · xls · ppt)은 읽지는 못하지만 왜 못 읽는지 알려 주려고 넣었다 */
export const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pdf',
  '.hwp',
  '.hwpx',
  '.docx',
  '.docm',
  '.dotx',
  '.xlsx',
  '.xlsm',
  '.xltx',
  '.pptx',
  '.pptm',
  '.ppsx',
  '.potx',
  '.doc',
  '.xls',
  '.ppt'
])

export type DocumentContainer = 'pdf' | 'zip' | 'compound' | 'hwp3'

/** 파일의 앞부분으로 어떤 그릇인지 알아낸다. 문서 파일이 아니면 null */
export function sniffDocument(head: Buffer): DocumentContainer | null {
  if (head.length >= 8 && head.readUInt32BE(0) === 0xd0cf11e0 && head.readUInt32BE(4) === 0xa1b11ae1) return 'compound'
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return 'zip'
  if (head.subarray(0, 1024).includes('%PDF-')) return 'pdf'
  if (head.toString('latin1', 0, 19) === 'HWP Document File V') return 'hwp3'
  return null
}

const ZIP_KIND_NAME = { hwpx: '한글 문서', docx: '워드 문서', pptx: '파워포인트 문서', xlsx: '엑셀 문서' } as const

/**
 * 한글 문서에만 있는 글자 바로잡기: 한글은 제품 이름의 "ᄒᆞᆫ"(아래아 한)을 사용자 정의 영역의 글자(U+F53A)로 적는다.
 * 다른 프로그램에서는 빈칸으로 보여 "글 문서"처럼 읽히므로 "한"으로 바꾼다.
 */
const hancomText = (text: string): string => text.replaceAll('\uf53a', '한')

function finish(kind: string, out: TextBuilder, extra: { facts: string[]; notes: string[]; empty?: boolean }, options: ExtractOptions): DocumentText {
  // 구분하는 줄("[슬라이드 1]")만 있고 글이 없으면 빈 문서로 본다
  const whole = extra.empty ? '' : out.toString()
  const limit = options.maxChars ?? DOCUMENT_TEXT_LIMIT
  const notes = [...extra.notes]
  if (out.full) notes.push('문서가 아주 길어서 앞부분만 읽었습니다')
  let text = whole
  if (whole.length > limit) {
    // 뒤에서부터 자르면 첫 줄이 가운데에서 시작한다: 그 줄은 버린다
    text = options.fromEnd ? whole.slice(-limit).replace(/^[^\n]*\n/, '') : whole.slice(0, limit)
  }
  return { kind, text, chars: out.full ? null : whole.length, facts: extra.facts, notes }
}

/** 파일의 바이트에서 글을 뽑는다. 읽지 못하면 DocumentError (이유를 사용자에게 그대로 알려 줄 수 있다) */
export async function extractFromBuffer(buffer: Buffer, options: ExtractOptions = {}): Promise<DocumentText> {
  const container = sniffDocument(buffer)
  if (container === 'pdf') return readPdf(buffer, options)

  if (container === 'zip') {
    try {
      const zip = Zip.open(buffer)
      const kind = zipDocumentKind(zip)
      if (kind === null) throw new DocumentError('문서 파일이 아닙니다 (압축 파일 안에 문서의 본문이 없습니다)')
      const out = new TextBuilder(DOCUMENT_COLLECT_LIMIT, kind === 'hwpx' ? hancomText : undefined)
      const extra =
        kind === 'hwpx' ? readHwpx(zip, out, options) : kind === 'docx' ? readDocx(zip, out) : kind === 'pptx' ? readPptx(zip, out, options) : readXlsx(zip, out, options)
      return finish(ZIP_KIND_NAME[kind], out, extra, options)
    } catch (error) {
      if (error instanceof ZipError) throw new DocumentError(`문서 파일이 깨져 있어 열 수 없습니다 (${error.message})`)
      throw error
    }
  }
  if (container === 'compound') {
    const compound = openCompound(buffer)
    if (isHwp(compound)) {
      const out = new TextBuilder(DOCUMENT_COLLECT_LIMIT, hancomText)
      return finish('한글 문서', out, readHwp(compound, out, options), options)
    }
    if (hasStream(compound, 'EncryptedPackage')) throw new DocumentError('암호가 걸린 오피스 문서라서 내용을 읽을 수 없습니다')
    const old = hasStream(compound, 'WordDocument')
      ? ['워드', 'doc', 'docx']
      : hasStream(compound, 'Workbook') || hasStream(compound, 'Book')
        ? ['엑셀', 'xls', 'xlsx']
        : hasStream(compound, 'PowerPoint Document')
          ? ['파워포인트', 'ppt', 'pptx']
          : null
    if (old) throw new DocumentError(`옛 ${old[0]} 형식(.${old[1]})은 아직 읽지 못합니다. ${old[0]}에서 .${old[2]} 로 다시 저장하면 읽을 수 있습니다`)
    throw new DocumentError('읽을 수 있는 문서 형식이 아닙니다')
  }
  if (container === 'hwp3') throw new DocumentError('아주 옛 한글 형식(3.0 이하)은 읽지 못합니다. 한글에서 다시 저장하면 읽을 수 있습니다')
  throw new DocumentError('읽을 수 있는 문서 형식이 아닙니다')
}

/** 문서 파일 하나에서 글을 뽑는다 */
export async function extractDocument(file: string, options: ExtractOptions = {}): Promise<DocumentText> {
  const stat = await fs.promises.stat(file)
  if (stat.size > DOCUMENT_LIMIT_BYTES) {
    throw new DocumentError(`문서가 너무 커서 읽을 수 없습니다 (${formatSize(stat.size)}, ${formatSize(DOCUMENT_LIMIT_BYTES)}까지 읽을 수 있습니다)`)
  }
  return extractFromBuffer(await fs.promises.readFile(file), options)
}
