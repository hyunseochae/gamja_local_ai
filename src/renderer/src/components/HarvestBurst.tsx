import { motion } from 'framer-motion'
import { useEffect, useMemo, useState } from 'react'
import type { Season } from '@shared/types'

interface Particle {
  id: number
  x: number
  dx: number
  peak: number
  size: number
  color: string
  radius: string
  rotate: number
  duration: number
  delay: number
  shadow?: string
}

const DIRT = ['#6b4a2f', '#8a6240', '#4e3622', '#7a5536']

const CONFETTI: Record<Season, { colors: string[]; radius: string; shadow?: string }> = {
  spring: { colors: ['#f7b9cc', '#fbd5e0', '#f39ab6'], radius: '80% 10% 80% 10%' },
  summer: { colors: ['#63bfd6', '#f5c84a', '#5cb86c'], radius: '50%' },
  autumn: { colors: ['#d8762a', '#e2a630', '#b9472c'], radius: '10% 75% 10% 75%' },
  winter: { colors: ['#ffffff', '#f2f8ff'], radius: '50%', shadow: '0 0 0 1px rgb(150 180 215 / 0.45)' }
}

/** 같은 번호면 같은 모양이 나오는 간단한 난수 (렌더마다 흔들리지 않도록) */
function seeded(seed: number): () => number {
  let state = seed * 9301 + 49297
  return () => {
    state = (state * 9301 + 49297) % 233280
    return state / 233280
  }
}

function makeParticles(trigger: number, season: Season): Particle[] {
  const random = seeded(trigger + 3)
  const confetti = CONFETTI[season]
  const particles: Particle[] = []
  // 흙: 낮고 빠르게 튄다
  for (let i = 0; i < 10; i++) {
    const side = i % 2 === 0 ? -1 : 1
    particles.push({
      id: i,
      x: side * (8 + random() * 44),
      dx: side * (18 + random() * 46),
      peak: 22 + random() * 40,
      size: 3.5 + random() * 4.5,
      color: DIRT[Math.floor(random() * DIRT.length)],
      radius: '45% 55% 50% 50%',
      rotate: random() * 200 - 100,
      duration: 0.55 + random() * 0.3,
      delay: random() * 0.06
    })
  }
  // 계절 조각: 높이 떠올라 천천히 흩날린다
  for (let i = 0; i < 7; i++) {
    const side = i % 2 === 0 ? -1 : 1
    particles.push({
      id: 100 + i,
      x: side * (4 + random() * 34),
      dx: side * (30 + random() * 62),
      peak: 96 + random() * 86,
      size: 6 + random() * 4,
      color: confetti.colors[Math.floor(random() * confetti.colors.length)],
      radius: confetti.radius,
      rotate: random() * 420 - 210,
      duration: 1.25 + random() * 0.6,
      delay: 0.04 + random() * 0.12,
      shadow: confetti.shadow
    })
  }
  return particles
}

/** 감자가 뽑힐 때 흙과 계절 조각(꽃잎·낙엽·눈)이 잠깐 튀어 오른다. */
export function HarvestBurst({ trigger, season, scale = 1 }: { trigger: number; season: Season; scale?: number }): React.JSX.Element | null {
  // 감자가 작으면 흙도 덜 멀리 튄다
  const reach = Math.max(0.6, scale)
  const [active, setActive] = useState(0)

  useEffect(() => {
    if (trigger === 0) return
    setActive(trigger)
    const timer = window.setTimeout(() => setActive(0), 2200)
    return () => window.clearTimeout(timer)
  }, [trigger])

  const particles = useMemo(() => (active === 0 ? [] : makeParticles(active, season)), [active, season])
  if (active === 0) return null

  return (
    <div className="pointer-events-none absolute bottom-0 left-1/2 h-0 w-0" aria-hidden="true">
      {particles.map((particle) => (
        <motion.span
          key={`${active}-${particle.id}`}
          className="absolute block"
          style={{
            left: -particle.size / 2,
            bottom: 2,
            width: particle.size,
            height: particle.size,
            background: particle.color,
            borderRadius: particle.radius,
            boxShadow: particle.shadow
          }}
          initial={{ x: particle.x * reach, y: 0, opacity: 0, scale: 0.5, rotate: 0 }}
          animate={{
            x: [particle.x * reach, (particle.x + particle.dx * 0.62) * reach, (particle.x + particle.dx) * reach],
            y: [0, -particle.peak * reach, -particle.peak * 0.22 * reach],
            opacity: [0, 1, 1, 0],
            scale: [0.5, 1, 0.92],
            rotate: particle.rotate
          }}
          transition={{
            duration: particle.duration,
            delay: particle.delay,
            ease: ['easeOut', 'easeIn'],
            opacity: { duration: particle.duration, delay: particle.delay, times: [0, 0.12, 0.7, 1] }
          }}
        />
      ))}
    </div>
  )
}
