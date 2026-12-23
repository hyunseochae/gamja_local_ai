import type { Season } from '@shared/types'

const SCARF: Record<Season, string> = {
  spring: '#f3b3c8',
  summer: '#3fa3c2',
  autumn: '#c98a22',
  winter: '#c0303d'
}

/**
 * assets/potato/{season}.png 가 없을 때 쓰는 대체 감자 (CLAUDE.md §3-5).
 * PNG 와 같은 600×728 캔버스·같은 얼굴 위치로 그려서 레이아웃이 그대로 유지된다.
 */
export function PotatoFallback({ season }: { season: Season }): React.JSX.Element {
  return (
    <svg viewBox="0 0 600 728" className="block h-full w-full" aria-hidden="true">
      <defs>
        <radialGradient id="potato-skin" cx="38%" cy="30%" r="80%">
          <stop offset="0%" stopColor="#ecc487" />
          <stop offset="60%" stopColor="#d9a45d" />
          <stop offset="100%" stopColor="#b98443" />
        </radialGradient>
      </defs>
      <ellipse cx="210" cy="688" rx="74" ry="36" fill="#5b3a26" />
      <ellipse cx="390" cy="688" rx="74" ry="36" fill="#5b3a26" />
      <path
        d="M300 40c150 0 232 120 232 300 0 190-80 330-232 330S68 530 68 340C68 160 150 40 300 40z"
        fill="url(#potato-skin)"
      />
      <path d="M84 400c70 52 362 52 432 0l10 70c-90 60-362 60-452 0z" fill={SCARF[season]} />
      <circle cx="232" cy="268" r="19" fill="#2a1a10" />
      <circle cx="372" cy="262" r="19" fill="#2a1a10" />
      <circle cx="238" cy="261" r="6" fill="#fff" opacity="0.7" />
      <circle cx="378" cy="255" r="6" fill="#fff" opacity="0.7" />
      <path d="M262 318q42 40 84 0" fill="none" stroke="#2a1a10" strokeWidth="10" strokeLinecap="round" />
      <circle cx="150" cy="200" r="7" fill="#b98443" opacity="0.6" />
      <circle cx="450" cy="170" r="6" fill="#b98443" opacity="0.6" />
      <circle cx="420" cy="560" r="7" fill="#b98443" opacity="0.6" />
    </svg>
  )
}
