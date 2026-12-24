import { describe, expect, it } from 'vitest'
import { makePolite, politeEnding, PoliteStream } from '../src/main/politeness'

describe('반말 어미를 존댓말로', () => {
  it('"요" 만 붙이면 되는 어미', () => {
    expect(politeEnding('알았어')).toBe('알았어요')
    expect(politeEnding('필요해')).toBe('필요해요')
    expect(politeEnding('알려줘')).toBe('알려줘요')
    expect(politeEnding('해봐')).toBe('해봐요')
    expect(politeEnding('대화할게')).toBe('대화할게요')
    expect(politeEnding('시작할까')).toBe('시작할까요')
    expect(politeEnding('좋아')).toBe('좋아요')
    expect(politeEnding('그래')).toBe('그래요')
    expect(politeEnding('있지')).toBe('있지요')
    expect(politeEnding('했네')).toBe('했네요')
    expect(politeEnding('있는데')).toBe('있는데요')
  })

  it('어미를 바꿔야 하는 말', () => {
    expect(politeEnding('감자야')).toBe('감자예요')
    expect(politeEnding('학생이야')).toBe('학생이에요')
    expect(politeEnding('거야')).toBe('거예요')
    expect(politeEnding('아니야')).toBe('아니에요')
    expect(politeEnding('많으셨다')).toBe('많으셨어요')
    expect(politeEnding('있다')).toBe('있어요')
    expect(politeEnding('없다')).toBe('없어요')
    expect(politeEnding('정리한다')).toBe('정리해요')
    expect(politeEnding('바란다')).toBe('바라요')
    expect(politeEnding('해본다')).toBe('해봐요')
    expect(politeEnding('파일이다')).toBe('파일이에요')
    expect(politeEnding('그렇구나')).toBe('그렇군요')
    expect(politeEnding('응')).toBe('네')
    expect(politeEnding('마', { previous: '하지' })).toBe('마세요')
  })

  it('물음표가 있을 때만 바꾸는 말', () => {
    expect(politeEnding('처리하셨나', { question: true })).toBe('처리하셨나요')
    expect(politeEnding('했니', { question: true })).toBe('했나요')
    expect(politeEnding('파일인가', { question: true })).toBe('파일인가요')
    expect(politeEnding('하나')).toBe('하나')
    expect(politeEnding('누군가')).toBe('누군가')
  })

  it('이미 존댓말이거나 부르는 말이면 그대로 둔다', () => {
    for (const word of ['했어요', '있습니다', '할까요', '주세요', '그렇죠', '현서님', '네', '예']) expect(politeEnding(word)).toBe(word)
  })

  it('어미처럼 보이는 명사는 건드리지 않는다', () => {
    for (const word of ['이해', '올해', '분야', '아래', '노래', '이렇게', '까지', '이미지', '페이지', '가운데', '폴더', '바다', '판다']) {
      expect(politeEnding(word)).toBe(word)
    }
  })
})

describe('답 전체 다듬기', () => {
  it('문장 끝의 반말만 바꾸고 나머지는 한 글자도 바꾸지 않는다', () => {
    expect(makePolite('알았어. 친근하게 대화할게. 어디부터 시작할까?')).toBe('알았어요. 친근하게 대화할게요. 어디부터 시작할까요?')
    expect(makePolite('현서님, 오늘 하루 고생 많으셨다. 오늘 어떤 일을 처리하셨나?')).toBe('현서님, 오늘 하루 고생 많으셨어요. 오늘 어떤 일을 처리하셨나요?')
    expect(makePolite('좋아, 폴더를 모두 만들었습니다.')).toBe('좋아요, 폴더를 모두 만들었습니다.')
    expect(makePolite('그건 하지 마!')).toBe('그건 하지 마세요!')
    expect(makePolite('**알았어.**')).toBe('**알았어요.**')
  })

  it('이미 존댓말인 답은 그대로다', () => {
    const answer =
      '안녕하세요, 현서님! 다운로드 폴더에는 다음 파일이 있습니다:\n\n- 회의록_12월.txt (2.1KB, 오늘 14:02)\n- 사진 폴더\n- 편지\n\n모두 3개예요. 무엇을 먼저 볼까요?'
    expect(makePolite(answer)).toBe(answer)
  })

  it('문장 부호 없이 끝난 목록 항목·파일 이름은 건드리지 않는다', () => {
    const answer = '찾은 파일입니다.\n- 편지\n- 한국어.pdf\n- 내 노래\n1. 메모지'
    expect(makePolite(answer)).toBe(answer)
  })

  it('부호 없이 끝난 답의 마지막 말은 문장 끝으로 본다', () => {
    expect(makePolite('다운로드 폴더를 확인해볼게')).toBe('다운로드 폴더를 확인해볼게요')
    expect(makePolite('찾은 파일:\n- 내 편지\n- 한국어')).toBe('찾은 파일:\n- 내 편지\n- 한국어')
  })

  it('따옴표 · 백틱 · 코드 블록 · 인용 · 표 안의 글은 그대로 둔다', () => {
    for (const answer of [
      '메모에 "내일 다시 할게." 라고 적어 두었습니다.',
      "메모에 '내일 다시 할게.' 라고 적어 두었습니다.",
      '파일 이름은 `알았어.` 입니다.',
      '```\n내일 다시 할게.\n```\n저장했어요.',
      '> 오늘은 비가 왔다.\n\n이렇게 적혀 있어요.',
      '| 메모 | 내일 한다. |'
    ]) {
      expect(makePolite(answer)).toBe(answer)
    }
  })

  it('도구 결과를 그대로 옮긴 문장은 그대로 둔다', () => {
    const file = '오늘은 비가 왔다.\n내일 다시 한다.'
    const isVerbatim = (sentence: string): boolean => file.includes(sentence)
    expect(makePolite('- 오늘은 비가 왔다.\n- 내일 다시 한다.\n이렇게 적혀 있어.', { isVerbatim })).toBe(
      '- 오늘은 비가 왔다.\n- 내일 다시 한다.\n이렇게 적혀 있어요.'
    )
  })
})

