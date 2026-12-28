/**
 * PDF 에서 글을 뽑는다 (Mozilla 의 pdf.js).
 *
 * 글만 꺼낸다: 쪽을 그리지 않고, PDF 안의 스크립트를 실행하지 않고, 글꼴 · 그림을 풀지 않는다.
 * pdf.js 가 읽는 파일은 PDF 의 바이트와, 설치 폴더에 든 글자 대응표(cmaps — 한글 · 한자 PDF 에 필요하다)뿐이다. 네트워크는 쓰지 않는다.
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { DOCUMENT_TEXT_LIMIT, DocumentError, type DocumentText, type ExtractOptions } from './types'

type Pdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs')
let loading: Promise<Pdfjs> | undefined

/**
 * pdf.js 의 설치 폴더 아래 자료 폴더. 끝에 "/" 를 붙인 꼴로 건넨다 — pdf.js 가 여기에 파일 이름을 그대로 이어 붙여 읽고,
 * "/" 로 끝나지 않으면 받지 않는다 (Windows 에서도 "\" 가 아니라 "/" 여야 한다).
 */
function resourceFolder(name: string): string {
  const root = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
  return `${path.join(root, name).replaceAll('\\', '/')}/`
}

/** 쪽 하나의 글 조각을 줄로 엮는다 */
function pageText(items: readonly unknown[]): string {
  let text = ''
  for (const item of items) {
    const piece = item as { str?: unknown; hasEOL?: unknown }
    if (typeof piece.str !== 'string') continue
    text += piece.str
    if (piece.hasEOL === true) text += '\n'
  }
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export async function readPdf(buffer: Buffer, options: ExtractOptions): Promise<DocumentText> {
  const pdfjs = await (loading ??= import('pdfjs-dist/legacy/build/pdf.mjs'))
  const limit = options.maxChars ?? DOCUMENT_TEXT_LIMIT
  const task = pdfjs.getDocument({
    // pdf.js 는 받은 바이트를 제 것으로 가져간다: 복사본을 건넨다
    data: new Uint8Array(buffer),
    cMapUrl: resourceFolder('cmaps'),
    cMapPacked: true,
    standardFontDataUrl: resourceFolder('standard_fonts'),
    wasmUrl: resourceFolder('wasm'),
    iccUrl: resourceFolder('iccs'),
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    useWasm: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    enableXfa: false,
    verbosity: pdfjs.VerbosityLevel.ERRORS
  })
  try {
    let document: Awaited<typeof task.promise>
    try {
      document = await task.promise
    } catch (error) {
      const name = (error as { name?: string } | null)?.name
      if (name === 'PasswordException') throw new DocumentError('암호가 걸린 PDF 라서 내용을 읽을 수 없습니다')
      throw new DocumentError('PDF 파일이 깨져 있거나 PDF 가 아니라서 열 수 없습니다')
    }

    const total = document.numPages
    const pages: { number: number; text: string }[] = []
    let collected = 0
    let read = 0
    let stopped: 'length' | 'time' | null = null
    for (let index = 0; index < total; index++) {
      if (collected >= limit) {
        stopped = 'length'
        break
      }
      // 시간이 다 됐어도 첫 쪽은 읽는다 (아무것도 못 읽고 끝나지 않게)
      if (index > 0 && options.deadline !== undefined && Date.now() > options.deadline) {
        stopped = 'time'
        break
      }
      const number = options.fromEnd ? total - index : index + 1
      try {
        const page = await document.getPage(number)
        const text = pageText((await page.getTextContent()).items)
        page.cleanup()
        if (text !== '') {
          pages.push({ number, text })
          collected += text.length
        }
      } catch {
        // 쪽 하나가 깨져 있어도 나머지는 읽는다
      }
      read++
    }
    if (options.fromEnd) pages.reverse()

    if (pages.length === 0) {
      throw new DocumentError(
        `글자가 들어 있지 않은 PDF 입니다 (${total}쪽${read < total ? ` 가운데 ${read}쪽을 살펴봄` : ''}). 종이를 스캔한 것처럼 그림으로만 된 PDF 는 읽을 수 없습니다`
      )
    }

    let text = total === 1 ? pages[0].text : pages.map((page) => `[${page.number}쪽]\n${page.text}`).join('\n\n')
    const notes: string[] = []
    if (stopped !== null) {
      notes.push(`${stopped === 'time' ? '시간이 오래 걸려 ' : ''}전체 ${total}쪽 가운데 ${options.fromEnd ? '뒤' : '앞'} ${read}쪽만 읽었습니다`)
    }
    const whole = text.length
    if (whole > limit) text = options.fromEnd ? text.slice(-limit) : text.slice(0, limit)
    return { kind: 'PDF 문서', text, chars: stopped === null ? whole : null, facts: [`${total}쪽`], notes }
  } finally {
    await task.destroy().catch(() => undefined)
  }
}
