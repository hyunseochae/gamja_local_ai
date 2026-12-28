/**
 * 워드(docx) · 파워포인트(pptx) · 엑셀(xlsx) · 한글(hwpx) — XML 을 ZIP 으로 묶은 문서에서 글을 뽑는다.
 *
 * 매크로가 든 형식(docm · xlsm · pptm)과 서식 파일(dotx · xltx · potx)도 속은 같아서 함께 읽는다. 매크로는 읽지도 실행하지도 않는다.
 */
import { readMarkup } from './markup'
import type { TextBuilder } from './textBuilder'
import { DocumentError, PART_LIMIT_BYTES, type ExtractOptions } from './types'
import { attribute, decodeEntities, decodeXml, localName, scanXml } from './xml'
import type { Zip } from './zip'

export type ZipDocumentKind = 'hwpx' | 'docx' | 'pptx' | 'xlsx'

/** ZIP 안에 든 파일로 어떤 문서인지 알아낸다 (확장자는 믿지 않는다) */
export function zipDocumentKind(zip: Zip): ZipDocumentKind | null {
  if (zip.has('word/document.xml')) return 'docx'
  if (zip.has('ppt/presentation.xml')) return 'pptx'
  if (zip.has('xl/workbook.xml')) return 'xlsx'
  if (zip.has('Contents/section0.xml') || zip.has('Contents/content.hpf')) return 'hwpx'
  return null
}

function part(zip: Zip, name: string): string | null {
  const data = zip.read(name, PART_LIMIT_BYTES)
  return data ? decodeXml(data) : null
}

const timeUp = (options: ExtractOptions): boolean => options.deadline !== undefined && Date.now() > options.deadline

/** 이름 끝의 번호로 줄 세운다 ("section2.xml" < "section10.xml") */
function numbered(names: string[], pattern: RegExp): string[] {
  return names
    .map((name) => ({ name, found: pattern.exec(name) }))
    .filter((item): item is { name: string; found: RegExpExecArray } => item.found !== null)
    .sort((a, b) => Number(a.found[1]) - Number(b.found[1]))
    .map((item) => item.name)
}

// ───────────────────────────── 한글 (hwpx) ─────────────────────────────

export function readHwpx(zip: Zip, out: TextBuilder, options: ExtractOptions): { facts: string[]; notes: string[] } {
  const sections = numbered(zip.names(), /^Contents\/section(\d+)\.xml$/i)
  if (sections.length === 0) throw new DocumentError('한글 문서(hwpx)의 본문을 찾지 못했습니다')
  const notes: string[] = []
  for (const [index, name] of sections.entries()) {
    if (out.full) break
    if (index > 0 && timeUp(options)) {
      notes.push('시간이 오래 걸려 문서의 앞부분만 읽었습니다')
      break
    }
    const xml = part(zip, name) ?? ''
    // 암호를 건 문서는 본문이 암호문이라 XML 로 시작하지 않는다
    if (!xml.trimStart().startsWith('<')) throw new DocumentError('암호가 걸린 한글 문서라서 내용을 읽을 수 없습니다')
    readMarkup(xml, out)
  }
  return { facts: [], notes }
}

// ───────────────────────────── 워드 (docx) ─────────────────────────────

export function readDocx(zip: Zip, out: TextBuilder): { facts: string[]; notes: string[] } {
  const xml = part(zip, 'word/document.xml')
  if (xml === null) throw new DocumentError('워드 문서의 본문을 찾지 못했습니다')
  readMarkup(xml, out)
  return { facts: [], notes: [] }
}

// ───────────────────────────── 관계 파일 (.rels) ─────────────────────────────

/** 관계 파일의 Target 을 ZIP 안의 이름으로 푼다 */
function resolveTarget(base: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const resolved: string[] = []
  for (const piece of `${base}${target}`.split('/')) {
    if (piece === '..') resolved.pop()
    else if (piece !== '.' && piece !== '') resolved.push(piece)
  }
  return resolved.join('/')
}

