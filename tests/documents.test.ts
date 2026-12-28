import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWorkerReader, readDocumentInline, type DocumentJob, type DocumentReply, type WorkerLike } from '../src/main/documentReader'
import { extractFromBuffer, sniffDocument } from '../src/main/documents/extract'
import { excelDate } from '../src/main/documents/office'
import { TextBuilder } from '../src/main/documents/textBuilder'
import { DocumentError } from '../src/main/documents/types'
import { attribute, decodeEntities, scanXml } from '../src/main/documents/xml'
import { Zip, ZipError } from '../src/main/documents/zip'
import { buildSystemPrompt } from '../src/main/prompt'
import { DOCUMENT_READ_CHARS, readTextFile } from '../src/main/readTools'
import { createBuiltinTools } from '../src/main/tools'
import { hp, hwpParagraph, hwpTable, makeCompound, makeDocx, makeHwp, makeHwpx, makePdf, makePptx, makeXlsx, makeZip, pdfHex, shape, wp } from './documentFixtures'

const text = async (buffer: Buffer, options = {}): Promise<string> => (await extractFromBuffer(buffer, options)).text
const reason = async (buffer: Buffer): Promise<string> => {
  try {
    await extractFromBuffer(buffer)
  } catch (error) {
    expect(error).toBeInstanceOf(DocumentError)
    return (error as Error).message
  }
  throw new Error('읽지 못해야 하는데 읽었다')
}

describe('ZIP 읽기', () => {
  it('압축한 것과 그대로 넣은 것을 이름으로 꺼낸다 (이름의 대소문자는 가리지 않는다)', () => {
    const zip = Zip.open(makeZip([{ name: 'a/One.xml', data: '하나' }, { name: 'two.bin', data: Buffer.from([1, 2, 3]), store: true }]))
    expect(zip.names()).toEqual(['a/One.xml', 'two.bin'])
    expect(zip.read('a/one.XML', 1000)?.toString('utf8')).toBe('하나')
    expect(zip.read('two.bin', 1000)).toEqual(Buffer.from([1, 2, 3]))
    expect(zip.read('없는것', 1000)).toBeNull()
    expect(zip.has('TWO.BIN')).toBe(true)
  })

  it('풀린 크기는 목록에 적힌 숫자가 아니라 실제로 푼 양으로 막는다 (zip 폭탄)', () => {
    const bomb = makeZip([{ name: 'big.xml', data: Buffer.alloc(5_000_000, 0x41) }])
    // 5MB 가 몇 KB 로 줄어 있다
    expect(bomb.length).toBeLessThan(20_000)
    // 목록의 "풀린 크기"를 작게 속여도 막힌다
    const lied = Buffer.from(bomb)
    lied.writeUInt32LE(10, lied.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24)
    for (const file of [bomb, lied]) {
      expect(() => Zip.open(file).read('big.xml', 1_000_000)).toThrow(ZipError)
      expect(Zip.open(file).read('big.xml', 6_000_000)?.length).toBe(5_000_000)
    }
  })

  it('깨진 파일 · 암호가 걸린 항목은 오류로 알린다 (범위를 벗어나 읽지 않는다)', () => {
    const good = makeZip([{ name: 'a.xml', data: '<a/>' }])
    expect(() => Zip.open(Buffer.alloc(10))).toThrow(ZipError)
    expect(() => Zip.open(Buffer.from('PK\u0003\u0004 이것은 zip 이 아니다. 끝 표시가 없다.'))).toThrow(ZipError)
    expect(() => Zip.open(good.subarray(0, good.length - 30))).toThrow(ZipError)
    // 항목의 자리를 파일 밖으로 돌려놓는다
    const moved = Buffer.from(good)
    moved.writeUInt32LE(0x7fffffff, moved.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 42)
    expect(() => Zip.open(moved).read('a.xml', 1000)).toThrow(ZipError)
    expect(() => Zip.open(makeZip([{ name: 'a.xml', data: 'x', flags: 1 }])).read('a.xml', 1000)).toThrow('암호')
  })
})

