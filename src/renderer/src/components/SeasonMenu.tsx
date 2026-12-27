import { motion } from 'framer-motion'
import { Check, LocateFixed, Mail, Minus, PencilLine, Plus, Power, Sparkles, SquarePen } from 'lucide-react'
import { POTATO_SCALE_MAX, POTATO_SCALE_MIN } from '@shared/layout'
import { SEASONS, type Season, type SeasonOverride } from '@shared/types'
import { potatoImage, resolveSeason, SEASON_ICON, SEASON_LABEL, SEASON_OUTFIT } from '../utils/season'

/** 계절 감자의 얼굴만 동그랗게 잘라 보여 준다 */
export function PotatoFace({ season, size }: { season: Season; size: number }): React.JSX.Element {
  const src = potatoImage(season)
  const Icon = SEASON_ICON[season]
  return (
    <span
      className="grid shrink-0 place-items-center overflow-hidden rounded-full bg-accent-soft ring-1 ring-accent-tint"
      style={{
        width: size,
        height: size,
        backgroundImage: src ? `url("${src}")` : undefined,
        backgroundRepeat: 'no-repeat',
        backgroundSize: '168% auto',
        backgroundPosition: '55% 13%'
      }}
      aria-hidden="true"
    >
      {!src && <Icon size={size * 0.5} className="text-accent" />}
    </span>
  )
}

/** 메뉴가 창 안에서 놓이는 자리. 열릴 때 한 번 정해지고, 크기 슬라이더를 움직여도 메뉴는 제자리에 있다. */
export interface MenuPlacement {
  style: React.CSSProperties
  /** 펼쳐지는 애니메이션의 기준점 */
  origin: string
  /** 아래에서 위로 펼쳐지는가 */
  upward: boolean
}

interface SeasonMenuProps {
  value: SeasonOverride
  placement: MenuPlacement
  /** 감자 크기 배율 */
  scale: number
  /** 감자를 끌어서 옮겨 놓았는가 */
  moved: boolean
  hasConversation: boolean
  /** 감자가 사용자를 부르는 말 ("현서님"). 아직 이름을 모르면 빈 문자열 */
  calledAs: string
  onSelect: (value: SeasonOverride) => void
  onScale: (scale: number) => void
  onResetPosition: () => void
  onNewChat: () => void
  /** 부르는 이름을 다시 정한다 */
  onRename: () => void
  /** 연결된 메일 주소들. 메일 도구가 꺼져 있으면 null (항목을 숨긴다) */
  mailAccounts: string[] | null
  /** 메일 계정을 연결하거나 끊는다 */
  onMailSetup: () => void
  onQuit: () => void
  onClose: () => void
}

const SCALE_STEP = 0.05
const STEP_BUTTON =
  'grid size-[24px] shrink-0 place-items-center rounded-full border border-line bg-white text-ink-2 transition-colors hover:bg-paper-2 hover:text-ink disabled:opacity-40'
const MENU_ITEM =
  'flex w-full items-center gap-2 rounded-[11px] border-0 bg-transparent px-2.5 py-[7px] text-left text-[12.5px] font-medium text-ink-2 hover:bg-paper-2'