/** 관계 ID → ZIP 안의 파일 이름. 문서 밖(웹 주소 등)을 가리키는 관계는 뺀다 */
function relationships(zip: Zip, name: string, base: string): Map<string, string> {
  const map = new Map<string, string>()
  const xml = part(zip, name)
  if (xml === null) return map
  scanXml(xml, {
    open(tag, attributes) {
      if (localName(tag) !== 'Relationship' || attribute(attributes, 'TargetMode') === 'External') return
      const id = attribute(attributes, 'Id')
      const target = attribute(attributes, 'Target')
      if (id && target) map.set(id, resolveTarget(base, target))
    }
  })
  return map
}

/** r:id 속성 (접두사가 r 이 아닌 파일도 있다) */
function relationId(attributes: string): string | null {
  return attribute(attributes, 'r:id') ?? /(?:^|\s)[\w.-]+:id\s*=\s*"([^"]*)"/.exec(attributes)?.[1] ?? null
}

// ───────────────────────────── 파워포인트 (pptx) ─────────────────────────────

export function readPptx(zip: Zip, out: TextBuilder, options: ExtractOptions): { facts: string[]; notes: string[]; empty: boolean } {
  // 슬라이드 순서는 presentation.xml 에 적혀 있다 (파일 이름의 번호는 만든 순서라 다를 수 있다)
  const order: string[] = []
  const presentation = part(zip, 'ppt/presentation.xml')
  if (presentation !== null) {
    const targets = relationships(zip, 'ppt/_rels/presentation.xml.rels', 'ppt/')
    scanXml(presentation, {
      open(tag, attributes) {
        if (localName(tag) !== 'sldId') return
        const target = targets.get(relationId(attributes) ?? '')
        if (target && zip.has(target)) order.push(target)
      }
    })
  }
  const slides = order.length > 0 ? order : numbered(zip.names(), /^ppt\/slides\/slide(\d+)\.xml$/i)
  if (slides.length === 0) throw new DocumentError('파워포인트 문서의 슬라이드를 찾지 못했습니다')

  const notes: string[] = []
  let read = 0
  // 슬라이드 번호 줄 말고 글이 하나라도 있었는가
  let empty = true
  for (const name of slides) {
    if (out.full) break
    if (read > 0 && timeUp(options)) {
      notes.push(`시간이 오래 걸려 슬라이드 ${slides.length}장 가운데 앞 ${read}장만 읽었습니다`)
      break
    }
    out.heading(`[슬라이드 ${read + 1}]`)
    const before = out.length
    readMarkup(part(zip, name) ?? '', out)
    if (out.length > before) empty = false
    read++
  }
  return { facts: [`슬라이드 ${slides.length}장`], notes, empty }
}

// ───────────────────────────── 엑셀 (xlsx) ─────────────────────────────

/** 빈 칸이 이보다 길게 이어지면 이만큼으로 줄여 적는다 (205번째 열에서 시작하는 시트가 탭 205개로 시작하지 않게) */
const GAP_LIMIT = 3
/** 날짜를 나타내는 기본 서식 번호 (ECMA-376 18.8.30 과 한 · 중 · 일 지역 서식) */
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58])

type CellStyle = 'plain' | 'date' | 'percent'

/** 서식 코드가 날짜 · 시각 · 퍼센트 서식인지. 따옴표 안의 글과 [색] 따위는 빼고 본다 */
function styleOfFormat(id: number, code: string | undefined): CellStyle {
  if (code === undefined) {
    if (DATE_FORMAT_IDS.has(id)) return 'date'
    return id === 9 || id === 10 ? 'percent' : 'plain'
  }
  const bare = code.replace(/"[^"]*"/g, '').replace(/\\./g, '').replace(/\[[^\]]*\]/g, '')
  if (/[ymdhs]/i.test(bare) && !/general/i.test(bare)) return 'date'
  return bare.includes('%') ? 'percent' : 'plain'
}

const two = (value: number): string => String(value).padStart(2, '0')

