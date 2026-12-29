/**
 * 조각 찾기 — 물음과 뜻이 가까운 조각(임베딩)과 물음의 낱말이 들어 있는 조각(낱말 찾기)을 따로 줄 세운 뒤 합친다.
 *
 * 둘은 틀리는 곳이 다르다. 임베딩은 말이 달라도 뜻이 같으면 찾지만("눈이 많이 와서 생긴 피해" → "대설 … 재산피해")
 * 이름 · 숫자 · 기호처럼 뜻이 없는 낱말에 약하고, 낱말 찾기는 그 반대다. 순위만으로 합쳐서(RRF) 점수의 크기가
 * 서로 달라도 견줄 수 있게 한다.
 */

/** 견주기 전에 맞추는 꼴: 완성형(NFC) · 소문자 */
export const searchKey = (text: string): string => text.normalize('NFC').toLowerCase()

/** 물음에서 떼어 내는 조사 (낱말 끝) */
const PARTICLE = /(이라는|라는|에서의|에서|에게|한테|으로|이랑|부터|까지|처럼|보다|은|는|이|가|을|를|에|의|도|만|로|과|와|랑)$/
/** 찾을 낱말이 아닌 말: 묻는 말 · 해 달라는 말 · 흔한 말 */
const STOP_WORDS = new Set(
  '무엇 뭐 뭐야 뭔지 무슨 어떤 어느 어떻게 어디 언제 누구 누가 왜 얼마 얼마나 몇 있어 있나 있는 있는지 있다 없어 해줘 알려줘 알려 찾아줘 찾아 보여줘 나와 나온 되어 된다 한다 하는 하기 하기로 적혀 적힌 쓰여 쓰인 대해 대한 관련 관련해서 관련된 내용 문서 파일 것 거 수 때 그 이 저 및 등 좀 the a an of in on for to and is are what how when where who which'.split(' ')
)

/**
 * 서술어로 보이는 낱말: 지난 일 · 짐작을 나타내는 글자가 들어 있다 ("받았다고" · "있었지" · "했는지" · "됐어").
 * 이런 말은 어느 글에나 나와서, 찾을 낱말로 쓰면 관련 없는 조각이 끼어든다.
 * 실측: "화재로 다친 사람이 몇 명이라고 나와 있었지?" 에 야구 기사("덕아웃에서 나와 …")가 두 건 끼어들었다.
 */
const PREDICATE = /[았었였했됐났겠]/
/** 옮겨 말하는 끝 ("…이라고" · "…다고") */
const QUOTING = /(이라고|라고|다고|다는|라는)$/

/** 묻는 말로 시작하는 낱말 ("언제까지야" · "얼마예요" · "어디에서") */
const QUESTION_WORD = /^(언제|얼마|어디|무엇|뭐|누구|누가|어떻게|어떤|무슨|어느|왜|몇)/

/** 물음을 찾을 낱말로 나눈다: 두 글자 이상, 조사는 떼고, 묻는 말은 뺀다 */
export function queryTerms(query: string): string[] {
  const terms = new Set<string>()
  for (const raw of searchKey(query).split(/[^\p{L}\p{N}]+/u)) {
    if (raw === '' || STOP_WORDS.has(raw) || QUESTION_WORD.test(raw) || PREDICATE.test(raw)) continue
    const word = /[가-힣]$/.test(raw) && raw.length > 2 ? raw.replace(QUOTING, '').replace(PARTICLE, '') : raw
    if (word.length >= 2 && !STOP_WORDS.has(word)) terms.add(word)
  }
  return [...terms]
}

/** 글 안에 낱말이 몇 번 나오는지 (겹치지 않게, limit 번까지만 센다) */
function occurrences(text: string, term: string, limit: number): number {
  let count = 0
  for (let at = text.indexOf(term); at !== -1 && count < limit; at = text.indexOf(term, at + term.length)) count++
  return count
}

/**
 * 낱말 찾기 점수. 조각마다: 들어 있는 낱말의 드문 정도(idf)를 더하고, 여러 번 나오면 조금 더 준다.
 * 낱말은 조각 글의 어디에든 들어 있으면 맞은 것으로 본다 ("감자" 는 "감자를" · "씨감자" 에도 맞는다 — 조사가 붙는 한국어에 맞춘 것).
 * @param keys 조각마다의 글 (searchKey 로 맞춘 꼴)
 */
export function lexicalScores(terms: readonly string[], keys: readonly string[]): Float32Array {
  const scores = new Float32Array(keys.length)
  if (terms.length === 0 || keys.length === 0) return scores
  const counts = terms.map(() => new Uint8Array(keys.length))
  const found = terms.map(() => 0)
  for (let index = 0; index < keys.length; index++) {
    for (let term = 0; term < terms.length; term++) {
      const count = occurrences(keys[index], terms[term], 8)
      if (count > 0) {
        counts[term][index] = count
        found[term]++
      }
    }
  }
  for (let term = 0; term < terms.length; term++) {
    if (found[term] === 0) continue
    const idf = Math.log(1 + (keys.length - found[term] + 0.5) / (found[term] + 0.5))
    for (let index = 0; index < keys.length; index++) {
      const count = counts[term][index]
      if (count > 0) scores[index] += idf * (1 + Math.log(count))
    }
  }
  return scores
}

/** 물음의 벡터와 조각마다의 벡터의 내적 (둘 다 길이 1 로 맞춰 두었으므로 코사인 유사도다) */
export function vectorScores(query: Float32Array, matrix: Float32Array, dims: number): Float32Array {
  const count = dims === 0 ? 0 : Math.floor(matrix.length / dims)
  const scores = new Float32Array(count)
  for (let index = 0; index < count; index++) {
    let sum = 0
    const base = index * dims
    for (let d = 0; d < dims; d++) sum += query[d] * matrix[base + d]
    scores[index] = sum
  }
  return scores
}

/** 점수가 높은 순서로 조각 번호를 limit 개까지. 점수가 floor 이하인 것은 뺀다 */
export function ranked(scores: Float32Array, limit: number, floor = -Infinity, allowed?: (index: number) => boolean): number[] {
  const order: number[] = []
  for (let index = 0; index < scores.length; index++) {
    if (scores[index] > floor && (!allowed || allowed(index))) order.push(index)
  }
  order.sort((a, b) => scores[b] - scores[a] || a - b)
  return order.slice(0, limit)
}

/** 순위 합치기(Reciprocal Rank Fusion): 줄마다 1/(k + 순위) 를 더한다 */
export function fuse(rankings: readonly (readonly number[])[], limit: number, k = 60): number[] {
  const scores = new Map<number, number>()
  for (const ranking of rankings) {
    ranking.forEach((index, rank) => scores.set(index, (scores.get(index) ?? 0) + 1 / (k + rank + 1)))
  }
  return [...scores].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, limit).map(([index]) => index)
}

/** 벡터의 길이를 1 로 맞춘다 (제자리에서) */
export function normalize(vector: Float32Array): Float32Array {
  let sum = 0
  for (let d = 0; d < vector.length; d++) sum += vector[d] * vector[d]
  const length = Math.sqrt(sum)
  if (length > 0) for (let d = 0; d < vector.length; d++) vector[d] /= length
  return vector
}
