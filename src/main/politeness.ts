/**
 * 감자의 말을 존댓말로 지키는 마지막 그물.
 *
 * 말투는 시스템 프롬프트가 정하지만, 작은 로컬 모델은 사용자가 반말로 답하라고 조르거나 대화가 길어지면
 * "알았어.", "더 궁금한 게 있으면 알려줘." 처럼 반말을 섞는다. 그래서 모델의 답이 화면과 대화 기록으로 가기 전에,
 * 문장 끝의 반말 어미를 규칙으로 존댓말로 바꾼다 ("알았어." → "알았어요.", "할게." → "할게요.", "했다." → "했어요.").
 *
 * 지어내지 않는 것이 먼저다. 다음은 건드리지 않는다:
 *  - 문장 부호(. ! ? …)로 끝나지 않은 말 — 목록의 파일 이름("- 편지")이 대부분이다
 *  - 코드 블록 · `백틱` · 따옴표 · 인용(>) · 표 안의 글
 *  - 도구 결과에 그대로 들어 있는 문장 (파일 내용을 옮겨 적은 것)
 *  - 규칙으로 확실히 바꿀 수 없는 어미 ("하자", "해라") — 그대로 둔다
 */

/** 한글 음절의 받침 번호 (없으면 0, 한글이 아니면 -1) */
function jong(char: string | undefined): number {
  if (!char) return -1
  const code = char.charCodeAt(0)
  return code >= 0xac00 && code <= 0xd7a3 ? (code - 0xac00) % 28 : -1
}
const RIEUL = 8 // ㄹ
const BIEUP_SIOT = 18 // ㅄ (없)
const SSANG_SIOT = 20 // ㅆ (했 · 있 · 겠)

/** 이미 존댓말이거나("~요", "~습니다"), 부르는 말("현서님") */
const POLITE = /(요|니다|니까|십시오|시오|죠|님)$/
/** 그대로 두는 한 낱말짜리 대답 */
const KEEP = new Set(['네', '예', '넵', '아니오'])
/** "~해" 로 끝나지만 명사인 말 */
const NOUN_HAE = /(이해|오해|피해|방해|올해|새해|손해|상해|화해|분해|재해|공해|견해|침해|저해|독해|항해)$/
/** "~야" 로 끝나지만 명사인 말 */
const NOUN_YA = /(분야|시야|심야|평야|철야|광야)$/
/** "~ㄴ다" 는 낱말마다 활용이 달라서 자주 나오는 것만 바꾼다 ("판다" 같은 명사를 잘못 고치지 않도록) */
const PLAIN_PRESENT: Record<string, string> = { 바란다: '바라요', 모른다: '몰라요', 본다: '봐요', 준다: '줘요', 간다: '가요', 온다: '와요' }
/** 뒤에 "요" 만 붙이면 되는 어미 */
const ADD_YO = [
  // "못 써." (Gemma 4 가 "반말은 못 써." 라고 답했다)
  /(줘|봐|돼|써)$/,
  /(좋아|같아|맞아|잖아|많아|않아|괜찮아|알아|찾아|받아|작아|높아|낮아|살아|놓아|몰라|달라|골라|올라|그래|고마워|반가워|미안해)$/,
  // "~워" 로 끝나는 그림씨 ("어려워." · "쉬워."). "파워" · "타워" 같은 이름씨가 있어서 낱말을 정해 둔다
  /(어려워|쉬워|아쉬워|즐거워|가벼워|무거워|귀여워|무서워|부러워|추워|더워)$/,
  /(하지|했지|있지|없지|겠지|좋지|맞지|렇지|되지|됐지|었지|았지|였지|같지|많지|물론이지)$/,
  /(하네|이네|좋네|같네|없네|많네|되네)$/,
  /(는데|은데|인데|한데|건데|텐데|던데)$/,
  /(는군|하군|이군|거든|는걸|은걸|을걸)$/
]

/**
 * 문장의 마지막 낱말을 존댓말 어미로 바꾼다. 바꿀 수 없거나 바꿀 필요가 없으면 그대로 돌려준다.
 * question: 물음표로 끝난 문장인가 · previous: 바로 앞 낱말
 */
