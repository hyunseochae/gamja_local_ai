/**
 * 인터넷으로 나가는 HTTP 요청의 유일한 통로.
 *
 * 감자의 모델과 파일 도구는 이 PC 안에서만 돈다. 밖으로 나가는 요청은 날씨·검색 도구가 여기 적힌 곳
 * (INTERNET_HOSTS)으로 보내는 것뿐이다. (메일은 사용자가 연결한 메일 서버로 간다 — mail.ts)
 *
 * 주소를 받아 임의의 웹 페이지를 여는 기능은 일부러 두지 않았다. 모델이 읽은 파일 내용을 주소에 실어
 * 아무 서버로나 내보내는 통로가 되기 때문이다. 접속할 곳을 늘릴 때는 이 목록에 적고 SPEC.md 에 남긴다.
 *
 * Electron 에 의존하지 않는다 (테스트 가능). Main 의 Node fetch 를 쓰므로 Renderer 의 네트워크 차단과는 무관하다.
 */

/** 감자가 접속하는 곳 전부 */
export const INTERNET_HOSTS = {
  /** 지역 이름 → 좌표 (OpenStreetMap Nominatim) */
  geocoding: 'nominatim.openstreetmap.org',
  /** 좌표 → 날씨 (Open-Meteo) */
  forecast: 'api.open-meteo.com',
  /** 웹 검색 (DuckDuckGo 의 스크립트 없는 결과 페이지) */
  search: 'html.duckduckgo.com'
} as const

const ALLOWED_HOSTS: ReadonlySet<string> = new Set(Object.values(INTERNET_HOSTS))

const DEFAULT_TIMEOUT_MS = 12_000
const DEFAULT_MAX_BYTES = 1_500_000

export class InternetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InternetError'
  }
}

export interface HttpResponse {
  status: number
  text: string
}

/** 날씨·검색 도구가 의존하는 HTTP 인터페이스 (테스트에서 대체 가능) */
export interface Http {
  get(url: string, signal: AbortSignal): Promise<HttpResponse>
}

export interface HttpOptions {
  /** 요청에 실어 보내는 앱 이름. 서비스 쪽에서 어떤 프로그램인지 알 수 있게 숨기지 않고 밝힌다 */
  userAgent: string
  fetch?: typeof fetch
  timeoutMs?: number
  maxBytes?: number
}

/** 허용된 곳으로 가는 https 주소인지 확인한다. 아니면 던진다. */
export function assertAllowedUrl(input: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new InternetError('주소가 올바르지 않습니다')
  }
  if (url.protocol !== 'https:') throw new InternetError(`암호화되지 않은 주소로는 접속하지 않습니다: ${url.protocol}//${url.host}`)
  if (url.username !== '' || url.password !== '' || (url.port !== '' && url.port !== '443')) {
    throw new InternetError(`허용되지 않은 주소입니다: ${url.host}`)
  }
  if (!ALLOWED_HOSTS.has(url.hostname)) throw new InternetError(`허용되지 않은 곳입니다: ${url.hostname}`)
  return url
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new InternetError('응답이 너무 커서 받지 않았습니다')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function createHttp(options: HttpOptions): Http {
  const doFetch = options.fetch ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  return {
    async get(input, signal) {
      const url = assertAllowedUrl(input)
      const timeout = AbortSignal.timeout(timeoutMs)
      try {
        const response = await doFetch(url, {
          method: 'GET',
          // 다른 곳으로 넘기는 응답은 따라가지 않는다 (허용 목록 밖으로 나가게 된다)
          redirect: 'error',
          signal: AbortSignal.any([signal, timeout]),
          headers: { 'User-Agent': options.userAgent, 'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.5' }
        })
        return { status: response.status, text: await readLimited(response, maxBytes) }
      } catch (error) {
        if (error instanceof InternetError) throw error
        if (signal.aborted) throw error
        if (timeout.aborted) throw new InternetError(`${url.hostname} 이(가) ${Math.round(timeoutMs / 1000)}초 안에 답하지 않았습니다`)
        throw new InternetError(`${url.hostname} 에 접속하지 못했습니다. 인터넷 연결을 확인해 주세요.`)
      }
    }
  }
}

/** 웹에서 온 글을 한 줄로 다듬는다: 제어 문자를 없애고 공백을 모은 뒤 길이를 자른다 */
export function tidy(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  // 줄바꿈·탭 같은 제어 문자, 폭 없는 문자, 글자 방향을 뒤집는 문자
  const oneLine = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? oneLine.slice(0, max - 1).trimEnd() + '…' : oneLine
}
