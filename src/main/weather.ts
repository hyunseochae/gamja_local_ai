/**
 * 날씨 도구 (get_weather) — 지역 이름을 좌표로 바꾸고(OpenStreetMap), 그 좌표의 날씨를 가져온다(Open-Meteo).
 * 둘 다 열쇠(API 키) 없이 쓰는 공개 서비스다. 밖으로 나가는 것은 지역 이름과 좌표뿐이다.
 *
 * 지역 이름 찾기에 Open-Meteo 의 것을 쓰지 않는 이유: 한국어 이름에 약하다.
 * 실측으로 "서울"·"제주"·"해운대구" 를 찾지 못했고 "대전"·"강릉" 은 엉뚱한 마을을 돌려줬다.
 */
import { INTERNET_HOSTS, InternetError, tidy, type Http } from './internet'
import type { ToolResult } from './mcpManager'

/**
 * 예보는 적어도 오늘·내일·모레를 가져온다.
 * (모델이 "내일 비 와?" 에 days: 1 을 넣어 오늘 하루치만 받고는, 오늘의 숫자를 내일 날씨라고 답했다)
 */
export const WEATHER_DAYS_DEFAULT = 3
export const WEATHER_DAYS_MAX = 7

interface Place {
  label: string
  latitude: number
  longitude: number
}

/** WMO 날씨 코드 → 우리말 */
const WEATHER_CODES: Record<number, string> = {
  0: '맑음',
  1: '대체로 맑음',
  2: '구름 조금',
  3: '흐림',
  45: '안개',
  48: '안개(서리)',
  51: '약한 이슬비',
  53: '이슬비',
  55: '강한 이슬비',
  56: '어는 이슬비',
  57: '강한 어는 이슬비',
  61: '약한 비',
  63: '비',
  65: '강한 비',
  66: '어는 비',
  67: '강한 어는 비',
  71: '약한 눈',
  73: '눈',
  75: '강한 눈',
  77: '싸락눈',
  80: '약한 소나기',
  81: '소나기',
  82: '강한 소나기',
  85: '약한 소낙눈',
  86: '강한 소낙눈',
  95: '천둥번개',
  96: '천둥번개와 우박',
  99: '천둥번개와 강한 우박'
}

const describeCode = (code: unknown): string => (typeof code === 'number' ? (WEATHER_CODES[code] ?? '알 수 없음') : '알 수 없음')

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']
const DAY_NAMES = ['오늘', '내일', '모레']

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const degrees = (value: unknown): string => (isNumber(value) ? `${(Math.round(value * 10) / 10).toFixed(1).replace(/\.0$/, '')}°C` : '?')

/** "2026-12-24" → "12/24(목)" */
function shortDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate)
  if (!match) return isoDate
  const weekday = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay()
  return `${Number(match[2])}/${Number(match[3])}(${WEEKDAYS[weekday]})`
}

/**
 * Nominatim 의 긴 이름을 짧게: "분당구, 성남시, 경기도, 대한민국" → "분당구 (성남시, 경기도)".
 * 우편번호와 나라 이름(한국)은 빼고, 맨 앞 이름과 가장 큰 행정 구역 두 개만 남긴다.
 */
export function shortPlaceLabel(displayName: string): string {
  const parts = displayName
    .split(',')
    .map((part) => tidy(part, 40))
    .filter((part) => part !== '' && part !== '대한민국' && !/^[\d-]+$/.test(part))
  if (parts.length === 0) return tidy(displayName, 60)
  const [first, ...rest] = parts
  const region = rest.slice(-2)
  return region.length > 0 ? `${first} (${region.join(', ')})` : first
}

/** 지역 이름 → 좌표. 같은 이름을 다시 물으면 서비스에 또 묻지 않는다 (서비스의 사용 규칙이기도 하다) */
const placeCache = new Map<string, Place | null>()
const PLACE_CACHE_LIMIT = 100

async function findPlace(name: string, http: Http, signal: AbortSignal): Promise<Place | null> {
  const key = name.toLowerCase()
  if (placeCache.has(key)) return placeCache.get(key) ?? null

  const url = new URL(`https://${INTERNET_HOSTS.geocoding}/search`)
  url.search = new URLSearchParams({ q: name, format: 'jsonv2', 'accept-language': 'ko', limit: '1' }).toString()
  const response = await http.get(url.toString(), signal)
  if (response.status !== 200) throw new InternetError(`지역 이름을 찾는 서비스가 요청을 받지 않았습니다 (${response.status})`)

  let rows: unknown
  try {
    rows = JSON.parse(response.text)
  } catch {
    throw new InternetError('지역 이름을 찾는 서비스의 응답을 읽지 못했습니다')
  }
  const first = (Array.isArray(rows) ? rows[0] : undefined) as { lat?: unknown; lon?: unknown; display_name?: unknown } | undefined
  const latitude = Number(first?.lat)
  const longitude = Number(first?.lon)
  const place =
    first && Number.isFinite(latitude) && Number.isFinite(longitude) && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
      ? { label: shortPlaceLabel(typeof first.display_name === 'string' ? first.display_name : name), latitude, longitude }
      : null

  if (placeCache.size >= PLACE_CACHE_LIMIT) placeCache.clear()
  placeCache.set(key, place)
  return place
}

