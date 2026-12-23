import { motion } from 'framer-motion'
import {
  ArrowUp,
  FolderOpen,
  Info,
  Lock,
  PencilLine,
  RefreshCw,
  Shirt,
  Sparkles,
  Square,
  SquarePen,
  TriangleExclamationPoint,
  X,
  type LucideIcon
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { POTATO_HEADROOM, POTATO_SIDE_MARGIN, type OverlayLayout, type PotatoSize } from '@shared/layout'
import { deviceName } from '@shared/platform'
import { folderName } from '@shared/toolLabels'
import type { Bootstrap, Health, Season } from '@shared/types'
import type { AgentController, ChatItem } from '../hooks/useAgent'
import { SEASON_GREETING, SEASON_ICON } from '../utils/season'
import { ApprovalCard } from './ApprovalCard'
import { Markdown } from './Markdown'
import { PotatoFace } from './SeasonMenu'
import { ToolChip } from './ToolChip'

const PANEL_MARGIN = 14

/** 채팅창이 창 안에서 차지하는 세로 범위. 감자 위에 뜨면 감자 머리까지, 아래에 뜨면 흙 선 밑에서부터. */
export function chatPanelInsets(layout: OverlayLayout, potato: PotatoSize): { top: number; bottom: number } {
  return layout.chat === 'above' ? { top: 12, bottom: potato.height + 12 } : { top: POTATO_HEADROOM + potato.height + 14, bottom: 12 }
}

function IconButton({
  label,
  icon: Icon,
  active,
  onClick
}: {
  label: string
  icon: LucideIcon
  active?: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`grid size-[30px] place-items-center rounded-full border-0 transition-colors ${
        active ? 'bg-accent-tint/70 text-accent-deep' : 'bg-transparent text-ink-2 hover:bg-ink/[0.07] hover:text-ink'
      }`}
    >
      <Icon size={16} strokeWidth={2} />
    </button>
  )
}

function TypingDots(): React.JSX.Element {
  return (
    <div className="flex" aria-label="감자가 생각하는 중">
      <div className="flex items-center gap-1 rounded-[18px] rounded-bl-[6px] bg-paper-2 px-3.5 py-3">
        {[0, 1, 2].map((index) => (
          <span key={index} className="typing-dot block size-[6px] rounded-full bg-ink-3" style={{ animationDelay: `${index * 0.16}s` }} />
        ))}
      </div>
    </div>
  )
}

interface SetupProblem {
  title: string
  body: React.ReactNode
  canRecheck: boolean
}

const CODE_LINE = 'selectable mt-1.5 block rounded-[8px] bg-[#33261c] px-2 py-1.5 font-mono text-[11.5px] text-[#f6ead9]'
const DETAIL_BOX =
  'selectable thin-scroll m-0 mt-1.5 max-h-[84px] overflow-auto whitespace-pre-wrap break-words rounded-[9px] bg-paper-2 px-2 py-1.5 font-mono text-[11px] text-ink-2'

/** Ollama·모델·도구 연결에 문제가 있는지 살핀다. 없으면 null */
function findSetupProblem(bootstrap: Bootstrap | null, health: Health | null): SetupProblem | null {
  const model = health?.ollama.model ?? bootstrap?.model ?? ''

  if (bootstrap?.configError) {
    return {
      title: '설정 파일에 문제가 있어요',
      canRecheck: false,
      body: (
        <>
          <p className="m-0">config.yaml 을 고친 뒤 감자를 다시 실행해 주세요.</p>
          <pre className={DETAIL_BOX}>{bootstrap.configError}</pre>
        </>
      )
    }
  }
  if (!health) return null
  if (!health.ollama.ok) {
    return {
      title: 'Ollama에 연결할 수 없어요',
      canRecheck: true,
      body: (
        <ol className="m-0 list-none space-y-1.5 p-0">
          <li>
            <b className="font-semibold text-ink">1.</b> Ollama(ollama.com)를 설치하고 실행해 주세요.
          </li>
          <li>
            <b className="font-semibold text-ink">2.</b> 터미널에서 모델을 받아 주세요.
            <code className={CODE_LINE}>ollama pull {model}</code>
          </li>
        </ol>
      )
    }
  }
  if (!health.ollama.modelAvailable) {
    return {
      title: '모델이 아직 없어요',
      canRecheck: true,
      body: (
        <>
          <p className="m-0">터미널에서 아래 명령으로 모델을 받아 주세요.</p>
          <code className={CODE_LINE}>ollama pull {model}</code>
        </>
      )
    }
  }
  const broken = health.tools.servers.find((server) => !server.ok)
  if (broken) {
    return {
      title: '파일 도구에 연결하지 못했어요',
      canRecheck: true,
      body: (
        <>
          <p className="m-0">
            MCP 서버 <b className="font-semibold text-ink">{broken.name}</b> 를 시작하지 못했어요. Node.js 가 설치되어 있는지 확인해 주세요.
          </p>
          {broken.error && <pre className={DETAIL_BOX}>{broken.error}</pre>}
        </>
      )
    }
  }
  return null
}

