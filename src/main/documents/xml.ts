/**
 * XML 훑기 — 문서 파일 속의 XML 에서 태그와 글을 차례로 알려 준다.
 *
 * 글을 뽑는 데 필요한 만큼만 한다 (검증하지 않고, 트리를 만들지 않는다).
 * DTD · 외부 엔티티는 아예 풀지 않는다: 풀어 주는 것은 정해진 다섯 개(&amp; 따위)와 숫자 참조뿐이라,
 * 파일을 끌어오는 엔티티(XXE)나 끝없이 불어나는 엔티티가 통하지 않는다.
 */

export interface XmlHandler {
  /**
   * 여는 태그. selfClosing 이면 닫는 태그는 따로 오지 않는다 (close 를 부르지 않는다).
   * 'skip' 을 돌려주면 이 요소의 안쪽을 건너뛴다(close 도 부르지 않는다). 'stop' 이면 훑기를 끝낸다.
   */
  open(name: string, attributes: string, selfClosing: boolean): void | 'skip' | 'stop'
  close?(name: string): void
  /** 태그 사이의 글. literal 이 아니면 엔티티가 그대로 들어 있다 (decodeEntities 로 푼다) */
  text?(raw: string, literal: boolean): void
}

/** 태그의 끝(>)을 찾는다. 속성 값 안의 > 는 건너뛴다 */
function tagEnd(xml: string, from: number): number {
  let quote = 0
  for (let at = from; at < xml.length; at++) {
    const code = xml.charCodeAt(at)
    if (quote !== 0) {
      if (code === quote) quote = 0
    } else if (code === 34 || code === 39) {
      quote = code
    } else if (code === 62) {
      return at
    }
  }
  return -1
}

export function scanXml(xml: string, handler: XmlHandler): void {
  const length = xml.length
  let at = 0
  // 건너뛰는 중인 요소의 깊이 (0 이면 건너뛰지 않는다)
  let skipping = 0
  while (at < length) {
    const open = xml.indexOf('<', at)
    if (open === -1) break
    if (open > at && skipping === 0) handler.text?.(xml.slice(at, open), false)

    if (xml.startsWith('<!--', open)) {
      const end = xml.indexOf('-->', open + 4)
      at = end === -1 ? length : end + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', open)) {
      const end = xml.indexOf(']]>', open + 9)
      if (skipping === 0) handler.text?.(xml.slice(open + 9, end === -1 ? length : end), true)
      at = end === -1 ? length : end + 3
      continue
    }
    const second = xml.charCodeAt(open + 1)
    if (second === 63 /* ? */) {
      const end = xml.indexOf('?>', open + 2)
      at = end === -1 ? length : end + 2
      continue
    }
    if (second === 33 /* ! : DOCTYPE 따위. 안쪽 선언([ ... ])째로 건너뛴다 */) {
      let depth = 0
      let end = open + 2
      for (; end < length; end++) {
        const code = xml.charCodeAt(end)
        if (code === 91) depth++
        else if (code === 93) depth--
        else if (code === 62 && depth <= 0) break
      }
      at = end + 1
      continue
    }

    const end = tagEnd(xml, open + 1)
    if (end === -1) break
    at = end + 1
    if (second === 47 /* / */) {
      if (skipping > 0) {
        skipping--
        continue
      }
      handler.close?.(xml.slice(open + 2, end).trim())
      continue
    }
    const selfClosing = xml.charCodeAt(end - 1) === 47
    if (skipping > 0) {
      if (!selfClosing) skipping++
      continue
    }
    const inner = xml.slice(open + 1, selfClosing ? end - 1 : end)
    const space = inner.search(/\s/)
    const verdict = handler.open(space === -1 ? inner : inner.slice(0, space), space === -1 ? '' : inner.slice(space + 1), selfClosing)
    if (verdict === 'stop') return
    if (verdict === 'skip' && !selfClosing) skipping = 1
  }
}

/** 접두사를 뗀 이름 ("w:p" → "p") */
export function localName(name: string): string {
  const colon = name.indexOf(':')
  return colon === -1 ? name : name.slice(colon + 1)
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** 정해진 엔티티와 숫자 참조만 푼다. 그 밖의 것은 적힌 그대로 둔다 */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (whole, body: string) => {
    if (body[0] !== '#') return NAMED[body] ?? whole
    const code = body[1] === 'x' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
    // 제어 문자(탭 · 줄바꿈 제외)와 범위 밖의 값은 버린다
    if (code > 0x10ffff || (code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 0xd800 && code <= 0xdfff)) return ''
    return String.fromCodePoint(code)
  })
}

const ATTRIBUTE_PATTERNS = new Map<string, RegExp>()

/** 속성 값 하나 (엔티티를 푼 값). 없으면 null */
export function attribute(attributes: string, name: string): string | null {
  if (attributes === '') return null
  let pattern = ATTRIBUTE_PATTERNS.get(name)
  if (!pattern) {
    pattern = new RegExp(`(?:^|\\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
    ATTRIBUTE_PATTERNS.set(name, pattern)
  }
  const found = pattern.exec(attributes)
  return found ? decodeEntities(found[1] ?? found[2] ?? '') : null
}

/** XML 파일의 바이트를 글로 (UTF-8 이 보통이고, BOM 이 있으면 UTF-16 도 읽는다) */
export function decodeXml(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le')
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer.subarray(2))
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return buffer.subarray(3).toString('utf8')
  return buffer.toString('utf8')
}
