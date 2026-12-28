/**
 * 테스트용 문서를 코드로 만든다 (다른 프로그램이 만든 파일을 저장소에 넣지 않는다).
 *
 * 실제 프로그램이 만든 파일로 확인한 범위는 SPEC §7 "문서 읽기"에 있다.
 */
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import * as CFB from 'cfb'

// ───────────────────────────── ZIP ─────────────────────────────

export interface ZipInput {
  name: string
  data: string | Buffer
  /** 압축하지 않고 넣는다 */
  store?: boolean
  /** 일반 목적 비트 (암호 표시 따위를 흉내 낼 때) */
  flags?: number
}

/** 작은 ZIP 파일을 만든다 (CRC 는 0 으로 둔다 — 읽는 쪽이 확인하지 않는다) */
export function makeZip(entries: ZipInput[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data
    const body = entry.store ? raw : zlib.deflateRawSync(raw)
    const flags = 0x800 | (entry.flags ?? 0)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(entry.store ? 0 : 8, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, body)

    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(20, 4)
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(flags, 8)
    record.writeUInt16LE(entry.store ? 0 : 8, 10)
    record.writeUInt32LE(body.length, 20)
    record.writeUInt32LE(raw.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt32LE(offset, 42)
    central.push(record, name)
    offset += 30 + name.length + body.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

// ───────────────────────────── 오피스 (docx · pptx · xlsx) · hwpx ─────────────────────────────

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

export function makeDocx(body: string): Buffer {
  return makeZip([
    { name: '[Content_Types].xml', data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` },
    {
      name: 'word/document.xml',
      data: `${XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>${body}</w:body></w:document>`
    }
  ])
}

/** 문단 하나 (워드) */
export const wp = (text: string): string => `<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`

/**
 * @param slides 파일 번호 순서의 슬라이드 본문 (slide1.xml, slide2.xml, …)
 * @param order 발표 순서 (파일 번호). 주지 않으면 파일 번호 순서
 */
export function makePptx(slides: string[], order?: number[]): Buffer {
  const sequence = order ?? slides.map((_, index) => index + 1)
  return makeZip([
    {
      name: 'ppt/presentation.xml',
      data: `${XML}<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${sequence
        .map((file, index) => `<p:sldId id="${256 + index}" r:id="rId${file}"/>`)
        .join('')}</p:sldIdLst></p:presentation>`
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slides
        .map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${index + 1}.xml"/>`)
        .join('')}</Relationships>`
    },
    ...slides.map((body, index) => ({
      name: `ppt/slides/slide${index + 1}.xml`,
      data: `${XML}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`
    }))
  ])
}

/** 글상자 하나 (파워포인트). 줄마다 문단 하나 */
export const shape = (...lines: string[]): string =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="제목"/></p:nvSpPr><p:txBody><a:bodyPr/>${lines
    .map((line) => `<a:p><a:pPr><a:tabLst><a:tab pos="914400"/></a:tabLst></a:pPr><a:r><a:rPr lang="ko-KR"/><a:t>${line}</a:t></a:r></a:p>`)
    .join('')}</p:txBody></p:sp>`

export interface SheetInput {
  name: string
  /** sheetData 안에 들어갈 XML (줄들) */
  rows: string
}

export function makeXlsx(sheets: SheetInput[], options: { shared?: string[]; styles?: string; date1904?: boolean } = {}): Buffer {
  return makeZip([
    {
      name: 'xl/workbook.xml',
      data: `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr${
        options.date1904 ? ' date1904="1"' : ''
      }/><sheets>${sheets.map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets></workbook>`
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
        .map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
        .join('')}</Relationships>`
    },
    {
      name: 'xl/sharedStrings.xml',
      data: `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${(options.shared ?? []).map((text) => `<si><t>${text}</t></si>`).join('')}</sst>`
    },
    { name: 'xl/styles.xml', data: `${XML}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${options.styles ?? ''}</styleSheet>` },
    ...sheets.map((sheet, index) => ({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      data: `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet.rows}</sheetData></worksheet>`
    }))
  ])
}

export function makeHwpx(sections: string[]): Buffer {
  return makeZip([
    { name: 'mimetype', data: 'application/hwp+zip', store: true },
    ...sections.map((body, index) => ({
      name: `Contents/section${index}.xml`,
      data: `${XML}<hs:sec xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph">${body}</hs:sec>`
    }))
  ])
}

/** 문단 하나 (hwpx) */
export const hp = (inner: string): string => `<hp:p id="0" paraPrIDRef="0"><hp:run charPrIDRef="0">${inner}</hp:run><hp:linesegarray><hp:lineseg textpos="0"/></hp:linesegarray></hp:p>`

// ───────────────────────────── 한글 (hwp 5.0) ─────────────────────────────

export const HWP_TAG = { paraHeader: 66, paraText: 67, ctrlHeader: 71, listHeader: 72, table: 77 } as const

/** 레코드 하나: [종류 10비트 · 깊이 10비트 · 크기 12비트][내용] */
export function hwpRecord(tag: number, level: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const long = body.length >= 0xfff
  const head = Buffer.alloc(long ? 8 : 4)
  head.writeUInt32LE((tag | (level << 10) | ((long ? 0xfff : body.length) << 20)) >>> 0, 0)
  if (long) head.writeUInt32LE(body.length, 4)
  return Buffer.concat([head, body])
}

/** 글과 제어 문자를 섞어 "문단의 글" 레코드의 내용을 만든다. 숫자는 제어 문자 (여덟 자리짜리는 알아서 채운다) */
export function hwpText(...parts: (string | number)[]): Buffer {
  const units: number[] = []
  for (const part of parts) {
    if (typeof part === 'string') {
      for (let index = 0; index < part.length; index++) units.push(part.charCodeAt(index))
    } else if (part === 0 || part === 10 || part === 13 || (part >= 24 && part <= 31)) {
      units.push(part)
    } else {
      // 여덟 자리: 제어 문자 · 딸린 정보 여섯 자리 · 같은 제어 문자
      units.push(part, 0x6c62, 0x7420, 0, 0, 0, 0, part)
    }
  }
  const buffer = Buffer.alloc(units.length * 2)
  units.forEach((unit, index) => buffer.writeUInt16LE(unit, index * 2))
  return buffer
}

/** 문단 하나: 문단 머리 + 문단의 글 */
export const hwpParagraph = (level: number, ...parts: (string | number)[]): Buffer =>
  Buffer.concat([hwpRecord(HWP_TAG.paraHeader, level, Buffer.alloc(22)), hwpRecord(HWP_TAG.paraText, level + 1, hwpText(...parts, 13))])

/** 표 하나를 품은 문단. cells 는 줄 → 칸 → 문단들 */
export function hwpTable(level: number, cells: string[][][], caption?: string): Buffer {
  const control = Buffer.alloc(46)
  control.writeUInt32LE(0x74626c20, 0)
  const table = Buffer.alloc(18 + cells.length * 2 + 2)
  table.writeUInt16LE(cells.length, 4)
  table.writeUInt16LE(Math.max(...cells.map((row) => row.length)), 6)
  cells.forEach((row, index) => table.writeUInt16LE(row.length, 18 + index * 2))
  const parts = [hwpRecord(HWP_TAG.paraHeader, level, Buffer.alloc(22)), hwpRecord(HWP_TAG.paraText, level + 1, hwpText(11, 13)), hwpRecord(HWP_TAG.ctrlHeader, level + 1, control)]
  if (caption !== undefined) parts.push(hwpRecord(HWP_TAG.listHeader, level + 2, Buffer.alloc(8)), hwpParagraph(level + 2, caption))
  parts.push(hwpRecord(HWP_TAG.table, level + 2, table))
  for (const row of cells) {
    for (const cell of row) {
      parts.push(hwpRecord(HWP_TAG.listHeader, level + 2, Buffer.alloc(34)))
      for (const paragraph of cell) parts.push(hwpParagraph(level + 2, paragraph))
    }
  }
  return Buffer.concat(parts)
}

/** 배포용 문서의 본문 스트림을 만든다 (unlockDistribution 이 푸는 것의 반대) */
function lockDistribution(body: Buffer, seed: number): Buffer {
  const data = crypto.randomBytes(256)
  data.writeUInt32LE(seed, 0)
  const offset = 4 + (seed & 0xf)
  const key = Buffer.from(data.subarray(offset, offset + 16))
  let state = seed
  const rand = (): number => {
    state = (Math.imul(state, 214013) + 2531011) >>> 0
    return (state >>> 16) & 0x7fff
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
  const padded = Buffer.concat([body, Buffer.alloc((16 - (body.length % 16)) % 16)])
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null)
  cipher.setAutoPadding(false)
  return Buffer.concat([hwpRecord(28, 0, data), cipher.update(padded), cipher.final()])
}

export interface HwpInput {
  /** 구역마다의 레코드들 */
  sections: Buffer[]
  /** 파일 속성 비트: 1 압축 · 2 암호 · 4 배포용. 기본은 압축 */
  flags?: number
  /** 미리보기 글 (PrvText) */
  preview?: string
  /** 본문 스트림을 일부러 망가뜨린다 */
  corrupt?: boolean
}

export function makeHwp(input: HwpInput): Buffer {
  const flags = input.flags ?? 1
  const container = CFB.utils.cfb_new()
  const header = Buffer.alloc(256)
  header.write('HWP Document File', 0, 'latin1')
  header.writeUInt32LE(0x05000302, 32)
  header.writeUInt32LE(flags, 36)
  CFB.utils.cfb_add(container, '/FileHeader', header)
  input.sections.forEach((records, index) => {
    let stream = flags & 1 ? zlib.deflateRawSync(records) : records
    if (flags & 4) stream = lockDistribution(stream, 0x12345678 + index)
    if (input.corrupt) stream = Buffer.from(stream.map((byte) => byte ^ 0x5a))
    CFB.utils.cfb_add(container, `/${flags & 4 ? 'ViewText' : 'BodyText'}/Section${index}`, stream)
  })
  if (input.preview !== undefined) CFB.utils.cfb_add(container, '/PrvText', Buffer.from(input.preview, 'utf16le'))
  return Buffer.from(CFB.write(container, { type: 'buffer' }) as Uint8Array)
}

/** 한글 문서가 아닌 복합 파일 (옛 오피스 문서 흉내) */
export function makeCompound(streams: Record<string, Buffer>): Buffer {
  const container = CFB.utils.cfb_new()
  for (const [name, data] of Object.entries(streams)) CFB.utils.cfb_add(container, `/${name}`, data)
  return Buffer.from(CFB.write(container, { type: 'buffer' }) as Uint8Array)
}

// ───────────────────────────── PDF ─────────────────────────────

const stream = (content: string): string => `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`

/**
 * 글만 있는 작은 PDF 를 만든다. 쪽마다 내용 스트림을 하나 준다 (예: "BT /F1 24 Tf 72 700 Td (Hello) Tj ET").
 * 글꼴 F1 은 Helvetica, F2 는 한글 글꼴이다. F2 는 글꼴 파일도 유니코드 대응표도 없이 "UniKS-UCS2-H" 라는 이름만 적혀 있어서,
 * pdf.js 가 설치 폴더의 글자 대응표(cmaps)를 읽어야 한글로 풀 수 있다.
 */
export function makePdf(pages: string[]): Buffer {
  const objects: string[] = []
  const pageIds = pages.map((_, index) => 6 + index * 2)
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'
  objects[4] = '<< /Type /Font /Subtype /Type0 /BaseFont /HYGoThic-Medium /Encoding /UniKS-UCS2-H /DescendantFonts [5 0 R] >>'
  objects[5] =
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /HYGoThic-Medium /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 1 >> /DW 1000 /FontDescriptor << /Type /FontDescriptor /FontName /HYGoThic-Medium /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >> >>'
  pages.forEach((content, index) => {
    const id = pageIds[index]
    objects[id] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${id + 1} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>`
    objects[id + 1] = stream(content)
  })
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1')
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`
  }
  const xref = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

/** 한글을 PDF 의 16진 글자열로 ("감자" → "<AC10C790>") */
export const pdfHex = (text: string): string => `<${[...text].map((char) => char.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()).join('')}>`