function SetupNotice({
  problem,
  checking,
  onRecheck
}: {
  problem: SetupProblem
  checking: boolean
  onRecheck: () => void
}): React.JSX.Element {
  return (
    <div className="rounded-[18px] border border-warn/25 bg-warn/[0.06] px-3.5 py-3">
      <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
        <TriangleExclamationPoint size={15} className="text-warn" />
        {problem.title}
      </div>
      <div className="mt-1.5 text-[12.5px] leading-[1.5] text-ink-2">{problem.body}</div>
      {problem.canRecheck && (
        <button
          type="button"
          onClick={onRecheck}
          disabled={checking}
          className="mt-2.5 flex h-[30px] items-center gap-1.5 rounded-full border border-line bg-white px-3 text-[12px] font-medium text-ink-2 hover:bg-paper-2 disabled:opacity-60"
        >
          <RefreshCw size={12.5} className={checking ? 'spin' : ''} />
          {checking ? '확인하는 중' : '다시 확인'}
        </button>
      )}
    </div>
  )
}

function Welcome({
  season,
  bootstrap,
  onPick
}: {
  season: Season
  bootstrap: Bootstrap | null
  onPick: (text: string) => void
}): React.JSX.Element {
  const folders = bootstrap?.allowedDirectories ?? []
  const first = folders[0] ? folderName(folders[0]) : '다운로드'
  // 메모는 새 파일을 만들 수 있는 폴더에
  const output = bootstrap?.outputDirectories[0] ?? folders[folders.length - 1]
  const last = output ? folderName(output) : first
  const suggestions: { icon: LucideIcon; text: string }[] = [
    { icon: FolderOpen, text: `${first} 폴더에 뭐가 있는지 보여줘` },
    { icon: Sparkles, text: `${first} 폴더를 종류별로 정리해줘` },
    { icon: PencilLine, text: `${last}에 오늘 할 일 메모 만들어줘` }
  ]

  return (
    <div className="flex min-h-full flex-col justify-center px-1 pb-1 pt-3">
      <p className="m-0 text-[20px] font-bold leading-tight tracking-[-0.02em] text-ink">무엇을 도와드릴까요?</p>
      <p className="m-0 mt-1.5 text-[13px] leading-snug text-ink-2">{SEASON_GREETING[season]}</p>
      <div className="mt-4 flex flex-col gap-1.5">
        {suggestions.map(({ icon: Icon, text }) => (
          <button
            key={text}
            type="button"
            onClick={() => onPick(text)}
            className="group flex items-center gap-2.5 rounded-[14px] border border-line bg-white/75 px-2.5 py-2 text-left text-[12.5px] font-medium text-ink-2 transition-colors hover:border-accent-tint hover:bg-accent-soft hover:text-ink"
          >
            <span className="grid size-[26px] shrink-0 place-items-center rounded-[9px] bg-accent-soft text-accent-deep transition-colors group-hover:bg-white">
              <Icon size={14} strokeWidth={2.1} />
            </span>
            <span className="min-w-0 flex-1 truncate">{text}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

function Message({ item, agent }: { item: ChatItem; agent: AgentController }): React.JSX.Element {
  switch (item.kind) {
    case 'user':
      return (
        <div className="flex justify-end pl-9">
          <div className="selectable whitespace-pre-wrap break-words rounded-[18px] rounded-br-[6px] bg-accent px-3.5 py-2 text-[13.5px] leading-[1.5] text-white">
            {item.text}
          </div>
        </div>
      )
    case 'assistant':
      return (
        <div className="flex pr-6">
          <div
            className={`min-w-0 rounded-[18px] rounded-bl-[6px] bg-paper-2 px-3.5 py-2.5 text-[13.5px] leading-[1.55] text-ink ${
              item.streaming ? 'streaming' : ''
            }`}
          >
            <Markdown text={item.text} />
          </div>
        </div>
      )
    case 'tool':
      if (item.approval && item.status === 'awaiting' && !item.decided) {
        return <ApprovalCard request={item.approval} onRespond={agent.respond} />
      }
      return (
        <ToolChip
          kind={item.toolKind}
          label={item.label}
          status={item.status}
          result={item.result}
          approved={item.decided === 'approved'}
        />
      )
    case 'notice':
      return item.tone === 'error' ? (
        <div className="flex items-start gap-2 rounded-[14px] border border-danger/20 bg-danger/[0.05] px-3 py-2 text-[12.5px] leading-[1.5] text-danger">
          <TriangleExclamationPoint size={14} className="mt-[2px] shrink-0" />
          <span className="selectable min-w-0 whitespace-pre-wrap break-words">{item.text}</span>
        </div>
      ) : (
        <div className="flex items-center justify-center gap-1.5 px-2 text-center text-[11.5px] text-ink-3">
          <Info size={12} className="shrink-0" />
          {item.text}
        </div>
      )
  }
}

interface ChatPopupProps {
  season: Season
  potato: PotatoSize
  layout: OverlayLayout
  bootstrap: Bootstrap | null
  health: Health | null
  checkingHealth: boolean
  onRecheck: () => void
  agent: AgentController
  menuOpen: boolean
  onToggleMenu: () => void
  onClose: () => void
}

/** 감자 위(자리가 없으면 아래)에 뜨는 미니 채팅창: 스트리밍 답변, 도구 실행 내역, 승인 카드 */
export function ChatPopup({
  season,
  potato,
  layout,
  bootstrap,
  health,
  checkingHealth,
  onRecheck,
  agent,
  menuOpen,
  onToggleMenu,
  onClose
}: ChatPopupProps): React.JSX.Element {
  const [draft, setDraft] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  /** 사용자가 위로 올려 보고 있지 않을 때만 새 내용에 맞춰 아래로 따라간다 */
  const stickToBottom = useRef(true)
  const SeasonIcon = SEASON_ICON[season]

  // 꼬리가 감자 머리 한가운데를 가리키도록
  const above = layout.chat === 'above'
  const tailOffset = POTATO_SIDE_MARGIN + potato.width / 2 - PANEL_MARGIN - 8
  const originX = layout.side === 'right' ? `calc(100% - ${tailOffset + 8}px)` : `${tailOffset + 8}px`

  useEffect(() => {
    const timer = window.setTimeout(() => inputRef.current?.focus(), 140)
    return () => window.clearTimeout(timer)
  }, [])

  useLayoutEffect(() => {
    const element = scrollRef.current
    if (element && stickToBottom.current) element.scrollTop = element.scrollHeight
  }, [agent.items, agent.running, health])

  // 입력창 높이를 내용에 맞춘다 (최대 4줄)
  useLayoutEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, 88)}px`
  }, [draft])

  const submit = (text: string): void => {
    if (agent.running || text.trim() === '') return
    stickToBottom.current = true
    setDraft('')
    void agent.send(text)
  }

  /** 이 컴퓨터를 부르는 이름 ("PC" · "Mac") */
  const device = deviceName(bootstrap?.platform ?? '')
  const ollama = health?.ollama
  const ready = ollama?.ok === true && ollama.modelAvailable
  const statusText = !health
    ? '연결 확인하는 중'
    : ready
      ? `${ollama?.model} · 이 ${device} 안에서만 동작`
      : !ollama?.ok
        ? 'Ollama 연결 안 됨'
        : '모델 준비 안 됨'
  const statusDot = !health ? 'bg-ink-3' : ready ? 'bg-ok' : 'bg-warn'

  const problem = findSetupProblem(bootstrap, health)
  const last = agent.items[agent.items.length - 1]
  const showTyping =
    agent.running &&
    agent.pendingApprovals === 0 &&
    !(last?.kind === 'assistant' && last.streaming && last.text !== '') &&
    !(last?.kind === 'tool' && last.status === 'running')

  return (
    <motion.div
      data-interactive
      className="absolute z-10"
      style={{
        left: PANEL_MARGIN,
        right: PANEL_MARGIN,
        ...chatPanelInsets(layout, potato),
        transformOrigin: `${originX} ${above ? '100%' : '0%'}`
      }}
      initial={{ opacity: 0, scale: 0.5, y: above ? 46 : -46 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.6, y: above ? 36 : -36, transition: { duration: 0.17, ease: 'easeIn' } }}
      transition={{ type: 'spring', stiffness: 400, damping: 29, delay: 0.05 }}
    >
      <section
        role="dialog"
        aria-label="감자와 대화"
        className="relative flex h-full flex-col overflow-hidden rounded-[26px] border border-line bg-paper shadow-panel"
      >
        {/* 헤더 */}
        <header className="relative flex shrink-0 items-center gap-2.5 bg-gradient-to-b from-accent-soft to-paper px-3 pb-2 pt-2.5">
          <PotatoFace season={season} size={38} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1 text-[15px] font-bold leading-tight tracking-[-0.01em] text-ink">
              감자
              <SeasonIcon size={13} strokeWidth={2.2} className="text-accent" />
            </div>
            <div className="mt-[3px] flex items-center gap-1.5 text-[11.5px] leading-none text-ink-2">
              <span className={`block size-[6px] shrink-0 rounded-full ${statusDot}`} />
              <span className="truncate">{statusText}</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center">
            <IconButton label="계절 옷 갈아입기" icon={Shirt} active={menuOpen} onClick={onToggleMenu} />
            {agent.items.length > 0 && <IconButton label="새 대화" icon={SquarePen} onClick={agent.reset} />}
            <IconButton label="닫기 (Esc)" icon={X} onClick={onClose} />
          </div>
        </header>

        {/* 대화 */}
        <div
          ref={scrollRef}
          className="chat-scroll min-h-0 flex-1 overflow-y-auto pb-2 pl-3 pr-1.5 pt-1.5"
          onScroll={(event) => {
            const element = event.currentTarget
            stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 28
          }}
        >
          <div className="flex min-h-full flex-col gap-2">
            {problem && <SetupNotice problem={problem} checking={checkingHealth} onRecheck={onRecheck} />}
            {agent.items.length === 0 ? (
              // 준비가 안 됐을 때는 안내만 보여 준다
              !problem && <Welcome season={season} bootstrap={bootstrap} onPick={submit} />
            ) : (
              <>
                {agent.items.map((item) => (
                  <Message key={item.id} item={item} agent={agent} />
                ))}
                {showTyping && <TypingDots />}
              </>
            )}
          </div>
        </div>

        {/* 입력 */}
        <div className="shrink-0 px-3 pb-2.5 pt-1.5">
          <div className="flex items-end gap-1.5 rounded-[22px] border border-line bg-white py-[5px] pl-3.5 pr-[5px] transition-shadow focus-within:border-accent/55 focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
            <textarea
              ref={inputRef}
              rows={1}
              value={draft}
              placeholder="감자에게 부탁해 보세요"
              aria-label="메시지 입력"
              className="thin-scroll max-h-[88px] min-w-0 flex-1 resize-none border-0 bg-transparent py-[6px] text-[13.5px] leading-[1.45] text-ink outline-none placeholder:text-ink-3"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                // 한글 조합 중의 Enter 는 글자 확정이므로 보내지 않는다
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  submit(draft)
                }
              }}
            />
            {agent.running ? (
              <button
                type="button"
                aria-label="멈추기"
                title="멈추기"
                onClick={agent.abort}
                className="grid size-[32px] shrink-0 place-items-center rounded-full border-0 bg-ink text-white transition-colors hover:bg-ink/85"
              >
                <Square size={11} fill="currentColor" strokeWidth={0} />
              </button>
            ) : (
              <button
                type="button"
                aria-label="보내기"
                title="보내기 (Enter)"
                disabled={draft.trim() === ''}
                onClick={() => submit(draft)}
                className="grid size-[32px] shrink-0 place-items-center rounded-full border-0 bg-accent text-white transition-colors hover:bg-accent-deep disabled:bg-paper-3 disabled:text-ink-3"
              >
                <ArrowUp size={17} strokeWidth={2.5} />
              </button>
            )}
          </div>
          <div className="mt-[7px] flex items-center justify-center gap-1 text-[10.5px] leading-none text-ink-3">
            <Lock size={9.5} strokeWidth={2.4} />
            대화와 파일은 이 {device} 밖으로 나가지 않아요
          </div>
        </div>
      </section>

      {/* 감자를 가리키는 꼬리 */}
      <span
        className={`absolute block size-[16px] rotate-45 rounded-[4px] border-line ${
          above ? '-bottom-[7px] border-b border-r bg-paper' : '-top-[7px] border-l border-t bg-accent-soft'
        }`}
        style={{ [layout.side]: tailOffset }}
        aria-hidden="true"
      />
    </motion.div>
  )
}
