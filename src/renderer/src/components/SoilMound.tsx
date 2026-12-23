import { motion } from 'framer-motion'
import type { Season } from '@shared/types'

const WIDTH = 180
const HEIGHT = 18

/** 흙의 윗선: 양옆이 살짝 봉긋하고, 감자가 올라오는 가운데는 낮다 (입을 가리지 않도록 4~5px) */
const RIDGE =
  'M0 18C3 12 9 8 18 7c8-2 15-1 22 2 7 3 14 4.500 24 4.500h52c10 0 17-1.500 24-4.500 7-3 14-4 22-2 9 1 15 5 18 11'

/**
 * 감자가 박혀 있는 낮은 흙더미. 감자 앞에 얹어서, 화면 아래로 잘린 자리를 흙에 묻힌 것처럼 보이게 한다.
 * 사진 같은 인형과 어울리도록 낮고 수수하게 그리고, 계절마다 새싹·풀·낙엽·눈만 살짝 얹는다.
 */
export function SoilMound({ season, hidden, scale }: { season: Season; hidden: boolean; scale: number }): React.JSX.Element {
  // 감자 크기를 따라가되, 아주 작은 감자에서도 흙이 실처럼 가늘어지지 않게 한다
  const width = WIDTH * scale
  const height = HEIGHT * Math.max(scale, 0.7)
  return (
    <motion.svg
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      preserveAspectRatio="none"
      className="pointer-events-none absolute bottom-0 left-1/2 block overflow-visible"
      style={{ width, height, marginLeft: -width / 2 }}
      initial={{ y: height, opacity: 0 }}
      animate={hidden ? { y: height, opacity: 0 } : { y: 0, opacity: 1 }}
      transition={hidden ? { duration: 0.22, ease: 'easeIn' } : { type: 'spring', stiffness: 260, damping: 24, delay: 0.1 }}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="soil-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#6e4d33" />
          <stop offset="100%" stopColor="#3b2819" />
        </linearGradient>
        <filter id="soil-grain" x="0" y="0" width="100%" height="100%">
          <feTurbulence type="fractalNoise" baseFrequency="1.1" numOctaves="2" seed="11" result="noise" />
          <feColorMatrix in="noise" type="matrix" values="0 0 0 0 0.12  0 0 0 0 0.07  0 0 0 0 0.03  0 0 0 0.7 -0.2" />
          <feComposite in2="SourceGraphic" operator="in" />
        </filter>
        <linearGradient id="snow-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#dfeaf6" />
        </linearGradient>
      </defs>

      <path d={`${RIDGE}Z`} fill="url(#soil-fill)" />
      <path d={`${RIDGE}Z`} filter="url(#soil-grain)" />
      <path d={RIDGE} fill="none" stroke="#b08a66" strokeOpacity="0.45" strokeWidth="1" />

      {season === 'spring' && (
        <g>
          <path d="M21 7.500c-.2-3.500.4-6 1.800-8.500" fill="none" stroke="#5c9a45" strokeWidth="1.4" strokeLinecap="round" />
          <path d="M22.700-.800c-3.600-1.200-6 0-6.800 2.600 2.800 1.300 5.500.300 6.800-2.600z" fill="#77bb58" />
          <path d="M22.800-.600c2.600-2.600 5.600-2.400 7.400-.300-1.900 2.500-4.900 2.700-7.400.300z" fill="#8fce6c" />
          <path d="M160 7c.2-2.400-.100-4.200-.900-6" fill="none" stroke="#5c9a45" strokeWidth="1.2" strokeLinecap="round" />
          <path d="M159.200 1.200c-2.700-1.300-4.800-.600-5.700 1.300 2 1.400 4.300 1 5.700-1.300z" fill="#77bb58" />
          <ellipse cx="38" cy="9.500" rx="2.800" ry="1.700" fill="#f7c3d4" transform="rotate(-20 38 9.500)" />
          <ellipse cx="146" cy="8.300" rx="2.600" ry="1.600" fill="#fbdbe5" transform="rotate(16 146 8.300)" />
          <ellipse cx="97" cy="14.500" rx="2.400" ry="1.400" fill="#f7c3d4" transform="rotate(6 97 14.500)" />
        </g>
      )}

      {season === 'summer' && (
        <g fill="none" strokeLinecap="round" strokeWidth="1.500">
          <path d="M14 9c-.700-4-2.200-6.500-4.500-8.500M17 8c-.100-4.500.600-7.500 2.200-10.500M20.500 7.500c1.300-3.800 3.300-6.200 5.800-7.800" stroke="#4c9a4f" />
          <path d="M24 7.500c2.200-2.300 4.500-3.500 7-3.800M11 10.500c-2.200-2.600-4.400-3.900-6.600-4.300" stroke="#6ab961" />
          <path d="M159.500 7.500c-1.300-3.800-3.300-6.200-5.800-7.800M163 8c.100-4.500-.600-7.500-2.200-10.500M166 9c.700-4 2.200-6.500 4.500-8.500" stroke="#4c9a4f" />
          <path d="M156 7.500c-2.200-2.300-4.500-3.500-7-3.800M169 10.500c2.200-2.600 4.400-3.900 6.600-4.300" stroke="#6ab961" />
        </g>
      )}

      {season === 'autumn' && (
        <g>
          <path d="M15 9c1-5.500 5.500-8.300 11.500-7.600-.600 5.600-4.600 8.800-11.500 7.600z" fill="#d6742a" />
          <path d="M15.600 8.600c3.300-2.500 6.600-4.400 10.400-6.800" fill="none" stroke="#9a4a14" strokeWidth="0.700" strokeLinecap="round" />
          <path d="M152 8.800c-1.200-4.800 1.800-8.800 7.600-9.800 1.900 4.700-1.200 8.700-7.600 9.800z" fill="#e0a42f" />
          <path d="M152.500 8.300c1.700-3.300 3.900-5.900 6.600-8.700" fill="none" stroke="#a6721a" strokeWidth="0.700" strokeLinecap="round" />
          <path d="M84 15c2.300-3 6-3.800 9.300-2.200-1.700 3-5.300 3.800-9.300 2.200z" fill="#b8462c" />
        </g>
      )}

      {season === 'winter' && (
        <g fill="url(#snow-fill)">
          {/* 양쪽 봉우리에만 얇게 쌓인 눈 */}
          <path d="M5 12.300C8 9.300 12.500 7.600 18 7c8-2 15-1 22 2 3.400 1.400 6.200 2.500 9.500 3.300-4.800.500-8.800-.400-12.600-1.700-6.300-2.200-12.800-2.200-19.300-.500-4.400 1.100-8.500 1.800-12.600 2.200z" />
          <path d="M175 12.300C172 9.300 167.500 7.600 162 7c-8-2-15-1-22 2-3.400 1.400-6.200 2.500-9.500 3.300 4.800.500 8.800-.400 12.600-1.700 6.300-2.200 12.800-2.200 19.300-.500 4.400 1.100 8.500 1.800 12.600 2.200z" />
          <ellipse cx="88" cy="14.300" rx="5.500" ry="1.100" opacity="0.9" />
          <ellipse cx="106" cy="14.800" rx="3.200" ry="0.900" opacity="0.8" />
        </g>
      )}
    </motion.svg>
  )
}
