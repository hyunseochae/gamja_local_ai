/**
 * 문서 XML → 글. 한글(hwpx) · 워드(docx) · 파워포인트(pptx)의 본문 XML 은 접두사만 다르고 뼈대가 같다:
 *
 *   문단 p · 글 t · 탭 tab · 줄바꿈 br(lineBreak) · 표 tbl > 줄 tr > 칸 tc
 *
 * 그래서 접두사를 떼고 이름으로만 읽는다. 글은 t 요소 안의 것만 모은다 (필드 코드 · 지운 글 · 수식 원문은 다른 요소에 있다).
 */
import type { TextBuilder } from './textBuilder'
import { decodeEntities, localName, scanXml } from './xml'

/**
 * 안쪽을 통째로 건너뛰는 요소.
 *  - Fallback: 워드가 옛 프로그램을 위해 같은 글상자를 한 번 더 적어 둔 것 (읽으면 글이 두 번 나온다)
 *  - moveFrom: 변경 내용 추적에서 "옮기기 전 자리"의 글
 *  - rPh: 덧말(후리가나)
 * 이름이 Pr 로 끝나는 요소(pPr · rPr · tcPr · secPr …)는 서식 정보라 모두 건너뛴다 — 탭 위치 정의(tabs > tab)가 글의 탭으로 읽히지 않게.
 */
const SKIPPED = new Set(['Fallback', 'moveFrom', 'rPh'])

export function readMarkup(xml: string, out: TextBuilder): void {
  // 열려 있는 문단마다 글 조각을 모은다 (글상자 · 표가 문단 안에 들어 있어 문단이 겹친다)
  const paragraphs: string[][] = []
  let inText = 0
  const piece = (text: string): void => {
    paragraphs.at(-1)?.push(text)
  }
  /** 지금 문단에 모인 글을 먼저 내보낸다 (표가 문단 가운데에서 시작할 때 순서를 지킨다) */
  const flush = (): void => {
    const top = paragraphs.at(-1)
    if (top && top.length > 0) {
      out.paragraph(top.join(''))
      top.length = 0
    }
  }

  scanXml(xml, {
    open(name, _attributes, selfClosing) {
      const local = localName(name)
      if (local.endsWith('Pr') || SKIPPED.has(local)) return 'skip'
      switch (local) {
        case 'p':
          if (!selfClosing) paragraphs.push([])
          break
        case 't':
          if (!selfClosing) inText++
          break
        case 'tab':
          piece('\t')
          break
        case 'br':
        case 'cr':
        case 'lineBreak':
          piece('\n')
          break
        case 'nbSpace':
        case 'fwSpace':
          piece(' ')
          break
        case 'hyphen':
        case 'noBreakHyphen':
          piece('-')
          break
        case 'tbl':
          flush()
          out.beginTable()
          break
        case 'tr':
          out.beginRow()
          break
        case 'tc':
          out.beginCell()
          break
      }
      return out.full ? 'stop' : undefined
    },
    close(name) {
      switch (localName(name)) {
        case 'p': {
          const pieces = paragraphs.pop()
          if (pieces && pieces.length > 0) out.paragraph(pieces.join(''))
          break
        }
        case 't':
          inText = Math.max(0, inText - 1)
          break
        case 'tbl':
          out.endTable()
          break
      }
    },
    text(raw, literal) {
      if (inText > 0) piece(literal ? raw : decodeEntities(raw))
    }
  })
  // 닫히지 않은 문단(잘린 파일)의 글도 버리지 않는다
  while (paragraphs.length > 0) {
    const pieces = paragraphs.pop()
    if (pieces && pieces.length > 0) out.paragraph(pieces.join(''))
  }
}
