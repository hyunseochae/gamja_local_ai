/**
 * 답 속의 링크 열기 — 사용자가 채팅의 링크를 눌렀을 때, 그 주소를 기본 브라우저로 열어도 되는지 가린다.
 *
 * 주소를 여는 것은 감자(모델)가 아니라 사용자의 클릭이고, 페이지를 불러오는 것은 브라우저다.
 * 그래도 답 속의 주소는 모델이 쓴 글이라 그대로 믿지 않는다 (읽은 파일의 내용을 주소에 실어 내보내게 속을 수 있다):
 *  - http · https 만 연다. file: · smb: 처럼 이 PC 나 다른 앱을 건드리는 주소는 열지 않는다.
 *  - 검색 결과에 실제로 있던 주소와 사용자가 직접 적은 주소는 누르면 바로 연다.
 *  - 그 밖의 주소(모델이 지어냈거나, 읽은 파일에서 가져왔거나, 무언가를 덧붙인 주소)는 전체 주소를 보여 주고 한 번 더 확인을 받는다.
 *
 * Electron 에 의존하지 않는다 (테스트 가능). 실제로 여는 일(shell.openExternal)은 index.ts 가 한다.
 */

export type LinkVerdict =
  /** 바로 열어도 된다. url 은 실제로 열 주소 (검색 결과의 원래 주소) */
  | { kind: 'open'; url: string }
  /** 어디서 온 주소인지 알 수 없다: 주소를 보여 주고 확인을 받는다 */
  | { kind: 'confirm'; url: string; host: string }
  | { kind: 'refuse'; reason: string }

/** 검색 결과 한 건의 주소: 진짜 주소와, 모델에게 보여 준 꼴(한글을 되돌리고 길면 자른 것) */
export interface KnownLink {
  url: string
  shown: string
}

const MAX_LENGTH = 2000
const MAX_KNOWN = 400

/** 열 수 있는 웹 주소인지 확인한다. 아니면 까닭을 돌려준다. */
export function parseLink(input: unknown): URL | string {
  if (typeof input !== 'string') return '주소가 올바르지 않아요.'
  const text = input.trim()
  if (text === '' || text.length > MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(text)) return '주소가 올바르지 않아요.'
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return '주소가 올바르지 않아요.'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '웹 주소(http · https)만 열 수 있어요.'
  if (url.username !== '' || url.password !== '') return '계정 정보가 들어 있는 주소는 열지 않아요.'
  if (url.hostname === '') return '주소가 올바르지 않아요.'
  return url
}

/** 견주기 위한 꼴: %EC… 를 한글로 되돌리고 끝의 / 를 뗀다 */
function keyOf(href: string): string {
  let text = href
  try {
    text = decodeURI(href)
  } catch {
    // 되돌릴 수 없는 주소는 그대로 견준다
  }
  return text.replace(/\/+$/, '')
}

/** 주소 글자를 정규화해서 견주는 꼴로 바꾼다 (주소로 읽히지 않으면 글자 그대로) */
function keyOfText(text: string): string {
  try {
    return keyOf(new URL(text.trim()).href)
  } catch {
    return keyOf(text.trim())
  }
}

/** 잘린 주소의 앞부분: 끝의 말줄임표와 / 를 뗀다 */
const headOf = (key: string): string => key.replace(/(…|\.{3})$/, '').replace(/\/+$/, '')

/** 이번 실행에서 검색 결과로 나온 주소들을 기억해 두고, 눌린 링크가 거기서 온 것인지 가린다 */
export class LinkBook {
  /** 견주는 꼴 → 진짜 주소 */
  private readonly known = new Map<string, string>()
  /** 길어서 잘린 채 모델에게 보인 주소: 잘린 앞부분 → 진짜 주소 */
  private readonly clipped = new Map<string, string>()

  /** 검색 결과에 있던 주소들을 기억한다 */
  remember(links: readonly KnownLink[]): void {
    for (const link of links) {
      if (typeof parseLink(link.url) === 'string') continue
      this.known.delete(keyOfText(link.url))
      this.known.set(keyOfText(link.url), link.url)
      if (/…$/.test(link.shown)) this.clipped.set(headOf(keyOfText(link.shown)), link.url)
    }
    for (const book of [this.known, this.clipped]) {
      while (book.size > MAX_KNOWN) book.delete(book.keys().next().value as string)
    }
  }

  /**
   * 눌린 링크를 어떻게 할지 정한다.
   * @param said 사용자가 이 대화에서 직접 한 말 (거기 적힌 주소는 사용자가 아는 주소다)
   */
  resolve(input: unknown, said: readonly string[] = []): LinkVerdict {
    const parsed = parseLink(input)
    if (typeof parsed === 'string') return { kind: 'refuse', reason: parsed }
    const key = keyOf(parsed.href)

    // 1) 검색 결과에 있던 주소 그대로
    const exact = this.known.get(key)
    if (exact !== undefined) return { kind: 'open', url: exact }
    // 2) 주소 바로 뒤에 조사가 붙어 함께 링크가 된 것 ("https://…/abc에서") — 조사를 뗀 원래 주소를 연다
    for (const [knownKey, url] of this.known) {
      if (key.startsWith(knownKey) && /^[가-힣]{1,6}$/.test(key.slice(knownKey.length))) return { kind: 'open', url }
    }
    // 3) 길어서 잘린 채 모델에게 보였던 주소 — 잘리기 전의 진짜 주소를 연다
    const whole = this.clipped.get(headOf(key))
    if (whole !== undefined) return { kind: 'open', url: whole }
    // 4) 사용자가 직접 적은 주소
    const typed = String(input).trim().replace(/\/+$/, '')
    if (said.some((text) => text.includes(typed) || text.includes(key))) return { kind: 'open', url: parsed.href }

    return { kind: 'confirm', url: parsed.href, host: parsed.hostname }
  }
}
