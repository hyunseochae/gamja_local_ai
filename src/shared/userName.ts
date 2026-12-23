/** 감자가 사용자를 부르는 이름. Main(저장 · 시스템 프롬프트)과 Renderer(인사말)가 함께 쓴다. */

/** 이름의 최대 길이(글자) */
export const USER_NAME_MAX = 20

/** 글자 수 (이모지·한자도 한 글자로 센다) */
export function userNameLength(name: string): number {
  return Array.from(name).length
}

/**
 * 한 줄로 만들고, 따옴표·역슬래시·괄호 같은 기호를 뺀다.
 * (config.yaml 에 큰따옴표 문자열 한 줄로 들어가고, 시스템 프롬프트에도 그대로 실린다)
 */
function clean(value: string): string {
  return value
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/["'`\\“”‘’<>{}[\]#]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 저장된 값을 읽을 때: 다듬고, 너무 길면 20자에서 자른다. */
export function sanitizeUserName(value: unknown): string {
  if (typeof value !== 'string') return ''
  return Array.from(clean(value)).slice(0, USER_NAME_MAX).join('').trim()
}

/** 한글 음절에 받침이 있는가 */
function hasBatchim(char: string | undefined): boolean {
  if (!char) return false
  const code = char.charCodeAt(0)
  return code >= 0xac00 && code <= 0xd7a3 && (code - 0xac00) % 28 !== 0
}

/** "불러" 뒤에 붙는 말: 줘 · 주세요 · 주면 돼 … */
const REQUEST_TAIL = '(?:줘요?|주세요|주라|줄래요?|주시?면\\s*(?:돼요?|됩니다|좋겠어요?)|돼요?|됩니다|요)?'
/** "~(이)라고 불러 줘", "~(이)라고 해" */
const CALLED = new RegExp(`\\s*(이?라고)\\s*(?:불러|부르면|부르세요|해)\\s*${REQUEST_TAIL}$`)
/** "~(으)로 불러 주세요" */
const CALLED_AS = new RegExp(`\\s*(으?로)\\s*(?:불러|부르면|부르세요)\\s*${REQUEST_TAIL}$`)
/** "내 이름은 ~", "저는 ~" 의 앞부분 */
const I_AM = /^(?:(?:내|제|나의|저의)\s*이름은|나는|난|저는|전)\s+/
/** 이름 앞에 덧붙는 말 */
const FILLER = /^(?:그냥|앞으로는?|이제부터|이제)\s+/
/** 자기소개의 끝. 존댓말 꼴("~입니다", "~예요")은 이름일 리가 없으므로 언제나 떼고, 반말 꼴("~야")은 "내 이름은" 으로 시작했을 때만 뗀다. */
const POLITE_END = /\s*(이에요|예요|입니다)$/
const CASUAL_END = /\s*(이야|야)$/

/** 이름 뒤에 붙은 조사 "이" · "으" 를 가른다: 앞 글자에 받침이 있을 때만 조사다 ("현석이라고" → 현석, "유이라고" → 유이). */
function dropParticle(name: string, particle: string, joiner: '이' | '으'): string {
  return particle.startsWith(joiner) && !hasBatchim(name.at(-1)) ? name + joiner : name
}

/**
 * "뭐라고 불러 드릴까요?" 에 사용자가 한 대답에서 이름만 골라낸다.
 *   "현서" → 현서 · "현서라고 불러줘" → 현서 · "현석이라고 불러 주세요" → 현석 · "내 이름은 현서야" → 현서
 * 알아볼 수 없는 꼴이면 다듬기만 해서 그대로 이름으로 쓴다. 길이는 자르지 않는다 (너무 길면 부르는 쪽에서 다시 묻는다).
 */
export function extractUserName(answer: unknown): string {
  if (typeof answer !== 'string') return ''
  let text = clean(answer)
    .replace(/[.!?~…,。\s]+$/, '')
    .trim()

  const called = CALLED.exec(text)
  const calledAs = called ? null : CALLED_AS.exec(text)
  if (called) text = dropParticle(text.slice(0, called.index), called[1], '이')
  else if (calledAs) text = dropParticle(text.slice(0, calledAs.index), calledAs[1], '으')

  const introduced = I_AM.test(text)
  text = text.replace(I_AM, '').replace(FILLER, '')
  if (!called && !calledAs) {
    const polite = POLITE_END.exec(text)
    if (polite && polite.index > 0) {
      // "현석이에요" 의 "이" 는 떼고, "유이예요" 의 "이" 는 이름이다 ("예요" 는 받침 없는 말 뒤에만 온다)
      text = text.slice(0, polite.index)
    } else if (introduced) {
      const casual = CASUAL_END.exec(text)
      if (casual && casual.index > 0) text = dropParticle(text.slice(0, casual.index), casual[1], '이')
    }
  }
  return clean(text)
}

/** 감자가 실제로 부르는 말: 이름 뒤에 "님" 을 붙인다. 이미 "님" 으로 끝나면 그대로 ("대장님" → "대장님"). */
export function callName(name: string): string {
  if (name === '') return ''
  return name.endsWith('님') ? name : `${name}님`
}
