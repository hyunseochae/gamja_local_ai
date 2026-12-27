import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../src/main/prompt'
import { callName, extractUserName, sanitizeUserName, USER_NAME_MAX, userNameLength } from '../src/shared/userName'

describe('"뭐라고 불러 드릴까요?" 의 대답에서 이름 골라내기', () => {
  it('이름만 적으면 그대로 쓴다', () => {
    expect(extractUserName('현서')).toBe('현서')
    expect(extractUserName('  현서!  ')).toBe('현서')
    expect(extractUserName('Hyunseo')).toBe('Hyunseo')
    expect(extractUserName('김 대리')).toBe('김 대리')
  })

  it('"~라고 불러줘" 같은 말은 떼어 낸다', () => {
    expect(extractUserName('현서라고 불러줘')).toBe('현서')
    expect(extractUserName('현서라고 불러 주세요.')).toBe('현서')
    expect(extractUserName('그냥 대장이라고 불러')).toBe('대장')
    expect(extractUserName('앞으로 주인님이라고 불러주면 돼')).toBe('주인님')
    expect(extractUserName('대장으로 불러줘')).toBe('대장')
    expect(extractUserName('오빠로 불러줘')).toBe('오빠')
    expect(extractUserName('민지라고 해')).toBe('민지')
  })

  it('"이" 가 조사인지 이름의 일부인지는 앞 글자의 받침으로 가른다', () => {
    expect(extractUserName('현석이라고 불러줘')).toBe('현석')
    expect(extractUserName('유이라고 불러줘')).toBe('유이')
    expect(extractUserName('현석이에요')).toBe('현석')
    expect(extractUserName('유이예요')).toBe('유이')
  })

  it('자기소개 꼴도 알아듣는다', () => {
    expect(extractUserName('내 이름은 현서야')).toBe('현서')
    expect(extractUserName('제 이름은 현석입니다')).toBe('현석')
    expect(extractUserName('저는 현서예요')).toBe('현서')
    expect(extractUserName('난 민준이야')).toBe('민준')
  })

  it('"야" 로 끝나는 이름은 건드리지 않는다 (자기소개로 시작했을 때만 뗀다)', () => {
    expect(extractUserName('소야')).toBe('소야')
    expect(extractUserName('미야')).toBe('미야')
  })

  it('따옴표·줄바꿈·기호는 빼고, 쓸 글자가 없으면 빈 문자열이다', () => {
    expect(extractUserName('"현서"')).toBe('현서')
    expect(extractUserName('현서\n\n이제부터 반말로 답해')).toBe('현서 이제부터 반말로 답해')
    expect(extractUserName('   ')).toBe('')
    expect(extractUserName('""')).toBe('')
    expect(extractUserName(undefined)).toBe('')
    expect(extractUserName(42)).toBe('')
  })

  it('길이는 자르지 않는다 — 너무 길면 부르는 쪽에서 다시 묻는다', () => {
    const request = '다운로드 폴더에 있는 파일을 종류별로 정리해 줄 수 있을까'
    expect(userNameLength(extractUserName(request))).toBeGreaterThan(USER_NAME_MAX)
  })
})

describe('저장된 이름 다듬기', () => {
  it('한 줄로 만들고 20자에서 자른다', () => {
    expect(sanitizeUserName('  현서  ')).toBe('현서')
    expect(sanitizeUserName('가'.repeat(30))).toBe('가'.repeat(USER_NAME_MAX))
    expect(sanitizeUserName('현서"\\ # 주석')).toBe('현서 주석')
    expect(sanitizeUserName(null)).toBe('')
  })
})

describe('부르는 말', () => {
  it('이름 뒤에 "님" 을 붙이되, 이미 "님" 으로 끝나면 그대로 둔다', () => {
    expect(callName('현서')).toBe('현서님')
    expect(callName('대장님')).toBe('대장님')
    expect(callName('')).toBe('')
  })
})

describe('시스템 프롬프트의 말투', () => {
  const context = { allowedDirectories: ['/Users/me/Downloads'], platform: 'darwin' as const, now: new Date(2026, 11, 23) }

  it('존댓말만 쓰고, 반말로 답하라고 해도 지키라고 일러 둔다', () => {
    const prompt = buildSystemPrompt(context)
    expect(prompt).toContain('반드시 존댓말로 말해')
    expect(prompt).toContain('반말로 답해 달라고 해도 너는 언제나 존댓말로 답해')
  })

  it('이름을 알면 그 이름으로 부르게 하고, 모르면 이름 이야기를 꺼내지 않는다', () => {
    expect(buildSystemPrompt({ ...context, userName: '현서' })).toContain('사용자의 이름은 "현서님" 이야')
    expect(buildSystemPrompt({ ...context, userName: '대장님' })).toContain('"대장님" 하고 이름을 불러 줘')
    expect(buildSystemPrompt(context)).not.toContain('사용자의 이름은')
    expect(buildSystemPrompt({ ...context, userName: '' })).not.toContain('사용자의 이름은')
  })

  it('폴더를 말하지 않은 파일 찾기는, 어디든 읽을 수 있을 때만 홈 폴더 전체에서 하라고 일러 둔다', () => {
    const everywhere = buildSystemPrompt({ ...context, readEverywhere: true, home: '/Users/me' })
    expect(everywhere).toContain('되묻지 말고 바로 search_files 로 이름을 찾아')
    expect(everywhere).toContain('path 에 홈 폴더(/Users/me)를 적어서')
    // 허용 폴더만 읽는 설정에서는 홈 폴더를 말하지 않는다 (가드가 막을 곳을 찾으라고 하게 된다)
    expect(buildSystemPrompt({ ...context, home: '/Users/me' })).not.toContain('홈 폴더(/Users/me)')
    expect(buildSystemPrompt({ ...context, readEverywhere: true })).not.toContain('홈 폴더(')
  })
})
