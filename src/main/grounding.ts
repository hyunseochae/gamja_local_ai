/**
 * 모델이 도구에 넣은 값이 "사용자가 채팅에서 실제로 한 말"에 있는지 본다.
 *
 * 작은 로컬 모델은 사용자가 말하지 않은 값을 그럴듯하게 채워 넣는다. 실측(qwen2.5:7b): 지역을 말하지 않고
 * "오늘 날씨 어때?" 라고 물으면 5번 중 5번 place 에 "서울" 을 넣어, 묻지도 않은 서울 날씨를 사용자의 날씨인 것처럼 답했다.
 * 프롬프트로 "말하지 않았으면 넣지 말라"고 해도 그랬으므로, 여기서 규칙으로 걸러 낸다.
 *
 * 같은 판별을 메일의 받는 사람에도 쓴다(approvalView.ts): 사용자가 대화에서 말한 적 없는 주소는 모델이 지어냈거나
 * 파일·검색 결과에 적혀 있던 것이므로, 승인 카드에서 따로 알려 준다.
 */
import type { ToolCall } from './guard'

const squash = (value: string): string => value.normalize('NFC').toLowerCase().replace(/\s+/g, '')

/** 값이 사용자의 말 어딘가에 그대로(띄어쓰기·대소문자 무시) 들어 있는가 */
export function saidByUser(value: string, said: readonly string[]): boolean {
  const needle = squash(value)
  return needle !== '' && said.some((text) => squash(text).includes(needle))
}

/** "서울특별시" → "서울", "해운대구" → "해운대": 사용자는 흔히 행정 구역 이름의 꼬리를 떼고 말한다 */
const PLACE_SUFFIX = /(특별자치도|특별자치시|특별시|광역시|시|도|군|구|읍|면|동)$/
/** 지역 이름이 아니라 "지금 있는 곳"을 가리키는 말. 감자는 사용자가 어디 있는지 모른다 */
const VAGUE_PLACES = new Set(['여기', '거기', '이곳', '그곳', '우리동네', '동네', '현재위치', '내위치', '지금위치', '근처', '주변', '집', '우리집', '회사', '밖', '바깥', '오늘', '내일'])

/**
 * 모델이 준 지역 이름을 사용자가 말한 것으로 볼 수 있는가.
 * 낱말 가운데 하나라도(꼬리를 뗀 꼴로) 사용자의 말에 있으면 된다: 사용자가 "분당 날씨" 라고 했는데
 * 모델이 "성남시 분당구" 로 풀어 쓴 것은 받아 준다.
 */
export function placeSaidByUser(place: string, said: readonly string[]): boolean {
  if (VAGUE_PLACES.has(squash(place))) return false
  return place
    .split(/[\s,·/]+/)
    .filter((word) => word !== '')
    .some((word) => {
      const stem = word.replace(PLACE_SUFFIX, '')
      return saidByUser([...stem].length >= 2 ? stem : word, said)
    })
}

const PLACE_KEYS = ['place', 'city', 'region', 'location', 'area']

const MAIL_TEXT_KEYS = ['subject', 'title', 'body', 'content', 'text', 'message']

/**
 * 메일 글에서 감자가 사용자를 부르는 호칭("대장님")으로 받는 사람을 부른 곳을 걷어 낸다.
 *
 * 시스템 프롬프트는 감자에게 사용자를 그 이름으로 부르라고 한다. 모델은 그 버릇을 메일에도 가져가서,
 * 다른 사람에게 가는 메일을 "안녕하세요, 대장님." 으로 시작한다 (실측 qwen2.5:7b: 20번 중 15번).
 * 프롬프트로 "메일 글에는 그 이름을 쓰지 마"라고 일러 보았으나 줄지 않았고 도구 호출만 줄어서(SPEC §7), 여기서 규칙으로 걷어 낸다.
 *
 * 부르는 말(인사말 뒤 · 문장 첫머리 · 문장 끝 · 편지 머리)만 걷어 낸다. "대장님이 부탁하신 자료" 처럼 문장 속에서
 * 가리키는 말은 뜻이 달라질 수 있어 그대로 두고, 승인 카드가 따로 알린다 (approvalView.ts).
 */
export function stripCallName(text: string, name: string): string {
  if (name.trim() === '' || !text.includes(name)) return text
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // 모델이 받는 사람의 주소에서 이름을 지어 호칭 앞에 붙이기도 한다: "PARK 대장님"
  const lead = '(?:[^\\s,，.!?]{1,20}[ \\t]+)?'
  return (
    text
      // 인사말 뒤에 붙여 부른 것: "안녕하세요, 대장님." → "안녕하세요."
      .replace(new RegExp(`(안녕하세요|안녕하십니까|안녕|감사합니다|고맙습니다|수고하세요|수고하셨습니다)[ \\t]*[,，]?[ \\t]*${lead}${n}(?=[ \\t]*(?:[.!?~…,，]|\\n|$))`, 'g'), '$1')
      // 편지 머리: "대장님께," 한 줄
      .replace(new RegExp(`(^|\\n)[ \\t]*${lead}${n}(?:께|에게)?[ \\t]*[,，.:!~]*[ \\t]*(?=\\n|$)`, 'g'), '$1')
      // 문장 첫머리에서 부른 것: "대장님, 내일은 …" → "내일은 …"
      .replace(new RegExp(`(^|[\\n.!?][ \\t]*)${n}[ \\t]*[,，!~.]+[ \\t]*`, 'g'), '$1')
      // 문장 끝에서 부른 것: "…부탁드립니다, 대장님." → "…부탁드립니다."
      .replace(new RegExp(`[ \\t]*[,，][ \\t]*${n}(?=[ \\t]*(?:[.!?~…]|\\n|$))`, 'g'), '')
      .replace(/^\n+/, '')
  )
}

export interface GroundingOptions {
  /** 감자가 사용자를 부르는 이름 ("대장님"). 주면 메일 글에서 그 호칭으로 부른 곳을 걷어 낸다 */
  callName?: string
}

/**
 * 도구 호출에서 사용자가 말하지 않은 값을 걷어 낸다.
 *  - get_weather 의 지역 이름: 걷어 내면 설정의 기본 지역이 쓰이고, 그것도 없으면 도구가 "어느 지역인지 물어보라"고 답한다.
 *  - send_email 의 제목 · 본문에서 사용자를 부르는 호칭 (사용자가 그 호칭을 직접 적어 달라고 한 것이 아니라면).
 */
export function groundToolCall(call: ToolCall, said: readonly string[], options: GroundingOptions = {}): ToolCall {
  if (call.name === 'send_email') {
    const name = options.callName ?? ''
    if (name === '' || saidByUser(name, said)) return call
    const args = { ...call.args }
    let changed = false
    for (const key of MAIL_TEXT_KEYS) {
      const value = args[key]
      if (typeof value !== 'string') continue
      const stripped = stripCallName(value, name)
      if (stripped !== value) {
        args[key] = stripped
        changed = true
      }
    }
    return changed ? { ...call, args } : call
  }
  if (call.name !== 'get_weather') return call
  const given = PLACE_KEYS.map((key) => call.args[key]).find((value) => typeof value === 'string' && value.trim() !== '') as string | undefined
  if (given === undefined || placeSaidByUser(given, said)) return call
  const args = { ...call.args }
  for (const key of PLACE_KEYS) delete args[key]
  return { ...call, args }
}