/** 계절 옷 고르기 + 감자 크기 + 새 대화 + 부르는 이름 + 종료. 감자를 우클릭하거나 헤더의 옷 버튼으로 연다. */
export function SeasonMenu({
  value,
  placement,
  scale,
  moved,
  hasConversation,
  calledAs,
  onSelect,
  onScale,
  onResetPosition,
  onNewChat,
  onRename,
  mailAccounts,
  onMailSetup,
  onQuit,
  onClose
}: SeasonMenuProps): React.JSX.Element {
  const percent = Math.round(scale * 100)
  const step = (direction: 1 | -1): void => onScale(Math.round((scale + direction * SCALE_STEP) * 100) / 100)
  const auto = resolveSeason('auto')
  const options: { value: SeasonOverride; title: string; hint: string; face: Season }[] = [
    { value: 'auto', title: '자동', hint: `지금은 ${SEASON_LABEL[auto]}`, face: auto },
    ...SEASONS.map((season) => ({ value: season, title: SEASON_LABEL[season], hint: SEASON_OUTFIT[season], face: season }))
  ]

  return (
    <motion.div
      data-interactive
      role="menu"
      aria-label="감자 메뉴"
      className="thin-scroll absolute z-30 w-[204px] overflow-y-auto overflow-x-hidden rounded-[18px] border border-line bg-paper p-1.5 shadow-panel"
      style={{ ...placement.style, transformOrigin: placement.origin }}
      initial={{ opacity: 0, scale: 0.9, y: placement.upward ? 8 : -8 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.94, transition: { duration: 0.12 } }}
      transition={{ type: 'spring', stiffness: 520, damping: 32 }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="px-2 pb-1 pt-1.5 text-[11px] font-semibold tracking-wide text-ink-3">계절 옷 갈아입기</div>
      {options.map((option) => {
        const selected = value === option.value
        return (
          <button
            key={option.value}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            // 메뉴가 감자 색을 따라가도록 각 항목은 그 계절의 포인트 색을 쓴다
            data-season={option.face}
            onClick={() => {
              onSelect(option.value)
              onClose()
            }}
            className={`flex w-full items-center gap-2.5 rounded-[12px] border-0 px-2 py-[5px] text-left transition-colors ${
              selected ? 'bg-accent-soft' : 'bg-transparent hover:bg-paper-2'
            }`}
          >
            <PotatoFace season={option.face} size={30} />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1 text-[13px] font-semibold leading-tight text-ink">
                {option.title}
                {option.value === 'auto' && <Sparkles size={11} className="text-accent" />}
              </span>
              <span className="block truncate text-[11px] leading-tight text-ink-3">{option.hint}</span>
            </span>
            {selected && <Check size={15} strokeWidth={2.6} className="shrink-0 text-accent" />}
          </button>
        )
      })}

      <div className="mx-2 my-1.5 h-px bg-line" />

      <div className="flex items-baseline justify-between px-2 pb-1 pt-0.5">
        <span className="text-[11px] font-semibold tracking-wide text-ink-3">감자 크기</span>
        <span className="text-[11.5px] font-semibold tabular-nums text-ink-2">{percent}%</span>
      </div>
      <div className="flex items-center gap-1.5 px-1.5">
        <button type="button" aria-label="감자 작게" title="작게" disabled={scale <= POTATO_SCALE_MIN} onClick={() => step(-1)} className={STEP_BUTTON}>
          <Minus size={13} strokeWidth={2.4} />
        </button>
        <input
          type="range"
          aria-label="감자 크기"
          min={POTATO_SCALE_MIN * 100}
          max={POTATO_SCALE_MAX * 100}
          step={SCALE_STEP * 100}
          value={percent}
          onChange={(event) => onScale(Number(event.target.value) / 100)}
          className="size-slider min-w-0 flex-1"
        />
        <button type="button" aria-label="감자 크게" title="크게" disabled={scale >= POTATO_SCALE_MAX} onClick={() => step(1)} className={STEP_BUTTON}>
          <Plus size={13} strokeWidth={2.4} />
        </button>
      </div>
      <p className="m-0 px-2 pb-0.5 pt-1.5 text-[10.5px] leading-snug text-ink-3">감자를 끌어서 옮길 수도 있어요.</p>

      <div className="mx-2 my-1.5 h-px bg-line" />

      {moved && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onResetPosition()
            onClose()
          }}
          className={MENU_ITEM}
        >
          <LocateFixed size={14} />
          원래 자리로 (오른쪽 아래)
        </button>
      )}
      {hasConversation && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onNewChat()
            onClose()
          }}
          className={MENU_ITEM}
        >
          <SquarePen size={14} />새 대화 시작
        </button>
      )}
      {calledAs !== '' && (
        <button
          type="button"
          role="menuitem"
          title={`지금은 ${calledAs}이라고 불러요`}
          onClick={() => {
            onRename()
            onClose()
          }}
          className={MENU_ITEM}
        >
          <PencilLine size={14} />
          부르는 이름 바꾸기
        </button>
      )}
      {mailAccounts !== null && (
        <button
          type="button"
          role="menuitem"
          title={mailAccounts.length === 0 ? '감자가 메일을 보낼 계정을 연결해요' : `연결된 계정: ${mailAccounts.join(', ')}`}
          onClick={() => {
            onMailSetup()
            onClose()
          }}
          className={MENU_ITEM}
        >
          <Mail size={14} />
          {mailAccounts.length === 0 ? '메일 계정 연결' : '메일 계정 관리'}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={onQuit}
        className="flex w-full items-center gap-2 rounded-[11px] border-0 bg-transparent px-2.5 py-[7px] text-left text-[12.5px] font-medium text-ink-2 hover:bg-danger/[0.07] hover:text-danger"
      >
        <Power size={14} />
        감자 재우기 (종료)
      </button>
    </motion.div>
  )
}