export function politeEnding(word: string, context: { question?: boolean; previous?: string } = {}): string {
  const last = word.at(-1)
  const before = word.at(-2)
  if (jong(last) === -1 || POLITE.test(word) || KEEP.has(word)) return word
  const stem = word.slice(0, -1)

  if (word === '응' || word === '어') return '네'
  if (word === '아니') return '아니요'
  if (word === '이야') return word
  if (/아니(야|다)$/.test(word)) return `${stem}에요`
  // "하지 마." → "하지 마세요."
  if (word === '마' && context.previous?.endsWith('지')) return '마세요'

  switch (last) {
    case '어':
      return `${word}요`
    case '해':
      return NOUN_HAE.test(word) ? word : `${word}요`
    case '야':
      if (NOUN_YA.test(word) || word.length < 2) return word
      // "학생이야" → "학생이에요" · "감자야" → "감자예요" · "거야" → "거예요"
      if (before === '이' && jong(word.at(-3)) > 0) return `${word.slice(0, -2)}이에요`
      return `${stem}예요`
    case '게':
    case '까':
    case '래':
      // "할게" · "볼까" · "갈래" — ㄹ 받침 뒤에서만 어미다 ("이렇게", "아래" 는 아니다)
      if (jong(before) === RIEUL) return `${word}요`
      break
    case '니':
    case '냐':
      // "했니?" · "있냐?" → "했나요?" · "있나요?"
      if (context.question && (jong(before) === SSANG_SIOT || jong(before) === BIEUP_SIOT)) return `${stem}나요`
      break
    case '나':
    case '가':
      // "하셨나?" · "파일인가?" → "하셨나요?" · "파일인가요?"
      if (context.question && (jong(before) === SSANG_SIOT || /(는가|인가|은가|던가)$/.test(word))) return `${word}요`
      break
    case '네':
      if (jong(before) === SSANG_SIOT) return `${word}요`
      break
    case '다':
      // "했다" · "있다" · "없다" → "했어요" · "있어요" · "없어요"
      if (jong(before) === SSANG_SIOT || jong(before) === BIEUP_SIOT) return `${stem}어요`
      if (before === '한') return `${word.slice(0, -2)}해요`
      if (before === '된') return `${word.slice(0, -2)}돼요`
      for (const [plain, polite] of Object.entries(PLAIN_PRESENT)) {
        if (word.endsWith(plain)) return word.slice(0, -plain.length) + polite
      }
      if (/(같|좋|많)다$/.test(word)) return `${stem}아요`
      if (before === '이' && jong(word.at(-3)) > 0) return `${word.slice(0, -2)}이에요`
      break
  }
  if (/구나$/.test(word)) return `${word.slice(0, -2)}군요`
  return ADD_YO.some((pattern) => pattern.test(word)) ? `${word}요` : word
}

/** 문장 맨 앞에서 쉼표와 함께 쓰이는 반말 ("좋아, 이제 …" → "좋아요, 이제 …") */
const CASUAL_OPENERS: Record<string, string> = {
  좋아: '좋아요',
  알았어: '알았어요',
  알겠어: '알겠어요',
  그래: '그래요',
  응: '네',
  맞아: '맞아요',
  아니야: '아니에요',
  고마워: '고마워요',
  미안해: '미안해요',
  물론이지: '물론이지요',
  안녕: '안녕하세요'
}

