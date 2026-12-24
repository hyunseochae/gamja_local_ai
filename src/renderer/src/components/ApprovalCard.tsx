import { motion } from 'framer-motion'
import { Check, ShieldQuestionMark, TriangleExclamationPoint } from 'lucide-react'
import type { ApprovalDetail, ApprovalRequest } from '@shared/types'
import { TOOL_ICON } from './ToolChip'

function Detail({ detail }: { detail: ApprovalDetail }): React.JSX.Element {
  switch (detail.kind) {
    case 'path':
      return (
        <div className="flex items-baseline gap-2">
          <span className="w-[58px] shrink-0 text-[11px] text-ink-3">{detail.label}</span>
          <code className="selectable min-w-0 flex-1 break-all rounded-[7px] bg-paper-2 px-1.5 py-[3px] font-mono text-[11px] leading-[1.45] text-ink">
            {detail.value}
          </code>
        </div>
      )
    case 'code':
      return (
        <div>
          <div className="mb-1 flex items-baseline justify-between text-[11px] text-ink-3">
            <span>{detail.label}</span>
            {detail.note && <span>{detail.note}</span>}
          </div>
          <pre className="selectable thin-scroll m-0 max-h-[112px] overflow-auto whitespace-pre-wrap break-words rounded-[9px] bg-[#33261c] px-2.5 py-2 font-mono text-[11px] leading-[1.5] text-[#f6ead9]">
            {detail.value === '' ? '(빈 내용)' : detail.value}
          </pre>
        </div>
      )
    case 'text':
      return (
        <div>
          <div className="mb-1 flex items-baseline justify-between text-[11px] text-ink-3">
            <span>{detail.label}</span>
            {detail.note && <span>{detail.note}</span>}
          </div>
          <pre className="selectable thin-scroll m-0 max-h-[168px] overflow-auto whitespace-pre-wrap break-words rounded-[9px] border border-line bg-paper-2 px-2.5 py-2 font-sans text-[12px] leading-[1.55] text-ink">
            {detail.value === '' ? '(빈 내용)' : detail.value}
          </pre>
        </div>
      )
    case 'diff':
      return (
        <div>
          <div className="mb-1 text-[11px] text-ink-3">{detail.label}</div>
          <div className="selectable thin-scroll max-h-[112px] overflow-auto rounded-[9px] border border-line font-mono text-[11px] leading-[1.5]">
            <pre className="m-0 whitespace-pre-wrap break-words bg-danger/[0.08] px-2 py-1 text-danger">
              <span className="select-none opacity-70">− </span>
              {detail.removed === '' ? '(없음)' : detail.removed}
            </pre>
            <pre className="m-0 whitespace-pre-wrap break-words bg-ok/[0.1] px-2 py-1 text-ok">
              <span className="select-none opacity-70">+ </span>
              {detail.added === '' ? '(삭제)' : detail.added}
            </pre>
          </div>
        </div>
      )
    case 'warning':
      return (
        <div className="flex items-start gap-1.5 rounded-[9px] bg-warn/[0.09] px-2 py-1.5 text-[11.5px] leading-snug text-warn">
          <TriangleExclamationPoint size={13} className="mt-px shrink-0" />
          <span>{detail.value}</span>
        </div>
      )
  }
}

interface ApprovalCardProps {
  request: ApprovalRequest
  onRespond: (requestId: string, approved: boolean) => void
}

/**
 * 도구 실행 승인 카드 (Human-in-the-Loop).
 * 실행될 내용을 미리 보여 주고, [승인]을 누르기 전까지는 아무것도 실행되지 않는다.
 */
export function ApprovalCard({ request, onRespond }: ApprovalCardProps): React.JSX.Element {
  const Icon = TOOL_ICON[request.kind]

  return (
    <motion.div
      role="group"
      aria-label={`승인 요청: ${request.title}`}
      className="overflow-hidden rounded-[18px] border border-accent-tint bg-white shadow-card"
      initial={{ opacity: 0, y: 10, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: 'spring', stiffness: 420, damping: 28 }}
    >
      <div className="flex items-center gap-1.5 bg-accent-soft px-3 py-[7px]">
        <ShieldQuestionMark size={15} className="text-accent" strokeWidth={2.2} />
        <span className="text-[12.5px] font-semibold text-accent-deep">허락이 필요해요</span>
        <span className="ml-auto flex items-center gap-1 rounded-full bg-white/80 py-[2px] pl-1.5 pr-2 text-[11px] font-medium text-accent-deep">
          <Icon size={11.5} strokeWidth={2.2} />
          {request.title}
        </span>
      </div>

      <div className="space-y-2 px-3 pb-3 pt-2.5">
        <p className="selectable m-0 text-[13.5px] font-semibold leading-snug text-ink">{request.summary}</p>
        {request.details.map((detail, index) => (
          <Detail key={index} detail={detail} />
        ))}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={() => onRespond(request.requestId, false)}
            className="h-[34px] flex-1 rounded-[11px] border border-line bg-white text-[13px] font-medium text-ink-2 transition-colors hover:bg-paper-2 active:bg-paper-3"
          >
            거절
          </button>
          <button
            type="button"
            onClick={() => onRespond(request.requestId, true)}
            className="flex h-[34px] flex-[1.5] items-center justify-center gap-1 rounded-[11px] border-0 bg-accent text-[13px] font-semibold text-white shadow-[0_3px_8px_-3px_var(--accent)] transition-colors hover:bg-accent-deep active:scale-[0.98]"
          >
            <Check size={15} strokeWidth={2.6} />
            승인
          </button>
        </div>
      </div>
    </motion.div>
  )
}