describe('XML 훑기', () => {
  const events = (xml: string): string[] => {
    const out: string[] = []
    scanXml(xml, {
      open: (name, attributes, selfClosing) => {
        out.push(`<${name}${attributes ? ` ${attributes}` : ''}${selfClosing ? '/' : ''}>`)
        return name === 'skip' ? 'skip' : name === 'stop' ? 'stop' : undefined
      },
      close: (name) => out.push(`</${name}>`),
      text: (raw, literal) => out.push(literal ? `[${raw}]` : raw)
    })
    return out
  }

  it('태그 · 글 · 주석 · CDATA 를 차례로 알려 준다', () => {
    expect(events('<?xml version="1.0"?><!-- 주석 <x> --><a k="1 > 0"><b/>글<![CDATA[<날것>]]></a>')).toEqual(['<a k="1 > 0">', '<b/>', '글', '[<날것>]', '</a>'])
  })

  it('건너뛰라고 한 요소는 안쪽을 통째로 넘어가고, 멈추라고 하면 거기서 끝낸다', () => {
    expect(events('<a><skip><x>숨김<skip>겹침</skip></x></skip><y>보임</y><stop>여기</stop><z/></a>')).toEqual(['<a>', '<skip>', '<y>', '보임', '</y>', '<stop>'])
  })

  it('정해진 엔티티와 숫자 참조만 푼다 — 문서가 스스로 정의한 엔티티는 풀지 않는다', () => {
    expect(decodeEntities('A &amp; B &lt;c&gt; &quot;d&quot; &apos;e&apos; &#44048;&#xC790; &#0; &#xD800;')).toBe('A & B <c> "d" \'e\' 감자  ')
    // 끝없이 불어나는 엔티티 · 파일을 끌어오는 엔티티를 정의해 두어도 그대로 글자로 남는다
    const bomb = '<!DOCTYPE x [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;"><!ENTITY f SYSTEM "file:///c:/windows/win.ini">]><t>&b;&f;</t>'
    expect(events(bomb)).toEqual(['<t>', '&b;&f;', '</t>'])
    expect(decodeEntities('&b;&f;')).toBe('&b;&f;')
  })

  it('속성 값을 이름으로 꺼낸다', () => {
    const attributes = 'r="AB12" r:id="rId3" name=\'매출 &amp; 비용\' xr="x"'
    expect(attribute(attributes, 'r')).toBe('AB12')
    expect(attribute(attributes, 'r:id')).toBe('rId3')
    expect(attribute(attributes, 'name')).toBe('매출 & 비용')
    expect(attribute(attributes, 'id')).toBeNull()
  })
})

describe('뽑은 글 엮기', () => {
  it('표는 줄마다 칸을 " | " 로 잇고, 칸이 하나뿐인 표는 문단을 그대로 적는다', () => {
    const out = new TextBuilder(10_000)
    out.paragraph('앞 문단')
    out.beginTable()
    out.paragraph('표의 캡션')
    out.beginRow()
    out.beginCell()
    out.paragraph('이름')
    out.beginCell()
    out.paragraph('점수')
    out.paragraph('(100점 만점)')
    out.beginCell()
    out.beginRow()
    out.beginCell()
    out.paragraph('감자')
    out.beginCell()
    // 표 안의 표
    out.beginTable()
    out.beginRow()
    out.beginCell()
    out.paragraph('국어')
    out.beginCell()
    out.paragraph('90')
    out.endTable()
    out.endTable()
    out.beginTable()
    out.beginRow()
    out.beginCell()
    out.paragraph('상자 안의 첫 문단')
    out.paragraph('상자 안의 둘째 문단')
    out.endTable()
    expect(out.toString()).toBe(['앞 문단', '표의 캡션', '이름 | 점수 (100점 만점)', '감자 | 국어 | 90', '상자 안의 첫 문단', '상자 안의 둘째 문단'].join('\n'))
  })

  it('상한을 넘기면 거기까지만 모으고 그렇게 표시한다', () => {
    const out = new TextBuilder(25)
    for (let index = 0; index < 10; index++) out.paragraph(`열 글자짜리 줄 ${index}`)
    expect(out.full).toBe(true)
    expect(out.toString().length).toBeLessThanOrEqual(26)
    expect(out.toString().startsWith('열 글자짜리 줄 0\n열 글자짜리 줄 1')).toBe(true)
  })
})

describe('워드 (docx)', () => {
  it('문단 · 탭 · 줄바꿈 · 표를 글로 옮긴다', async () => {
    const body =
      wp('감자 농사 계획서') +
      '<w:p><w:r><w:t>이름</w:t><w:tab/><w:t>김수미</w:t><w:br/><w:t>A &amp; B</w:t></w:r></w:p>' +
      '<w:tbl><w:tblPr/><w:tr><w:tc><w:tcPr/><w:p><w:r><w:t>품종</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>심는 양</w:t></w:r></w:p></w:tc></w:tr>' +
      '<w:tr><w:tc><w:p><w:r><w:t>수미</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>400kg</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
      '<w:p/>' +
      wp('끝')
    const document = await extractFromBuffer(makeDocx(body))
    expect(document.kind).toBe('워드 문서')
    expect(document.text).toBe(['감자 농사 계획서', '이름\t김수미\nA & B', '품종 | 심는 양', '수미 | 400kg', '끝'].join('\n'))
    expect(document.chars).toBe(document.text.length)
  })

  it('글상자의 사본 · 지운 글 · 필드 코드 · 옮기기 전 글은 넣지 않는다 (글이 두 번 나오지 않게)', async () => {
    const box = '<w:txbxContent><w:p><w:r><w:t>글상자의 글</w:t></w:r></w:p></w:txbxContent>'
    const body =
      `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps">${box}</mc:Choice><mc:Fallback>${box}</mc:Fallback></mc:AlternateContent></w:r><w:r><w:t>본문</w:t></w:r></w:p>` +
      '<w:p><w:del><w:r><w:delText>지운 글</w:delText></w:r></w:del><w:r><w:instrText> PAGE </w:instrText></w:r><w:moveFrom><w:r><w:t>옮기기 전</w:t></w:r></w:moveFrom><w:r><w:t>남은 글</w:t></w:r></w:p>'
    expect(await text(makeDocx(body))).toBe('글상자의 글\n본문\n남은 글')
  })
})