/** 낱말 + 문장을 끝내는 부호 + 닫는 기호 + 공백. 부호 자리에 글자·숫자가 끼면 문장 끝이 아니다 ("한국어.pdf") */
const SENTENCE_END = /^(.*[가-힣])([.!?…~。]+[)\]*_]*)(\s*)$/
/** 붙들어 두는 낱말의 최대 길이 */
const HOLD_LIMIT = 40
const LIST_MARKER = /^\s*(?:[-*•]|\d+[.)])\s+/
const QUOTE_MARKS = /["'`“”‘’]/

export interface PoliteStreamOptions {
  /** 이 문장이 도구 결과(파일 내용)를 그대로 옮긴 것인가. 그렇다면 손대지 않는다 */
  isVerbatim?: (sentence: string) => boolean
}

/**
 * 스트리밍되는 답을 낱말 단위로 받아, 문장이 끝날 때마다 반말 어미를 존댓말로 바꿔 내보낸다.
 * 줄의 마지막 낱말만 잠깐 붙들고 있으므로(다음 공백·줄바꿈이 올 때까지) 화면은 거의 실시간으로 따라온다.
 */
export class PoliteStream {
  /** 지금 받고 있는 줄의 원문 */
  private line = ''
  /** 그 줄에서 이미 내보낸 원문 길이 (항상 낱말 경계) */
  private done = 0
  /** 그 줄에서 지금 문장이 시작하는 자리 */
  private sentenceStart = 0
  private inFence = false
  /** 바로 앞 낱말 (부호 제외) */
  private previous = ''

  constructor(private readonly options: PoliteStreamOptions = {}) {}

  /** 모델이 보낸 조각을 넣고, 내보내도 되는 만큼을 돌려받는다. */
  push(chunk: string): string {
    let out = ''
    const parts = chunk.split('\n')
    parts.forEach((part, index) => {
      this.line += part
      if (index === parts.length - 1) return
      // 줄이 끝났다: 붙들고 있던 낱말까지 내보내고 다음 줄로 넘어간다
      out += this.release(this.line.length, false) + '\n'
      if (this.line.trimStart().startsWith('```')) this.inFence = !this.inFence
      this.line = ''
      this.done = 0
      this.sentenceStart = 0
      this.previous = ''
    })
    // 줄이 아직 끝나지 않았다: 마지막 공백까지만 내보내고, 쓰고 있는 낱말은 붙들어 둔다.
    let cut = Math.max(this.line.lastIndexOf(' '), this.line.lastIndexOf('\t')) + 1
    // 공백 없이 길게 이어지는 글(주소, 띄어 쓰지 않는 언어)은 한 낱말이 아니므로 붙들지 않는다
    if (this.line.length - Math.max(cut, this.done) > HOLD_LIMIT) cut = this.line.length
    if (cut > this.done) out += this.release(cut, false)
    return out
  }

  /** 답이 끝났다. 붙들고 있던 마지막 낱말까지 내보낸다. */
  flush(): string {
    const out = this.release(this.line.length, true)
    this.line = ''
    this.done = 0
    return out
  }

  /** 지금 줄의 done ~ end 를 다듬어 돌려준다. */
  private release(end: number, endOfAnswer: boolean): string {
    const raw = this.line.slice(this.done, end)
    const start = this.done
    this.done = end
    const head = this.line.trimStart()
    if (this.inFence || head.startsWith('```') || head.startsWith('>') || head.startsWith('|')) return raw

    let out = ''
    for (const match of raw.matchAll(/\S+\s*/g)) {
      const token = match[0]
      const at = start + match.index
      out += this.polish(token, at, endOfAnswer && at + token.length === end)
    }
    // 낱말 앞의 공백 (줄 첫머리의 들여쓰기)
    const leading = /^\s*/.exec(raw)?.[0] ?? ''
    return leading + out
  }

  private polish(token: string, at: number, lastOfAnswer: boolean): string {
    const before = this.line.slice(0, at)
    const quoted = QUOTE_MARKS.test(token) || this.insideQuotes(before)
    const previous = this.previous
    this.previous = token.trim().replace(/[^가-힣]+$/, '')

    // "좋아, 이제 …" — 문장 맨 앞의 반말 한마디
    const opener = /^([가-힣]+),(\s*)$/.exec(token)
    if (opener && !quoted && before.slice(this.sentenceStart).replace(LIST_MARKER, '').trim() === '' && CASUAL_OPENERS[opener[1]]) {
      return `${CASUAL_OPENERS[opener[1]]},${opener[2]}`
    }

    let ending = SENTENCE_END.exec(token)
    // 부호 없이 끝난 답의 마지막 낱말도 문장 끝으로 본다 (목록의 항목은 빼고)
    if (!ending && lastOfAnswer && /^[가-힣]+$/.test(token.trim()) && !LIST_MARKER.test(this.line)) {
      ending = [token, token.trim(), '', token.slice(token.trim().length)] as unknown as RegExpExecArray
    }
    if (!ending) return token

    const sentence = this.line
      .slice(this.sentenceStart, at + ending[1].length)
      .replace(LIST_MARKER, '')
      .trim()
    this.sentenceStart = at + token.length
    if (quoted) return token
    if (sentence.length >= 6 && this.options.isVerbatim?.(sentence)) return token

    // "비서(PotatoDesk)지." · "PotatoDesk야." — 괄호·영문·숫자 바로 뒤의 "지" · "야" 는 "~이지" · "~이야" 의 준말이다
    // ("가지" · "편지" · "분야" 같은 이름씨일 수 없다)
    if (/[)\]A-Za-z0-9][지야]$/.test(ending[1])) return `${ending[1].slice(0, -1)}예요${ending[2]}${ending[3]}`

    // 낱말 앞에 붙은 기호("**", "(")는 그대로 두고 한글 꼬리만 바꾼다
    const word = /[가-힣]+$/.exec(ending[1])?.[0] ?? ''
    const polite = politeEnding(word, { question: ending[2].includes('?'), previous })
    return polite === word ? token : ending[1].slice(0, ending[1].length - word.length) + polite + ending[2] + ending[3]
  }

  /** 그 자리가 따옴표나 백틱 안인가 (같은 줄에서 열리고 아직 닫히지 않았다) */
  private insideQuotes(before: string): boolean {
    const count = (pattern: RegExp): number => before.match(pattern)?.length ?? 0
    return (
      count(/"/g) % 2 === 1 ||
      count(/`/g) % 2 === 1 ||
      count(/“/g) > count(/”/g) ||
      // 작은따옴표는 낱말 앞에서 열릴 때만 센다 ("it's" 의 ' 는 아니다)
      count(/(?<![\p{L}\p{N}])'/gu) > count(/(?<=[\p{L}\p{N}.!?])'/gu)
    )
  }
}

/** 완성된 글 한 덩어리를 존댓말로 다듬는다. (스트림 없이 쓸 때) */
export function makePolite(text: string, options: PoliteStreamOptions = {}): string {
  const stream = new PoliteStream(options)
  return stream.push(text) + stream.flush()
}
