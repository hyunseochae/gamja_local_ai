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

/**
 * 도구 호출에서 사용자가 말하지 않은 값을 걷어 낸다. 지금은 get_weather 의 지역 이름만 본다:
 * 걷어 내면 설정의 기본 지역이 쓰이고, 그것도 없으면 도구가 "어느 지역인지 물어보라"고 답한다.
 */
export function groundToolCall(call: ToolCall, said: readonly string[]): ToolCall {
  if (call.name !== 'get_weather') return call
  const given = PLACE_KEYS.map((key) => call.args[key]).find((value) => typeof value === 'string' && value.trim() !== '') as string | undefined
  if (given === undefined || placeSaidByUser(given, said)) return call
  const args = { ...call.args }
  for (const key of PLACE_KEYS) delete args[key]
  return { ...call, args }
}