describe('파워포인트 (pptx)', () => {
  it('슬라이드를 발표 순서대로, 번호를 붙여 읽는다 (파일 번호가 아니라 presentation.xml 의 순서)', async () => {
    const table =
      '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tblPr/><a:tr><a:tc><a:txBody><a:p><a:r><a:t>항목</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>값</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'
    const document = await extractFromBuffer(makePptx([shape('일정', '3월 14일 심기'), shape('표지') + table, shape('요약', '예산 1,250만 원')], [3, 1, 2]))
    expect(document.kind).toBe('파워포인트 문서')
    expect(document.facts).toEqual(['슬라이드 3장'])
    expect(document.text).toBe(['[슬라이드 1]', '요약', '예산 1,250만 원', '', '[슬라이드 2]', '일정', '3월 14일 심기', '', '[슬라이드 3]', '표지', '항목 | 값'].join('\n'))
  })
})

describe('엑셀 (xlsx)', () => {
  it('시트마다 줄은 한 줄로, 칸은 탭으로 나눈다 — 날짜 · 퍼센트 · 참거짓 · 수식의 값을 보이는 대로 적는다', async () => {
    const styles =
      '<numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;년&quot; m&quot;월&quot; d&quot;일&quot;"/><numFmt numFmtId="165" formatCode="#,##0&quot;원&quot;"/></numFmts>' +
      // cellStyleXfs 의 xf 는 칸의 서식이 아니다 (세지 않는다)
      '<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs>' +
      '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="9"/><xf numFmtId="165"/><xf numFmtId="22"/></cellXfs>'
    const rows =
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="inlineStr"><is><t>진행률</t></is></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" s="1"><v>46448</v></c><c r="C2" s="4"><v>3200000</v></c><c r="D2" s="3"><v>0.25</v></c></row>' +
      '<row r="3"><c r="A3" t="str"><f>A2&amp;"!"</f><v>씨감자!</v></c><c r="B3" s="2"><v>46456</v></c><c r="C3"><f>0.1+0.2</f><v>0.30000000000000004</v></c><c r="D3" t="b"><v>1</v></c></row>' +
      // 가운데 빈 칸 · 멀리 떨어진 칸 · 빈 줄
      '<row r="4"><c r="A4" t="s"><v>0</v></c><c r="C4"><v>7</v></c><c r="GZ4"><v>8</v></c></row><row r="5"/>' +
      '<row r="6"><c r="B6" s="5"><v>46384.604166666664</v></c><c r="C6" t="e"><v>#DIV/0!</v></c></row>'
    const document = await extractFromBuffer(makeXlsx([{ name: '예산', rows }, { name: '빈 것', rows: '' }], { shared: ['항목', '날짜', '금액', '씨감자'], styles }))
    expect(document.kind).toBe('엑셀 문서')
    expect(document.facts).toEqual(['시트 2개'])
    expect(document.text).toBe(
      [
        '[시트 1: 예산]',
        '항목\t날짜\t금액\t진행률',
        '씨감자\t2027-03-02\t3200000\t25%',
        '씨감자!\t2027-03-10\t0.3\tTRUE',
        '항목\t\t7\t\t\t8',
        '\t2026-12-28 14:30\t#DIV/0!',
        '',
        '[시트 2: 빈 것]',
        '(빈 시트)'
      ].join('\n')
    )
  })

  it('엑셀의 날짜 숫자를 날짜로 바꾼다 (1900년 2월 29일이라는 없는 날을 세는 버릇까지)', () => {
    expect(excelDate(1, false)).toBe('1900-01-01')
    expect(excelDate(59, false)).toBe('1900-02-28')
    expect(excelDate(61, false)).toBe('1900-03-01')
    expect(excelDate(46448, false)).toBe('2027-03-02')
    expect(excelDate(46448.5, false)).toBe('2027-03-02 12:00')
    expect(excelDate(0.75, false)).toBe('18:00')
    expect(excelDate(0, true)).toBeNull()
    expect(excelDate(1, true)).toBe('1904-01-02')
    expect(excelDate(-1, false)).toBeNull()
    expect(excelDate(Number.NaN, false)).toBeNull()
  })
})