/** 테스트용: 지역 이름 기억을 비운다 */
export function clearPlaceCache(): void {
  placeCache.clear()
}

interface Forecast {
  current?: Record<string, unknown>
  daily?: Record<string, unknown[]>
}

function formatForecast(place: Place, forecast: Forecast, days: number): string {
  const current = forecast.current ?? {}
  const daily = forecast.daily ?? {}
  const lines: string[] = []

  const time = typeof current.time === 'string' ? current.time : ''
  const clock = /T(\d{2}:\d{2})/.exec(time)?.[1]
  lines.push(`${place.label} 날씨${time ? ` — ${shortDate(time)}${clock ? ` ${clock}` : ''} 기준` : ''}`)

  if (isNumber(current.temperature_2m)) {
    const now = [`${describeCode(current.weather_code)}, ${degrees(current.temperature_2m)}`]
    if (isNumber(current.apparent_temperature)) now[0] += ` (체감 ${degrees(current.apparent_temperature)})`
    if (isNumber(current.relative_humidity_2m)) now.push(`습도 ${Math.round(current.relative_humidity_2m)}%`)
    if (isNumber(current.wind_speed_10m)) now.push(`바람 ${(Math.round(current.wind_speed_10m * 10) / 10).toString()}m/s`)
    if (isNumber(current.precipitation) && current.precipitation > 0) now.push(`지금 강수 ${current.precipitation}mm`)
    lines.push(`지금: ${now.join(', ')}`)
  }

  const dates = Array.isArray(daily.time) ? daily.time : []
  for (let index = 0; index < Math.min(dates.length, days); index++) {
    const date = String(dates[index])
    const parts = [
      describeCode(daily.weather_code?.[index]),
      `최저 ${degrees(daily.temperature_2m_min?.[index])} / 최고 ${degrees(daily.temperature_2m_max?.[index])}`
    ]
    const chance = daily.precipitation_probability_max?.[index]
    if (isNumber(chance)) parts.push(`강수확률 ${Math.round(chance)}%`)
    const amount = daily.precipitation_sum?.[index]
    if (isNumber(amount) && amount > 0) parts.push(`강수량 ${amount}mm`)
    lines.push(`${DAY_NAMES[index] ? `${DAY_NAMES[index]} ` : ''}${shortDate(date)}: ${parts.join(', ')}`)
  }

  if (lines.length === 1) throw new InternetError('날씨 서비스가 값을 주지 않았습니다')
  lines.push('(자료: Open-Meteo · 위치: OpenStreetMap)')
  return lines.join('\n')
}

/** 모델이 준 days 를 3~7 의 정수로 다듬는다 (3 보다 작게 주어도 오늘·내일·모레는 본다) */
export function parseForecastDays(value: unknown): number {
  const days = typeof value === 'string' ? Number(value) : value
  if (typeof days !== 'number' || !Number.isFinite(days)) return WEATHER_DAYS_DEFAULT
  return Math.min(Math.max(Math.floor(days), WEATHER_DAYS_DEFAULT), WEATHER_DAYS_MAX)
}

/**
 * 지역의 지금 날씨와 며칠간의 예보. place 는 가드가 다듬은 값이다(비어 있으면 정해 둔 지역도 없다는 뜻).
 */
export async function getWeather(place: string, days: number, http: Http, signal: AbortSignal): Promise<ToolResult> {
  if (place.trim() === '') {
    return { text: '어느 지역의 날씨인지 정해지지 않았습니다. 사용자에게 지역 이름(예: 서울, 해운대구)을 물어보세요.', isError: false }
  }
  try {
    const found = await findPlace(place.trim(), http, signal)
    if (!found) {
      return { text: `"${place}" 이라는 지역을 찾지 못했습니다. 사용자에게 시·군·구 이름으로 다시 알려 달라고 하세요.`, isError: true }
    }
    const url = new URL(`https://${INTERNET_HOSTS.forecast}/v1/forecast`)
    url.search = new URLSearchParams({
      latitude: found.latitude.toFixed(3),
      longitude: found.longitude.toFixed(3),
      current: 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum',
      timezone: 'auto',
      wind_speed_unit: 'ms',
      forecast_days: String(days)
    }).toString()
    const response = await http.get(url.toString(), signal)
    if (response.status !== 200) throw new InternetError(`날씨 서비스가 요청을 받지 않았습니다 (${response.status})`)
    let forecast: Forecast
    try {
      forecast = JSON.parse(response.text) as Forecast
    } catch {
      throw new InternetError('날씨 서비스의 응답을 읽지 못했습니다')
    }
    return { text: formatForecast(found, forecast, days), isError: false }
  } catch (error) {
    if (signal.aborted) throw error
    return { text: `날씨를 가져오지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, isError: true }
  }
}