/** 엑셀의 날짜 숫자(1900년 1월 1일 = 1)를 날짜 글로. 날짜로 볼 수 없으면 null */
export function excelDate(serial: number, date1904: boolean): string | null {
  if (!Number.isFinite(serial) || serial < 0 || serial >= 2958466) return null
  let day = Math.floor(serial)
  let seconds = Math.round((serial - day) * 86400)
  if (seconds >= 86400) {
    seconds = 0
    day++
  }
  const time = seconds > 0 ? `${two(Math.floor(seconds / 3600))}:${two(Math.floor((seconds % 3600) / 60))}${seconds % 60 > 0 ? `:${two(seconds % 60)}` : ''}` : ''
  // 날짜 없이 시각만 적은 칸
  if (day === 0) return time === '' ? null : time
  // 1900 체계는 있지도 않은 1900-02-29 를 60번으로 센다: 그 앞의 날은 하루씩 밀려 있다
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  const date = new Date(epoch + (!date1904 && day < 60 ? day + 1 : day) * 86400000)
  const text = `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`
  return time === '' ? text : `${text} ${time}`
}

/** 저장된 숫자를 보기 좋게 (0.30000000000000004 → 0.3) */
function tidyNumber(raw: string): string {
  const value = Number(raw)
  return raw.trim() === '' || !Number.isFinite(value) ? raw : String(Number(value.toPrecision(15)))
}

/** "AB12" → 27 (0부터). 열 글자가 없으면 -1 */
function columnOf(reference: string | null): number {
  if (!reference) return -1
  let column = 0
  let seen = false
  for (let index = 0; index < reference.length; index++) {
    const code = reference.charCodeAt(index) & ~32
    if (code < 65 || code > 90) break
    column = column * 26 + (code - 64)
    seen = true
  }
  return seen ? column - 1 : -1
}

export function readXlsx(zip: Zip, out: TextBuilder, options: ExtractOptions): { facts: string[]; notes: string[] } {
  const workbook = part(zip, 'xl/workbook.xml')
  if (workbook === null) throw new DocumentError('엑셀 문서의 시트 목록을 찾지 못했습니다')

  const targets = relationships(zip, 'xl/_rels/workbook.xml.rels', 'xl/')
  const sheets: { name: string; file: string }[] = []
  let date1904 = false
  scanXml(workbook, {
    open(tag, attributes) {
      const local = localName(tag)
      if (local === 'workbookPr') date1904 = ['1', 'true'].includes(attribute(attributes, 'date1904') ?? '')
      if (local !== 'sheet') return
      const file = targets.get(relationId(attributes) ?? '')
      if (file && zip.has(file)) sheets.push({ name: attribute(attributes, 'name') ?? '', file })
    }
  })
  if (sheets.length === 0) {
    for (const file of numbered(zip.names(), /^xl\/worksheets\/sheet(\d+)\.xml$/i)) sheets.push({ name: '', file })
  }
  if (sheets.length === 0) throw new DocumentError('엑셀 문서의 시트를 찾지 못했습니다')

  // 여러 칸이 함께 쓰는 글 (칸에는 번호만 적혀 있다)
  const shared: string[] = []
  const sharedXml = part(zip, 'xl/sharedStrings.xml')
  if (sharedXml !== null) {
    let pieces: string[] | null = null
    let inText = false
    scanXml(sharedXml, {
      open(tag, _attributes, selfClosing) {
        const local = localName(tag)
        if (local === 'rPh') return 'skip'
        if (local === 'si') {
          if (selfClosing) shared.push('')
          else pieces = []
        } else if (local === 't' && !selfClosing) inText = true
        return undefined
      },
      close(tag) {
        const local = localName(tag)
        if (local === 't') inText = false
        else if (local === 'si') {
          shared.push((pieces ?? []).join(''))
          pieces = null
        }
      },
      text(raw, literal) {
        if (inText && pieces) pieces.push(literal ? raw : decodeEntities(raw))
      }
    })
  }

  // 칸의 서식 번호 → 날짜인지 · 퍼센트인지
  const styles: CellStyle[] = []
  const stylesXml = part(zip, 'xl/styles.xml')
  if (stylesXml !== null) {
    const custom = new Map<number, string>()
    let inCellFormats = false
    scanXml(stylesXml, {
      open(tag, attributes) {
        const local = localName(tag)
        if (local === 'numFmt') custom.set(Number(attribute(attributes, 'numFmtId')), attribute(attributes, 'formatCode') ?? '')
        else if (local === 'cellXfs') inCellFormats = true
        else if (local === 'xf' && inCellFormats) {
          const id = Number(attribute(attributes, 'numFmtId') ?? 0)
          styles.push(styleOfFormat(id, custom.get(id)))
        }
      },
      close(tag) {
        if (localName(tag) === 'cellXfs') inCellFormats = false
      }
    })
  }

  const notes: string[] = []
  let read = 0
  for (const sheet of sheets) {
    if (out.full) break
    if (read > 0 && timeUp(options)) {
      notes.push(`시간이 오래 걸려 시트 ${sheets.length}개 가운데 앞 ${read}개만 읽었습니다`)
      break
    }
    out.heading(sheet.name === '' ? `[시트 ${read + 1}]` : `[시트 ${read + 1}: ${sheet.name}]`)
    const before = out.length
    readSheet(part(zip, sheet.file) ?? '', out, shared, styles, date1904)
    if (out.length === before && !out.full) out.paragraph('(빈 시트)')
    read++
  }
  return { facts: [`시트 ${sheets.length}개`], notes }
}