describe('한글 (hwpx)', () => {
  it('구역을 번호 순서대로 읽고, 문단 안의 표와 글상자도 글로 옮긴다', async () => {
    const table =
      '<hp:tbl rowCnt="1" colCnt="2"><hp:tr><hp:tc><hp:subList>' +
      hp('<hp:t>성명</hp:t>') +
      '</hp:subList><hp:cellAddr colAddr="0" rowAddr="0"/></hp:tc><hp:tc><hp:subList>' +
      hp('<hp:t>홍길동</hp:t>') +
      '</hp:subList></hp:tc></hp:tr></hp:tbl>'
    const first = hp('<hp:secPr><hp:pagePr landscape="WIDELY"/></hp:secPr><hp:t>신청서<hp:lineBreak/>2027년<hp:tab width="4000"/>봄</hp:t>') + hp(`<hp:t>표 앞의 글</hp:t>${table}<hp:t>표 뒤의 글</hp:t>`)
    // section10 이 section2 뒤에 온다
    const sections = Array.from({ length: 11 }, (_, index) => (index === 0 ? first : hp(`<hp:t>${index}번 구역</hp:t>`)))
    const document = await extractFromBuffer(makeHwpx(sections))
    expect(document.kind).toBe('한글 문서')
    expect(document.text.split('\n').slice(0, 7)).toEqual(['신청서', '2027년\t봄', '표 앞의 글', '성명 | 홍길동', '표 뒤의 글', '1번 구역', '2번 구역'])
    expect(document.text.endsWith('9번 구역\n10번 구역')).toBe(true)
  })

  it('암호를 건 문서는 읽을 수 없다고 알린다', async () => {
    const locked = makeZip([{ name: 'mimetype', data: 'application/hwp+zip', store: true }, { name: 'Contents/section0.xml', data: Buffer.from([0x8f, 0x12, 0xa0, 0x77, 0x01, 0xfe]) }])
    expect(await reason(locked)).toContain('암호가 걸린 한글 문서')
  })
})

describe('한글 (hwp 5.0)', () => {
  it('문단의 글을 읽고, 글 사이의 제어 문자를 알맞게 옮기거나 건너뛴다', async () => {
    const section = Buffer.concat([
      // 구역 정의(2) · 탭(9) · 줄 바꿈(10) · 하이픈(24) · 묶음 빈칸(30) · 각주 자리(17)
      hwpParagraph(0, 2, '감자', 9, '농사', 10, '계획', 24, '서', 30, '끝', 17),
      hwpParagraph(0, '\uf53a글 문서'),
      hwpParagraph(0)
    ])
    const document = await extractFromBuffer(makeHwp({ sections: [section, hwpParagraph(0, '둘째 구역')] }))
    expect(document.kind).toBe('한글 문서')
    // 한글의 "ᄒᆞᆫ"(U+F53A)은 "한"으로 바꾼다
    expect(document.text).toBe('감자\t농사\n계획-서 끝\n한글 문서\n둘째 구역')
  })

  it('표는 줄마다 칸을 이어 적는다 (캡션 · 칸 안의 여러 문단 · 줄마다 다른 칸 수)', async () => {
    const section = Buffer.concat([
      hwpParagraph(0, '표 앞'),
      hwpTable(0, [[['품종'], ['심는 양', '(kg)']], [['수미'], ['400']], [['합계 줄은 칸이 하나']]], '표 1 품종별 계획'),
      hwpParagraph(0, '표 뒤')
    ])
    expect(await text(makeHwp({ sections: [section] }))).toBe(['표 앞', '표 1 품종별 계획', '품종 | 심는 양 (kg)', '수미 | 400', '합계 줄은 칸이 하나', '표 뒤'].join('\n'))
  })

  it('압축하지 않은 문서와 배포용(본문이 잠긴) 문서도 읽는다', async () => {
    const section = hwpParagraph(0, '배포용 문서의 본문입니다')
    expect(await text(makeHwp({ sections: [section], flags: 0 }))).toBe('배포용 문서의 본문입니다')
    expect(await text(makeHwp({ sections: [section], flags: 1 | 4 }))).toBe('배포용 문서의 본문입니다')
    expect(await text(makeHwp({ sections: [section], flags: 4 }))).toBe('배포용 문서의 본문입니다')
  })

  it('암호가 걸린 문서는 읽을 수 없다고 알리고, 본문이 깨졌으면 미리보기 글이라도 준다', async () => {
    const section = hwpParagraph(0, '본문')
    expect(await reason(makeHwp({ sections: [section], flags: 1 | 2, preview: '미리보기' }))).toContain('암호가 걸린 한글 문서')
    const broken = await extractFromBuffer(makeHwp({ sections: [section], corrupt: true, preview: '미리보기 첫 줄\r\n미리보기 둘째 줄' }))
    expect(broken.text).toBe('미리보기 첫 줄\n미리보기 둘째 줄')
    expect(broken.notes.join(' ')).toContain('미리보기 글')
    expect(await reason(makeHwp({ sections: [section], corrupt: true }))).toContain('본문을 읽을 수 없습니다')
  })

  it('레코드가 중간에 잘려 있어도 범위를 벗어나 읽지 않는다', async () => {
    const whole = Buffer.concat([hwpParagraph(0, '온전한 문단'), hwpParagraph(0, '잘릴 문단')])
    for (let cut = 1; cut < 30; cut += 3) {
      const document = await extractFromBuffer(makeHwp({ sections: [whole.subarray(0, whole.length - cut)], flags: 0 }))
      expect(document.text.startsWith('온전한 문단')).toBe(true)
    }
  })
})

