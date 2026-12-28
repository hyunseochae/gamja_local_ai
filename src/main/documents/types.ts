/** 문서에서 글 뽑기 — 여러 파일이 함께 쓰는 꼴 */

/** 문서에서 뽑은 글 */
export interface DocumentText {
  /** 사람이 읽는 종류 이름 ("한글 문서", "PDF 문서") */
  kind: string
  /** 뽑은 글. 길면 maxChars 까지만 (앞에서부터, fromEnd 면 뒤에서부터) */
  text: string
  /** 뽑은 글 전체의 글자 수. 끝까지 읽지 않아 모르면 null */
  chars: number | null
  /** 쪽 · 슬라이드 · 시트 수처럼 문서에 대해 알려 줄 것 ("12쪽") */
  facts: string[]
  /** 다 읽지 못했을 때처럼 모델에게 알릴 말 */
  notes: string[]
}

export interface ExtractOptions {
  /** 뒤에서부터 읽는다 (긴 문서의 끝부분) */
  fromEnd?: boolean
  /** 돌려주는 글자 수의 상한 */
  maxChars?: number
  /** 이 시각(Date.now 기준)을 넘기면 거기까지만 읽는다 */
  deadline?: number
}

/** 사용자(모델)에게 그대로 알려 줄 수 있는 "읽지 못한 이유" */
export class DocumentError extends Error {}

/** 읽는 문서 파일의 최대 크기 */
export const DOCUMENT_LIMIT_BYTES = 100 * 1024 * 1024
/** 돌려주는 글의 기본 상한 (글자 수) */
export const DOCUMENT_TEXT_LIMIT = 256 * 1024
/** 문서 하나에서 모으는 글의 상한. 이보다 긴 문서는 거의 없다 (책 한 권이 수십만 자) */
export const DOCUMENT_COLLECT_LIMIT = 4_000_000
/** ZIP 안의 XML 하나를 풀었을 때의 최대 크기 */
export const PART_LIMIT_BYTES = 200 * 1024 * 1024