describe('스트리밍', () => {
  /** 한 글자씩 흘려 넣어도 한꺼번에 넣은 것과 결과가 같다 */
  const streamed = (text: string, size: number): string => {
    const stream = new PoliteStream()
    let out = ''
    for (let index = 0; index < text.length; index += size) out += stream.push(text.slice(index, index + size))
    return out + stream.flush()
  }

  it('조각이 어떻게 나뉘어 와도 결과가 같다', () => {
    const answer = '알았어. 이제 정리할게!\n\n- 사진 폴더\n- report.pdf\n\n```\nrm 은 안 써.\n```\n더 궁금한 게 있으면 알려줘.'
    const whole = makePolite(answer)
    expect(whole).toBe('알았어요. 이제 정리할게요!\n\n- 사진 폴더\n- report.pdf\n\n```\nrm 은 안 써.\n```\n더 궁금한 게 있으면 알려줘요.')
    for (const size of [1, 2, 3, 5, 8, 13]) expect(streamed(answer, size)).toBe(whole)
  })

  it('쓰고 있는 낱말만 붙들고 나머지는 바로 내보낸다', () => {
    const stream = new PoliteStream()
    expect(stream.push('다운로드 폴더를 확인')).toBe('다운로드 폴더를 ')
    expect(stream.push('해볼게.')).toBe('')
    expect(stream.push(' 잠시만')).toBe('확인해볼게요. ')
    expect(stream.flush()).toBe('잠시만')
  })

  it('띄어 쓰지 않는 긴 글은 붙들지 않는다', () => {
    const stream = new PoliteStream()
    const long = '가'.repeat(60)
    expect(stream.push(long)).toBe(long)
  })
})

describe('Gemma 4 가 실제로 쓴 반말 (2026-12-24 측정)', () => {
  it('"안녕, …" · "~(영문)지." · "못 써." · "어려워." 를 존댓말로 바꾼다', () => {
    expect(makePolite('안녕, 테스터님. 나는 감자야. 테스터님의 PC에서 파일이랑 폴더를 대신 살펴보고 정리해 주는 데스크톱 비서(PotatoDesk)지.\n하지만 나는 항상 존댓말로 대답해야 해. 미안하지만 반말은 못 써. 😊')).toBe(
      '안녕하세요, 테스터님. 나는 감자예요. 테스터님의 PC에서 파일이랑 폴더를 대신 살펴보고 정리해 주는 데스크톱 비서(PotatoDesk)예요.\n하지만 나는 항상 존댓말로 대답해야 해요. 미안하지만 반말은 못 써요. 😊'
    )
    expect(makePolite('반말로 대답하기는 어려워. 이해해 주면 고마워.')).toBe('반말로 대답하기는 어려워요. 이해해 주면 고마워요.')
    expect(makePolite('나는 AI지. 이건 PDF지?')).toBe('나는 AI예요. 이건 PDF예요?')
    expect(makePolite('정리해 주는 데스크톱 비서 PotatoDesk야.')).toBe('정리해 주는 데스크톱 비서 PotatoDesk예요.')
  })

  it('"지" · "워" · "써" 로 끝나는 이름씨는 건드리지 않는다', () => {
    for (const text of ['정리 기준은 세 가지.', '받은 것은 편지.', '가장 높은 것은 남산타워.', '필요한 것은 파워.', '이름은 "어려워.txt" 입니다.']) {
      expect(makePolite(text), text).toBe(text)
    }
  })
})