describe('PDF', () => {
  it('쪽마다 번호를 붙여 글을 뽑는다 — 한글은 설치 폴더의 글자 대응표로 푼다', async () => {
    const document = await extractFromBuffer(
      makePdf([`BT /F1 24 Tf 72 700 Td (Potato plan 2027) Tj ET`, `BT /F2 24 Tf 72 700 Td ${pdfHex('감자 농사 계획')} Tj 0 -40 Td ${pdfHex('둘째 줄')} Tj ET`, ''])
    )
    expect(document.kind).toBe('PDF 문서')
    expect(document.facts).toEqual(['3쪽'])
    expect(document.text).toBe('[1쪽]\nPotato plan 2027\n\n[2쪽]\n감자 농사 계획\n둘째 줄')
    expect(document.notes).toEqual([])
  })

  it('긴 PDF 는 필요한 만큼의 쪽만 읽고, 어디까지 읽었는지 알린다 (뒤에서부터도)', async () => {
    const pages = Array.from({ length: 6 }, (_, index) => `BT /F1 12 Tf 72 700 Td (Page number ${index + 1} of the long report) Tj ET`)
    const head = await extractFromBuffer(makePdf(pages), { maxChars: 50 })
    expect(head.text.startsWith('[1쪽]\nPage number 1')).toBe(true)
    expect(head.text).not.toContain('Page number 3')
    expect(head.notes).toEqual(['전체 6쪽 가운데 앞 2쪽만 읽었습니다'])
    expect(head.chars).toBeNull()
    const tail = await extractFromBuffer(makePdf(pages), { maxChars: 50, fromEnd: true })
    expect(tail.text.endsWith('Page number 6 of the long report')).toBe(true)
    expect(tail.notes).toEqual(['전체 6쪽 가운데 뒤 2쪽만 읽었습니다'])
    const late = await extractFromBuffer(makePdf(pages), { deadline: Date.now() - 1 })
    expect(late.notes[0]).toContain('시간이 오래 걸려')
  })

  it('글자가 없는 PDF(스캔한 문서) · 깨진 PDF 는 읽을 수 없다고 알린다', async () => {
    expect(await reason(makePdf(['0 0 m 100 100 l S', '']))).toContain('글자가 들어 있지 않은 PDF 입니다 (2쪽)')
    expect(await reason(Buffer.from('%PDF-1.7\n이것은 PDF 가 아니다'))).toContain('PDF 파일이 깨져 있거나')
  })
})

describe('어떤 문서인지 알아보기', () => {
  it('확장자가 아니라 파일의 앞부분으로 가린다', () => {
    expect(sniffDocument(makePdf(['']))).toBe('pdf')
    expect(sniffDocument(makeDocx(wp('x')))).toBe('zip')
    expect(sniffDocument(makeHwp({ sections: [hwpParagraph(0, 'x')] }))).toBe('compound')
    expect(sniffDocument(Buffer.from('HWP Document File V3.00 \u001a\u0001\u0002\u0003\u0004\u0005'))).toBe('hwp3')
    expect(sniffDocument(Buffer.from('그냥 글'))).toBeNull()
    expect(sniffDocument(Buffer.alloc(0))).toBeNull()
  })

  it('읽지 못하는 형식은 왜 못 읽는지 알린다', async () => {
    expect(await reason(makeCompound({ WordDocument: Buffer.alloc(64) }))).toContain('옛 워드 형식(.doc)')
    expect(await reason(makeCompound({ Workbook: Buffer.alloc(64) }))).toContain('옛 엑셀 형식(.xls)')
    expect(await reason(makeCompound({ 'PowerPoint Document': Buffer.alloc(64) }))).toContain('옛 파워포인트 형식(.ppt)')
    expect(await reason(makeCompound({ EncryptedPackage: Buffer.alloc(64) }))).toContain('암호가 걸린 오피스 문서')
    expect(await reason(makeZip([{ name: 'readme.txt', data: '문서가 아닌 압축 파일' }]))).toContain('문서 파일이 아닙니다')
    expect(await reason(Buffer.from('HWP Document File V3.00 \u001a'))).toContain('3.0 이하')
    expect(await reason(makeDocx(wp('x')).subarray(0, 40))).toContain('깨져 있어')
  })
})

