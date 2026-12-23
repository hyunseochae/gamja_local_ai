/** 현재 월 기준 계절 판별 + 계절별 감자 이미지·문구 */
import { Flower2, Leaf, Snowflake, Sun, type LucideIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { resolveSeason } from '@shared/season'
import type { Season, SeasonOverride } from '@shared/types'

export { resolveSeason, seasonForDate, seasonForMonth, SEASON_LABEL } from '@shared/season'

/**
 * assets/potato/{season}.png — 있는 파일만 잡힌다.
 * 파일이 아직 없어도 빌드가 깨지지 않고, 그 계절은 SVG 감자(PotatoFallback)로 대신한다.
 */
const POTATO_IMAGES = import.meta.glob<string>('@assets/potato/*.png', { eager: true, import: 'default' })

export function potatoImage(season: Season): string | undefined {
  const entry = Object.entries(POTATO_IMAGES).find(([file]) => file.endsWith(`/${season}.png`))
  return entry?.[1]
}

export const SEASON_ICON: Record<Season, LucideIcon> = {
  spring: Flower2,
  summer: Sun,
  autumn: Leaf,
  winter: Snowflake
}

export const SEASON_OUTFIT: Record<Season, string> = {
  spring: '벚꽃 화관',
  summer: '하와이안 셔츠',
  autumn: '코듀로이 재킷',
  winter: '빨간 패딩'
}

/** 채팅창 첫 화면의 한마디 */
export const SEASON_GREETING: Record<Season, string> = {
  spring: '벚꽃이 한창이에요. 산뜻하게 정리해 볼까요?',
  summer: '아이스티 한 잔 두고, 천천히 같이 해요.',
  autumn: '따뜻한 라떼가 어울리는 날이네요.',
  winter: '코코아 타 놓고 기다리고 있었어요.'
}

/** 'auto' 일 때 달이 바뀌면 계절도 따라 바뀌도록 한 시간마다 다시 계산한다. */
export function useSeason(override: SeasonOverride): Season {
  const [season, setSeason] = useState<Season>(() => resolveSeason(override))
  useEffect(() => {
    setSeason(resolveSeason(override))
    if (override !== 'auto') return
    const timer = window.setInterval(() => setSeason(resolveSeason('auto')), 60 * 60 * 1000)
    return () => window.clearInterval(timer)
  }, [override])
  return season
}