function readSheet(xml: string, out: TextBuilder, shared: readonly string[], styles: readonly CellStyle[], date1904: boolean): void {
  /** 열 번호 → 글 (글이 있는 칸만) */
  let row = new Map<number, string>()
  let nextColumn = 0
  // 지금 읽는 칸
  let column = -1
  let type = ''
  let style: CellStyle = 'plain'
  let value = ''
  /** 지금 글을 모으는 곳: v(값) · t(칸에 직접 적은 글). 수식(f)의 글은 모으지 않는다 */
  let collecting = false

  const finishCell = (): void => {
    let text = value
    if (type === 's') text = shared[Number(value)] ?? ''
    else if (type === 'b') text = value === '1' ? 'TRUE' : value === '0' ? 'FALSE' : value
    else if (type === '' || type === 'n') {
      if (style === 'date') text = excelDate(Number(value), date1904) ?? tidyNumber(value)
      else if (style === 'percent' && value.trim() !== '' && Number.isFinite(Number(value))) text = `${tidyNumber(String(Number(value) * 100))}%`
      else text = tidyNumber(value)
    }
    text = text.replace(/\s*[\r\n]+\s*/g, ' ').trim()
    if (text !== '' && column >= 0) row.set(column, text)
  }

  scanXml(xml, {
    open(tag, attributes, selfClosing) {
      const local = localName(tag)
      if (local === 'row') {
        row = new Map()
        nextColumn = 0
      } else if (local === 'c') {
        const at = columnOf(attribute(attributes, 'r'))
        column = at === -1 ? nextColumn : at
        nextColumn = column + 1
        type = attribute(attributes, 't') ?? ''
        style = styles[Number(attribute(attributes, 's') ?? -1)] ?? 'plain'
        value = ''
        if (selfClosing) column = -1
      } else if ((local === 'v' || local === 't') && !selfClosing) {
        collecting = column >= 0
      } else if (local === 'rPh') {
        return 'skip'
      }
      return out.full ? 'stop' : undefined
    },
    close(tag) {
      const local = localName(tag)
      if (local === 'v' || local === 't') collecting = false
      else if (local === 'c') {
        if (column >= 0) finishCell()
        column = -1
      } else if (local === 'row') {
        if (row.size > 0) {
          // 비어 있는 칸은 탭으로 건너뛰어 열을 맞춘다 (줄 끝의 빈 칸은 적지 않는다)
          let line = ''
          let at = 0
          for (const [index, cell] of [...row].sort((a, b) => a[0] - b[0])) {
            line += '\t'.repeat(Math.min(index - at, GAP_LIMIT)) + cell
            at = index
          }
          out.paragraph(line)
        }
        row = new Map()
      }
    },
    text(raw, literal) {
      if (collecting) value += literal ? raw : decodeEntities(raw)
    }
  })
}
