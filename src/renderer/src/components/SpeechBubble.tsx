import { AnimatePresence, motion } from 'framer-motion'
import { POTATO_SIDE_MARGIN, WINDOW_WIDTH, type OverlayLayout, type PotatoSize } from '@shared/layout'

interface SpeechBubbleProps {
  /** 보여 줄 말. 비어 있으면 말풍선을 숨긴다 */
  text: string
  /** 진행 중 표시(점 세 개)를 붙일지 */
  busy: boolean
  /** 감자가 뽑혀 있는가 (머리 높이가 달라진다) */
  open: boolean
  potato: PotatoSize
  /** 감자가 창의 어느 쪽에 서 있는가. 말풍선은 그 반대쪽(창 안쪽)에 뜬다 */
  side: OverlayLayout['side']
}

/** 감자 옆의 작은 말풍선. 예: "다운로드 폴더 살펴보는 중..." (흙 선을 기준으로 놓인다) */
export function SpeechBubble({ text, busy, open, potato, side }: SpeechBubbleProps): React.JSX.Element {
  // 문구 끝의 "..." 은 움직이는 점으로 대신 보여 준다
  const label = busy ? text.replace(/\.{2,}$|…$/, '') : text
  const bottom = Math.round(potato.height * (open ? 0.61 : 0.2))
  const offset = POTATO_SIDE_MARGIN + potato.width - 2
  const toward = side === 'right' ? 1 : -1

  return (
    <AnimatePresence>
      {text !== '' && (
        <motion.div
          key="bubble"
          className="pointer-events-none absolute"
          style={{ [side]: offset, transformOrigin: side === 'right' ? '100% 80%' : '0% 80%' }}
          initial={{ opacity: 0, scale: 0.7, x: 14 * toward, bottom }}
          animate={{ opacity: 1, scale: 1, x: 0, bottom }}
          exit={{ opacity: 0, scale: 0.8, x: 10 * toward, transition: { duration: 0.16 } }}
          transition={{ type: 'spring', stiffness: 420, damping: 26 }}
        >
          <div
            className="relative rounded-[16px] border border-line bg-white px-3 py-[7px] shadow-bubble"
            style={{ maxWidth: Math.min(212, WINDOW_WIDTH - offset - 14) }}
          >
            <span className="flex items-center gap-1.5 text-[12.5px] font-medium leading-snug text-ink">
              <span className="line-clamp-2 break-keep">{label}</span>
              {busy && (
                <span className="flex shrink-0 items-center gap-[3px] pt-px" aria-hidden="true">
                  {[0, 1, 2].map((index) => (
                    <span
                      key={index}
                      className="typing-dot block size-[4px] rounded-full bg-accent"
                      style={{ animationDelay: `${index * 0.16}s` }}
                    />
                  ))}
                </span>
              )}
            </span>
            {/* 꼬리: 감자 쪽을 가리킨다 */}
            <span
              className={`absolute bottom-[11px] block size-[10px] rotate-45 rounded-[2px] border-line bg-white ${
                side === 'right' ? '-right-[5.5px] border-r border-t' : '-left-[5.5px] border-b border-l'
              }`}
            />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