describe('문서를 읽는 도구 (read_text_file)', () => {
  let dir: string
  const put = (name: string, content: Buffer | string): string => {
    const target = path.join(dir, name)
    fs.writeFileSync(target, content)
    return target
  }
  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-doc-')))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('한글 · 워드 · 엑셀 · 파워포인트 · PDF 를 같은 꼴로 돌려준다', async () => {
    const files: [string, Buffer, string, string][] = [
      ['신청서.hwp', makeHwp({ sections: [hwpParagraph(0, '한글 문서의 본문')] }), '한글 문서', '한글 문서의 본문'],
      ['신청서.hwpx', makeHwpx([hp('<hp:t>hwpx 의 본문</hp:t>')]), '한글 문서', 'hwpx 의 본문'],
      ['계획.docx', makeDocx(wp('워드의 본문')), '워드 문서', '워드의 본문'],
      ['예산.xlsx', makeXlsx([{ name: '예산', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>엑셀의 칸</t></is></c></row>' }]), '엑셀 문서 · 시트 1개', '엑셀의 칸'],
      ['발표.pptx', makePptx([shape('발표의 제목')]), '파워포인트 문서 · 슬라이드 1장', '발표의 제목'],
      ['보고서.pdf', makePdf([`BT /F2 20 Tf 72 700 Td ${pdfHex('보고서의 본문')} Tj ET`]), 'PDF 문서 · 1쪽', '보고서의 본문']
    ]
    for (const [name, content, kind, body] of files) {
      const result = await readTextFile(put(name, content), { documents: readDocumentInline })
      expect(result.isError, name).toBe(false)
      const [header, note] = result.text.split('\n')
      expect(header, name).toContain(`파일: ${path.join(dir, name)} (`)
      // 종류 · 크기 · 수정한 때 뒤에 쪽 수 따위와 글자 수가 온다
      for (const part of kind.split(' · ')) expect(header, name).toContain(part)
      expect(header, name).toMatch(/글 [\d,]+자/)
      expect(note, name).toBe('아래는 문서에서 글만 뽑은 것입니다 (그림은 들어 있지 않습니다).')
      expect(result.text, name).toContain(body)
    }
  })

  it('앞 · 뒤 몇 줄만 읽을 수 있고, 긴 문서는 정해 둔 양까지만 가져온다', async () => {
    const long = makeDocx(Array.from({ length: 3000 }, (_, index) => wp(`${index + 1}번째 문단입니다. 감자를 심고 물을 주었습니다.`)).join(''))
    const target = put('일지.docx', long)
    const head = await readTextFile(target, { head: 2, documents: readDocumentInline })
    expect(head.text.endsWith('1번째 문단입니다. 감자를 심고 물을 주었습니다.\n2번째 문단입니다. 감자를 심고 물을 주었습니다.')).toBe(true)
    expect(head.text.split('\n')[0]).toContain('앞 2줄')
    const tail = await readTextFile(target, { tail: 1, documents: readDocumentInline })
    expect(tail.text.endsWith('\n3000번째 문단입니다. 감자를 심고 물을 주었습니다.')).toBe(true)
    const whole = await readTextFile(target, { documents: readDocumentInline })
    expect(whole.text.split('\n')[0]).toMatch(/글 [\d,]+자 · 그중 앞부분만 읽었습니다/)
    expect(whole.text.length).toBeLessThan(DOCUMENT_READ_CHARS + 500)
  })

  it('읽지 못한 문서는 내용 대신 이유를 돌려준다', async () => {
    const locked = await readTextFile(put('비밀.hwp', makeHwp({ sections: [hwpParagraph(0, 'x')], flags: 3 })), { documents: readDocumentInline })
    expect(locked.isError).toBe(true)
    expect(locked.text).toContain('문서의 내용을 읽지 못했습니다: 비밀.hwp')
    expect(locked.text).toContain('암호가 걸린 한글 문서')
    const old = await readTextFile(put('옛날.doc', makeCompound({ WordDocument: Buffer.alloc(64) })), { documents: readDocumentInline })
    expect(old.text).toContain('옛 워드 형식(.doc)')
    const empty = await readTextFile(put('그림만.pptx', makePptx(['<p:pic/>'])), { documents: readDocumentInline })
    expect(empty.isError).toBe(true)
    expect(empty.text).toContain('글이 들어 있지 않은 문서입니다: 그림만.pptx')
    const scanned = await readTextFile(put('스캔.pdf', makePdf(['0 0 m 9 9 l S'])), { documents: readDocumentInline })
    expect(scanned.isError).toBe(true)
    expect(scanned.text).toContain('글자가 들어 있지 않은 PDF')
  })

  it('확장자만 문서이고 속은 글인 파일은 글로 읽는다', async () => {
    const result = await readTextFile(put('메모.doc', '<html><body>웹에서 받은 표</body></html>'), { documents: readDocumentInline })
    expect(result.isError).toBe(false)
    expect(result.text).toContain('웹에서 받은 표')
  })

  it('문서 읽기가 없으면 예전처럼 읽지 못한다고 답하고, 있으면 읽을 수 있는 문서 종류를 알려 준다', async () => {
    const target = put('계획.docx', makeDocx(wp('워드의 본문')))
    const without = await readTextFile(target)
    expect(without.isError).toBe(true)
    expect(without.text).toContain('글로 된 파일이 아니라서')
    expect(without.text).not.toContain('한글(hwp')
    const other = await readTextFile(put('소리.mp3', Buffer.from([0xff, 0xfb, 0x90, 0, 0, 0, 0, 0])), { documents: readDocumentInline })
    expect(other.text).toContain('PDF · 한글(hwp · hwpx) · 워드(docx) · 엑셀(xlsx) · 파워포인트(pptx) 문서')
  })

  it('사용자가 멈추면 문서 읽기도 멈춘다', async () => {
    const target = put('계획.docx', makeDocx(wp('워드의 본문')))
    const controller = new AbortController()
    const slow = async (): Promise<{ ok: false; message: string }> => {
      controller.abort()
      return { ok: false, message: '읽기를 멈췄습니다' }
    }
    await expect(readTextFile(target, { documents: slow }, controller.signal)).rejects.toThrow()
  })
})

describe('문서 읽기 일꾼', () => {
  /** 가짜 일꾼: 시킨 대로 답하거나, 답하지 않는다 */
  class FakeWorker implements WorkerLike {
    terminated = 0
    private readonly listeners: Record<string, ((value: never) => void)[]> = {}
    on(event: string, listener: (value: never) => void): this {
      ;(this.listeners[event] ??= []).push(listener)
      return this
    }
    emit(event: string, value: unknown): void {
      for (const listener of this.listeners[event] ?? []) listener(value as never)
    }
    terminate(): Promise<number> {
      this.terminated++
      return Promise.resolve(0)
    }
  }
  const options = { fromEnd: false, maxChars: 1000 }
  const idle = new AbortController().signal

  it('일꾼의 답을 그대로 돌려주고, 답을 받으면 일꾼을 끝낸다', async () => {
    const jobs: DocumentJob[] = []
    const worker = new FakeWorker()
    const reader = createWorkerReader((job) => {
      jobs.push(job)
      return worker
    })
    const pending = reader('C:/문서/a.hwp', { fromEnd: true, maxChars: 123 }, idle)
    const reply: DocumentReply = { ok: true, document: { kind: '한글 문서', text: '본문', chars: 2, facts: [], notes: [] } }
    worker.emit('message', reply)
    expect(await pending).toEqual(reply)
    expect(jobs).toEqual([{ file: 'C:/문서/a.hwp', fromEnd: true, maxChars: 123, softLimitMs: 20_000 }])
    expect(worker.terminated).toBe(1)
    // 끝난 뒤에 오는 신호는 무시한다
    worker.emit('exit', 1)
    expect(worker.terminated).toBe(1)
  })

  it('읽지 못한 이유는 그대로 전하고, 예상하지 못한 오류의 내용은 밖으로 내지 않는다', async () => {
    const answer = async (reply: DocumentReply): Promise<unknown> => {
      const worker = new FakeWorker()
      const pending = createWorkerReader(() => worker)('a.pdf', options, idle)
      worker.emit('message', reply)
      return pending
    }
    expect(await answer({ ok: false, message: '암호가 걸린 PDF 라서 내용을 읽을 수 없습니다' })).toEqual({ ok: false, message: '암호가 걸린 PDF 라서 내용을 읽을 수 없습니다' })
    expect(await answer({ ok: false, message: null })).toEqual({ ok: false, message: '문서를 풀어 읽는 중에 문제가 생겼습니다 (파일이 깨져 있을 수 있습니다)' })
  })

  it('너무 오래 걸리거나 · 메모리를 다 쓰거나 · 죽으면 일꾼을 끝내고 이유를 돌려준다', async () => {
    const stuck = new FakeWorker()
    const late = await createWorkerReader(() => stuck, { softMs: 10, hardMs: 30 })('a.pdf', options, idle)
    expect(late).toEqual({ ok: false, message: '문서를 읽는 데 너무 오래 걸려서(0초) 그만두었습니다' })
    expect(stuck.terminated).toBe(1)

    const hungry = new FakeWorker()
    const pending = createWorkerReader(() => hungry)('a.pdf', options, idle)
    hungry.emit('error', Object.assign(new Error('heap'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }))
    expect((await pending).ok).toBe(false)
    expect(((await pending) as { message: string }).message).toContain('메모리')

    const dead = new FakeWorker()
    const gone = createWorkerReader(() => dead)('a.pdf', options, idle)
    dead.emit('exit', 1)
    expect((await gone).ok).toBe(false)

    const failed = await createWorkerReader(() => {
      throw new Error('스레드를 만들 수 없다')
    })('a.pdf', options, idle)
    expect(failed).toEqual({ ok: false, message: '문서를 읽을 준비를 하지 못했습니다' })
  })

  it('사용자가 멈추면 일꾼을 바로 끝낸다 (이미 멈춘 뒤면 띄우지도 않는다)', async () => {
    const worker = new FakeWorker()
    const controller = new AbortController()
    const pending = createWorkerReader(() => worker)('a.pdf', options, controller.signal)
    controller.abort()
    expect(await pending).toEqual({ ok: false, message: '읽기를 멈췄습니다' })
    expect(worker.terminated).toBe(1)

    let spawned = 0
    const again = await createWorkerReader(() => {
      spawned++
      return worker
    })('a.pdf', options, controller.signal)
    expect(again.ok).toBe(false)
    expect(spawned).toBe(0)
  })
})

describe('모델에게 알려 주는 말', () => {
  const base = { platform: 'win32' as const, allowedDirectories: ['C:\\Users\\me\\Downloads'], trash: async () => undefined }
  const prompt = (documents: boolean): string =>
    buildSystemPrompt({ allowedDirectories: ['C:\\Users\\me\\Downloads'], documents, platform: 'win32', now: new Date(2026, 11, 28) })

  it('문서를 읽을 수 있을 때만 도구 설명과 프롬프트에 문서 종류를 적는다', () => {
    const describe_ = (tools: ReturnType<typeof createBuiltinTools>): string => tools.find((tool) => tool.name === 'read_text_file')?.description ?? ''
    expect(describe_(createBuiltinTools({ ...base, documents: readDocumentInline }))).toContain('문서 파일(PDF·한글 hwp/hwpx·워드 docx·엑셀 xlsx·파워포인트 pptx)')
    expect(describe_(createBuiltinTools(base))).toContain('PDF·한글·워드·사진의 내용은 읽지 못한다')
    expect(prompt(true)).toContain('글로 된 파일과 PDF · 한글(hwp) · 워드 · 엑셀 · 파워포인트 문서를 읽을 수 있어')
    expect(prompt(false)).toContain('글로 된 파일만 읽을 수 있어')
    expect(prompt(false)).not.toContain('파워포인트')
  })

  it('도구는 가드가 넘겨준 경로의 문서를 읽어 글을 돌려준다', async () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-doc-tool-')))
    try {
      const target = path.join(dir, '신청서.hwp')
      fs.writeFileSync(target, makeHwp({ sections: [hwpParagraph(0, '도구로 읽은 한글 문서')] }))
      const tool = createBuiltinTools({ ...base, documents: readDocumentInline }).find((item) => item.name === 'read_text_file')
      const result = await (tool as unknown as { run: (args: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string; isError: boolean }> }).run({ path: target }, new AbortController().signal)
      expect(result.isError).toBe(false)
      expect(result.text).toContain('도구로 읽은 한글 문서')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// 압축을 푸는 쪽이 쓰는 상한이 실제로 동작하는지 (Node 의 zlib 이 바뀌어도 알아채도록)
describe('압축 풀기 상한', () => {
  it('정해 둔 크기를 넘겨 풀리면 오류가 난다', () => {
    const packed = zlib.deflateRawSync(Buffer.alloc(100_000, 1))
    expect(() => zlib.inflateRawSync(packed, { maxOutputLength: 1000 })).toThrow()
    expect(zlib.inflateRawSync(packed, { maxOutputLength: 100_000 }).length).toBe(100_000)
  })
})
