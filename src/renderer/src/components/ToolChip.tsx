import {
  Ban,
  Check,
  ChevronRight,
  CloudSun,
  Copy,
  FileText,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Globe,
  Hourglass,
  Image,
  Info,
  LoaderCircle,
  Mail,
  PencilLine,
  Search,
  ShieldX,
  Terminal,
  Trash,
  TriangleExclamationPoint,
  Wrench,
  type LucideIcon
} from 'lucide-react'
import { useState } from 'react'
import type { ToolKind, ToolStatus } from '@shared/types'

export const TOOL_ICON: Record<ToolKind, LucideIcon> = {
  list: FolderOpen,
  read: FileText,
  image: Image,
  write: PencilLine,
  edit: PencilLine,
  mkdir: FolderPlus,
  move: FolderInput,
  copy: Copy,
  delete: Trash,
  search: Search,
  info: Info,
  shell: Terminal,
  weather: CloudSun,
  web: Globe,
  mail: Mail,
  other: Wrench
}

const STATUS_LABEL: Record<ToolStatus, string> = {
  awaiting: '허락 기다리는 중',
  running: '하는 중',
  done: '완료',
  error: '실패',
  blocked: '차단됨',
  denied: '거절됨'
}

function StatusMark({ status }: { status: ToolStatus }): React.JSX.Element {
  switch (status) {
    case 'running':
      return <LoaderCircle size={14} className="spin text-accent" aria-label={STATUS_LABEL.running} />
    case 'awaiting':
      return <Hourglass size={13} className="text-warn" aria-label={STATUS_LABEL.awaiting} />
    case 'done':
      return <Check size={14} strokeWidth={2.6} className="text-ok" aria-label={STATUS_LABEL.done} />
    case 'error':
      return <TriangleExclamationPoint size={14} className="text-danger" aria-label={STATUS_LABEL.error} />
    case 'blocked':
      return <ShieldX size={14} className="text-danger" aria-label={STATUS_LABEL.blocked} />
    case 'denied':
      return <Ban size={13} className="text-ink-3" aria-label={STATUS_LABEL.denied} />
  }
}

interface ToolChipProps {
  kind: ToolKind
  label: string
  status: ToolStatus
  result?: string
  /** 사용자가 승인해서 실행된 호출인가 */
  approved?: boolean
}

/** 감자가 한 일 한 줄. 누르면 결과를 펼쳐 볼 수 있다. */
export function ToolChip({ kind, label, status, result, approved }: ToolChipProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const Icon = TOOL_ICON[kind]
  const failed = status === 'error' || status === 'blocked'
  const muted = status === 'denied'
  const canExpand = typeof result === 'string' && result !== ''
  // 실패·차단은 이유를 바로 보여 준다
  const showResult = canExpand && (expanded || failed)

  return (
    <div
      className={`overflow-hidden rounded-[13px] border text-[12.5px] ${
        failed ? 'border-danger/25 bg-danger/[0.04]' : 'border-line bg-white/70'
      }`}
    >
      <button
        type="button"
        disabled={!canExpand || failed}
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={showResult}
        className="flex w-full items-center gap-2 border-0 bg-transparent px-2 py-[6px] text-left enabled:hover:bg-paper-2/70"
      >
        <span
          className={`grid size-[22px] shrink-0 place-items-center rounded-[7px] ${
            failed ? 'bg-danger/10 text-danger' : 'bg-accent-soft text-accent-deep'
          }`}
        >
          <Icon size={13} strokeWidth={2.1} />
        </span>
        <span className={`min-w-0 flex-1 truncate ${muted ? 'text-ink-3 line-through decoration-ink-3/50' : 'text-ink-2'}`}>
          {label}
        </span>
        {approved && status !== 'denied' && (
          <span className="shrink-0 rounded-full bg-ok/10 px-1.5 py-px text-[10.5px] font-medium text-ok">승인함</span>
        )}
        {(status === 'blocked' || status === 'denied') && (
          <span className={`shrink-0 text-[11px] font-medium ${status === 'blocked' ? 'text-danger' : 'text-ink-3'}`}>
            {STATUS_LABEL[status]}
          </span>
        )}
        <StatusMark status={status} />
        {canExpand && !failed && (
          <ChevronRight size={13} className={`shrink-0 text-ink-3 transition-transform ${expanded ? 'rotate-90' : ''}`} />
        )}
      </button>
      {showResult && (
        <pre
          className={`selectable thin-scroll m-0 max-h-[132px] overflow-auto whitespace-pre-wrap break-words border-t px-2.5 py-2 font-mono text-[11px] leading-[1.5] ${
            failed ? 'border-danger/15 text-danger' : 'border-line bg-paper-2/60 text-ink-2'
          }`}
        >
          {result}
        </pre>
      )}
    </div>
  )
}
