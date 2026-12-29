/**
 * 문서의 글을 찾기 좋은 크기의 조각으로 나눈다.
 *
 * 조각 하나가 "찾은 결과 한 건"이 된다: 너무 길면 모델에게 건넬 때 자리를 많이 쓰고 뜻이 여러 갈래로 흐려지며,
 * 너무 짧으면 앞뒤 맥락이 없어 무슨 말인지 알 수 없다. 줄(문단 · 표의 한 줄)을 깨지 않고 모으되, 조각 사이를 조금 겹쳐
 * 경계에 걸린 문장이 어느 한쪽에는 온전히 들어가게 한다.
 */

export interface Chunk {
  text: string
  /** 문서 안의 자리: "3쪽" · "슬라이드 2" · "시트 1: 예산". 모르면 빈 글 */
  label: string
}

/** 조각 하나의 크기(글자 수) — 한글 600자는 A4 의 1/3쪽쯤이고, 임베딩 모델에는 300~400토큰이다 */
export const CHUNK_TARGET = 600
/** 이웃한 조각이 겹치는 크기 */
export const CHUNK_OVERLAP = 100

/** 문서에서 글을 뽑을 때 넣어 둔 자리 표시 (documents/ 의 "[3쪽]" · "[슬라이드 2]" · "[시트 1: 예산]") */
const MARKER = /^\[(\d+쪽|슬라이드 \d+|시트 \d+(?:: .*)?)\]$/

/** 한 줄이 조각 하나보다 길 때 자른다: 되도록 문장이 끝나는 자리에서 */
function splitLong(line: string, target: number, overlap: number): string[] {
  const pieces: string[] = []
  let start = 0
  while (start < line.length) {
    let end = Math.min(start + target, line.length)
    if (end < line.length) {
      // 뒤쪽 1/3 안에서 문장이 끝나는 곳(마침표 · 물음표 뒤의 빈칸, 탭)을 찾는다
      const window = line.slice(start + Math.floor((target * 2) / 3), end)
      const stop = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! '), window.lastIndexOf('\t'), window.lastIndexOf(' | '))
      if (stop !== -1) end = start + Math.floor((target * 2) / 3) + stop + 1
    }
    pieces.push(line.slice(start, end).trim())
    if (end >= line.length) break
    start = Math.max(end - overlap, start + 1)
  }
  return pieces.filter((piece) => piece !== '')
}

export function chunkText(text: string, options: { target?: number; overlap?: number; maxChunks?: number } = {}): Chunk[] {
  const target = options.target ?? CHUNK_TARGET
  const overlap = Math.min(options.overlap ?? CHUNK_OVERLAP, Math.floor(target / 2))
  const maxChunks = options.maxChunks ?? Infinity
  const chunks: Chunk[] = []
  /** 지금 모으는 조각의 줄들과 그 조각이 시작한 자리 */
  let lines: string[] = []
  let size = 0
  let label = ''
  /** 지금 읽고 있는 자리 */
  let current = ''

  const flush = (carry: boolean): void => {
    if (lines.length === 0) return
    if (chunks.length < maxChunks) chunks.push({ text: lines.join('\n'), label })
    // 다음 조각의 앞에 이번 조각의 끝줄들을 겹쳐 둔다
    const kept: string[] = []
    let keptSize = 0
    if (carry) {
      for (let index = lines.length - 1; index >= 0; index--) {
        if (keptSize + lines[index].length > overlap) break
        kept.unshift(lines[index])
        keptSize += lines[index].length + 1
      }
    }
    lines = kept
    size = keptSize
    label = current
  }

  for (const raw of text.split('\n')) {
    const line = raw.trimEnd()
    if (line.trim() === '') continue
    const marker = MARKER.exec(line.trim())
    if (marker) {
      // 슬라이드 · 시트는 따로따로인 덩어리라 조각을 끊는다. 쪽은 글이 이어지므로 끊지 않는다
      if (!marker[1].endsWith('쪽')) flush(false)
      current = marker[1]
      if (lines.length === 0) label = current
      continue
    }
    for (const piece of line.length > target * 1.5 ? splitLong(line, target, overlap) : [line]) {
      if (size > 0 && size + piece.length > target) flush(true)
      if (lines.length === 0) label = current
      lines.push(piece)
      size += piece.length + 1
    }
    if (chunks.length >= maxChunks) break
  }
  // 겹쳐 둔 줄만 남았으면(새 글이 없으면) 버린다
  const last = chunks.at(-1)
  if (lines.length > 0 && !(last && last.text.endsWith(lines.join('\n')))) flush(false)
  return chunks
}
