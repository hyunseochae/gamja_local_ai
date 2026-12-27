/**
 * 답 속의 링크 열기 (links.ts) — 어떤 주소를 바로 열고, 어떤 주소는 확인을 받고, 어떤 주소는 열지 않는가.
 */
import { describe, expect, it } from 'vitest'
import { LinkBook, parseLink } from '../src/main/links'

const NAMU = 'https://namu.wiki/w/%EA%B0%90%EC%9E%90'
const LONG = `https://shop.example.com/products/${'a'.repeat(200)}?ref=search`
/** webSearch 가 모델에게 보여 주는 꼴: 한글을 되돌리고, 150자를 넘으면 자르고 … 를 붙인다 */
const shown = (url: string): string => {
  const text = decodeURI(url)
  return text.length > 150 ? `${text.slice(0, 149)}…` : text
}
const book = (...urls: string[]): LinkBook => {
  const links = new LinkBook()
  links.remember(urls.map((url) => ({ url, shown: shown(url) })))
  return links
}

describe('열 수 있는 주소', () => {
  it('http · https 주소만 받는다', () => {
    expect(parseLink('https://example.com/a?b=1')).toBeInstanceOf(URL)
    expect(parseLink('  http://example.com  ')).toBeInstanceOf(URL)
    for (const bad of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'smb://server/share',
      'mailto:someone@example.com',
      'ms-msdt:/id PCWDiagnostic',
      'vscode://file/etc/passwd',
      'data:text/html,<script>1</script>',
      '//example.com',
      'example.com',
      '',
      `https://example.com/${'a'.repeat(2000)}`,
      'https://example.com/\nhttps://evil.example',
      42,
      null
    ]) {
      expect(typeof parseLink(bad), String(bad).slice(0, 40)).toBe('string')
    }
  })

  it('계정 정보가 들어 있는 주소는 열지 않는다 (보이는 곳과 가는 곳이 달라진다)', () => {
    expect(parseLink('https://naver.com@evil.example/login')).toContain('계정 정보')
    expect(parseLink('https://user:pass@example.com/')).toContain('계정 정보')
  })
})

describe('검색 결과에 있던 주소는 바로 연다', () => {
  it('모델이 한글로 풀어 쓴 주소도 원래 주소로 연다', () => {
    const links = book(NAMU, 'https://example.org/potato?a=1&b=2')
    expect(links.resolve(NAMU)).toEqual({ kind: 'open', url: NAMU })
    expect(links.resolve('https://namu.wiki/w/감자')).toEqual({ kind: 'open', url: NAMU })
    expect(links.resolve('https://namu.wiki/w/감자/')).toEqual({ kind: 'open', url: NAMU })
    expect(links.resolve('https://example.org/potato?a=1&b=2')).toEqual({ kind: 'open', url: 'https://example.org/potato?a=1&b=2' })
  })

  it('주소 뒤에 조사가 붙어 함께 링크가 됐으면 조사를 뗀 원래 주소를 연다', () => {
    const links = book(NAMU)
    expect(links.resolve('https://namu.wiki/w/감자에서')).toEqual({ kind: 'open', url: NAMU })
    // 조사가 아닌 것이 붙었으면 다른 주소다
    expect(links.resolve('https://namu.wiki/w/감자?next=https://evil.example').kind).toBe('confirm')
    expect(links.resolve('https://namu.wiki/w/감자/../../admin').kind).toBe('confirm')
  })

  it('길어서 잘린 채 모델에게 보였던 주소는 잘리기 전의 주소로 연다', () => {
    const links = book(LONG)
    expect(shown(LONG).endsWith('…')).toBe(true)
    expect(links.resolve(shown(LONG))).toEqual({ kind: 'open', url: LONG })
    // 모델이 말줄임표를 빼거나 점 셋으로 바꿔 적어도
    expect(links.resolve(shown(LONG).slice(0, -1))).toEqual({ kind: 'open', url: LONG })
    expect(links.resolve(`${shown(LONG).slice(0, -1)}...`)).toEqual({ kind: 'open', url: LONG })
  })

  it('오래된 주소부터 잊는다 (끝없이 쌓이지 않는다)', () => {
    const links = new LinkBook()
    const urls = Array.from({ length: 450 }, (_, index) => `https://example.com/page/${index}`)
    links.remember(urls.map((url) => ({ url, shown: url })))
    expect(links.resolve(urls[0]).kind).toBe('confirm')
    expect(links.resolve(urls[449]).kind).toBe('open')
  })

  it('검색 결과가 웹 주소가 아니면 기억하지 않는다', () => {
    const links = new LinkBook()
    links.remember([{ url: 'file:///etc/passwd', shown: 'file:///etc/passwd' }])
    expect(links.resolve('file:///etc/passwd').kind).toBe('refuse')
  })
})

describe('그 밖의 주소', () => {
  it('사용자가 직접 적은 주소는 바로 연다', () => {
    const links = book()
    const said = ['https://example.com/docs/guide 이 주소 다시 적어줘']
    expect(links.resolve('https://example.com/docs/guide', said)).toEqual({ kind: 'open', url: 'https://example.com/docs/guide' })
    expect(links.resolve('https://example.com/docs/guide/', said).kind).toBe('open')
    // 사용자가 적은 주소에 무언가를 덧붙인 것은 다른 주소다
    expect(links.resolve('https://example.com/docs/guide/secrets?d=1', said).kind).toBe('confirm')
  })

  it('어디서 온 주소인지 알 수 없으면 주소 전체를 돌려주고 확인을 받게 한다', () => {
    const links = book(NAMU)
    expect(links.resolve('https://evil.example/collect?d=회의록+내용')).toEqual({
      kind: 'confirm',
      url: 'https://evil.example/collect?d=%ED%9A%8C%EC%9D%98%EB%A1%9D+%EB%82%B4%EC%9A%A9',
      host: 'evil.example'
    })
    // 같은 사이트라도 검색 결과에 없던 쪽이면 확인을 받는다
    expect(links.resolve('https://namu.wiki/w/고구마').kind).toBe('confirm')
  })

  it('웹 주소가 아니면 확인을 받아도 열지 않는다', () => {
    expect(book().resolve('file:///Users/me/secret.txt')).toEqual({ kind: 'refuse', reason: '웹 주소(http · https)만 열 수 있어요.' })
  })
})
