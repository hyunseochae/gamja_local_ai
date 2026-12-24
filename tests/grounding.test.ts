import { describe, expect, it } from 'vitest'
import { extractInlineToolCalls } from '../src/main/agent'
import { buildApprovalRequest } from '../src/main/approvalView'
import { groundToolCall, placeSaidByUser, saidByUser } from '../src/main/grounding'

describe('사용자가 실제로 한 말인가', () => {
  it('띄어쓰기와 대소문자를 가리지 않고 찾는다', () => {
    expect(saidByUser('kim@example.com', ['Kim@Example.com 으로 보내줘'])).toBe(true)
    expect(saidByUser('해운대구', ['부산 해운대 구 날씨'])).toBe(true)
    expect(saidByUser('kim@example.com', ['김 대리한테 메일 보내줘'])).toBe(false)
    expect(saidByUser('', ['아무 말'])).toBe(false)
    expect(saidByUser('서울', [])).toBe(false)
  })

  it('지역: 사용자가 말한 이름이면 받고, 말하지 않은 이름은 받지 않는다', () => {
    expect(placeSaidByUser('서울', ['서울 날씨 어때?'])).toBe(true)
    expect(placeSaidByUser('서울', ['오늘 날씨 어때?'])).toBe(false)
    // 행정 구역의 꼬리를 떼고 말한 것, 모델이 상위 지역을 덧붙인 것은 받는다
    expect(placeSaidByUser('서울특별시', ['서울 날씨'])).toBe(true)
    expect(placeSaidByUser('해운대구', ['해운대 날씨 알려줘'])).toBe(true)
    expect(placeSaidByUser('성남시 분당구', ['분당은 비 와?'])).toBe(true)
    expect(placeSaidByUser('부산', ['내일 부산에 비 와?'])).toBe(true)
    // 앞선 대화에서 말한 지역도 된다
    expect(placeSaidByUser('제주', ['제주도 여행 갈 건데', '거기 날씨는 어때?'])).toBe(true)
    // "여기" 는 지역 이름이 아니다
    expect(placeSaidByUser('여기', ['여기 날씨 어때?'])).toBe(false)
    expect(placeSaidByUser('우리 동네', ['우리 동네 날씨'])).toBe(false)
    expect(placeSaidByUser('중구', ['중구 날씨'])).toBe(true)
    expect(placeSaidByUser('중구', ['중요한 날씨'])).toBe(false)
  })

  it('get_weather: 말하지 않은 지역은 걷어 내고, 다른 도구와 말한 지역은 그대로 둔다', () => {
    expect(groundToolCall({ name: 'get_weather', args: { place: '서울', days: 2 } }, ['오늘 날씨 어때?'])).toEqual({ name: 'get_weather', args: { days: 2 } })
    expect(groundToolCall({ name: 'get_weather', args: { city: '서울' } }, ['날씨'])).toEqual({ name: 'get_weather', args: {} })
    const said = { name: 'get_weather', args: { place: '서울', days: 2 } }
    expect(groundToolCall(said, ['서울 날씨 어때?'])).toBe(said)
    const none = { name: 'get_weather', args: {} }
    expect(groundToolCall(none, ['날씨'])).toBe(none)
    const other = { name: 'web_search', args: { query: '서울 맛집', place: '서울' } }
    expect(groundToolCall(other, ['맛집 찾아줘'])).toBe(other)
  })
})

describe('메일 승인 카드: 말한 적 없는 주소를 알린다', () => {
  const args = { from: 'me@example.com', to: ['kim@example.com', 'stranger@evil.example'], subject: '안녕', body: '내용' }
  const warnings = (said?: string[]): string[] =>
    buildApprovalRequest('r', 'c', 'send_email', args, 'C:\\Users\\me', said).details.flatMap((detail) => (detail.kind === 'warning' ? [detail.value] : []))

  it('사용자가 채팅에서 말한 주소가 아니면 그 주소를 짚어 경고한다', () => {
    const shown = warnings(['kim@example.com 에게 안부 메일 보내줘'])
    expect(shown.some((text) => text.includes('stranger@evil.example') && text.includes('알려 준 적이 없는'))).toBe(true)
    expect(shown.some((text) => text.includes('kim@example.com'))).toBe(false)
  })

  it('둘 다 말한 주소면 그 경고는 없다', () => {
    expect(warnings(['kim@example.com 이랑 stranger@evil.example 에게 보내줘']).some((text) => text.includes('알려 준 적이 없는'))).toBe(false)
  })
})

describe('본문에 적힌 도구 호출', () => {
  it('태그로 감싼 호출을 읽고, 그 글은 걷어 낸다', () => {
    const found = extractInlineToolCalls('확인해 볼게요.\n<tool_call>\n{"name": "get_weather", "arguments": {"place": "부산"}}\n</tool_call>')
    expect(found.calls).toEqual([{ name: 'get_weather', arguments: { place: '부산' } }])
    expect(found.rest).toBe('확인해 볼게요.')
  })

  it('여는 태그 자리에 엉뚱한 낱말이 나와도 읽는다 (qwen2.5:7b 의 실제 출력)', () => {
    const found = extractInlineToolCalls('portlet\n{"name": "get_weather", "arguments": {"place": "부산", "days": 1}}\n</tool_call>')
    expect(found.calls).toEqual([{ name: 'get_weather', arguments: { place: '부산', days: 1 } }])
    expect(found.rest).toBe('')
  })

  it('여러 개와 앞뒤의 글', () => {
    const found = extractInlineToolCalls(
      '먼저 찾아볼게요.\nxx\n{"name": "web_search", "arguments": {"query": "{감자} 가격"}}</tool_call>\n<tool_call>{"name": "list_directory", "arguments": {"path": "C:\\\\a"}}</tool_call>\n끝.'
    )
    expect(found.calls).toEqual([
      { name: 'web_search', arguments: { query: '{감자} 가격' } },
      { name: 'list_directory', arguments: { path: 'C:\\a' } }
    ])
    expect(found.rest).toBe('먼저 찾아볼게요.\n\n끝.')
  })

  it('호출이 아닌 글은 그대로 둔다', () => {
    for (const text of ['그냥 답입니다.', '{"name": "x", "arguments": {}}', '설정은 {"a": 1} 입니다.</tool_call>', '<tool_call>깨진 { json</tool_call>', '</tool_call>', '{"arguments": {}}</tool_call>']) {
      const found = extractInlineToolCalls(text)
      expect(found.calls, text).toEqual([])
      expect(found.rest, text).toBe(text)
    }
  })
})
