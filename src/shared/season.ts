import { SEASONS, type Season, type SeasonOverride } from './types'

/** 월(1~12) → 계절. 봄 3~5 · 여름 6~8 · 가을 9~11 · 겨울 12~2 */
export function seasonForMonth(month: number): Season {
  if (month >= 3 && month <= 5) return 'spring'
  if (month >= 6 && month <= 8) return 'summer'
  if (month >= 9 && month <= 11) return 'autumn'
  return 'winter'
}

export function seasonForDate(date: Date = new Date()): Season {
  return seasonForMonth(date.getMonth() + 1)
}

/** 수동 고정값이 있으면 그 계절, 'auto' 면 시스템 날짜 기준 계절 */
export function resolveSeason(override: SeasonOverride, date: Date = new Date()): Season {
  return override === 'auto' ? seasonForDate(date) : override
}

export function isSeasonOverride(value: unknown): value is SeasonOverride {
  return value === 'auto' || (SEASONS as readonly unknown[]).includes(value)
}

export const SEASON_LABEL: Record<Season, string> = {
  spring: '봄',
  summer: '여름',
  autumn: '가을',
  winter: '겨울'
}
