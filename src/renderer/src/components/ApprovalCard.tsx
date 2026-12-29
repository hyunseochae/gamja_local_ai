import { motion } from 'framer-motion'
import { Check, ShieldQuestionMark, TriangleExclamationPoint } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ApprovalDetail, ApprovalEdits, ApprovalField, ApprovalRequest } from '@shared/types'
import { TOOL_ICON } from './ToolChip'

type Editable = Extract<ApprovalDetail, { kind: 'choice' | 'input' }>

/**
 * 고르던 것 · 고치던 글 (요청별). 채팅창은 다른 창을 누르면 닫히고, 다시 열면 카드가 새로 그려진다:
 * 다른 창에서 무언가를 확인하고 돌아왔을 때 고치던 글이 사라지지 않도록 카드 밖에 둔다. 응답하면 지운다.
 */
const drafts = new Map<string, ApprovalEdits>()

/** 이 항목이 비어 있어서 승인할 수 없을 때 보여 줄 말 */
const MISSING: Record<ApprovalField, string> = {
  from: '어느 계정으로 보낼지 골라 주세요.',
  subject: '제목을 적어 주세요.',
  body: '보낼 내용을 적어 주세요.',
  skip: '옮길 파일을 하나 이상 골라 주세요.'
}

/** 지금 값으로는 승인할 수 없는 까닭. 승인할 수 있으면 빈 문자열. (가드도 같은 것을 다시 검사한다) */
function problemOf(detail: Editable, value: string): string {
  if (value.trim() === '') return MISSING[detail.field]
  if (detail.kind === 'input' && value.length > detail.max) return `${detail.label}이 너무 길어요 (${detail.max.toLocaleString('ko-KR')}자까지).`
  return ''
}

const EDIT_FIELD =
  'selectable block w-full min-w-0 rounded-[9px] border border-line bg-white px-2.5 text-[12px] text-ink outline-none placeholder:text-ink-3 focus:border-accent/55 focus:shadow-[0_0_0_3px_var(--accent-soft)]'

/** 고칠 수 있는 글 한 칸. 본문은 내용 길이에 맞춰 늘어나고, 그보다 길면 칸 안에서 스크롤한다 (잘라서 보여 주지 않는다) */
function EditableText({
  detail,
  value,
  onChange
}: {
  detail: Extract<ApprovalDetail, { kind: 'input' }>
  value: string
  onChange: (value: string) => void
}): React.JSX.Element {
  const area = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const element = area.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight + 2, 190)}px`
  }, [value])
  const edited = value !== detail.value

  return (
    <label className="block">
      <span className="mb-1 flex items-baseline justify-between gap-2 text-[11px] text-ink-3">
        <span>
          {detail.label}
          {edited && <span className="ml-1 text-accent-deep">· 고침</span>}
        </span>
        <span className="flex items-baseline gap-2">
          {edited && (
            <button type="button" onClick={() => onChange(detail.value)} className="border-0 bg-transparent p-0 text-[11px] text-ink-3 underline hover:text-ink">
              처음 글로
            </button>
          )}
          <span className={value.length > detail.max ? 'text-danger' : ''}>
            {value.length.toLocaleString('ko-KR')}
            {detail.multiline ? '자' : `/${detail.max}자`}
          </span>
        </span>
      </span>
      {detail.multiline ? (
        <textarea
          ref={area}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          spellCheck={false}
          className={`${EDIT_FIELD} thin-scroll resize-none py-2 font-sans leading-[1.55]`}
        />
      ) : (
        <input value={value} onChange={(event) => onChange(event.target.value)} spellCheck={false} className={`${EDIT_FIELD} h-[30px]`} />
      )}
    </label>
  )
}

/** 승인하기 전에 골라야 하는 값 (보내는 메일 계정). 미리 골라 두지 않는다: 감자가 아니라 사용자가 정한다 */
function Choice({
  detail,
  value,
  onChange
}: {
  detail: Extract<ApprovalDetail, { kind: 'choice' }>
  value: string
  onChange: (value: string) => void
}): React.JSX.Element {
  return (
    <div role="radiogroup" aria-label={detail.label}>
      <div className="mb-1 text-[11px] font-medium text-accent-deep">{detail.label}</div>
      <div className="space-y-1">
        {detail.options.map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={value === option}
            onClick={() => onChange(option)}
            className={`flex w-full items-center gap-2 rounded-[9px] border px-2 py-[5px] text-left transition-colors ${
              value === option ? 'border-accent-tint bg-accent-soft' : 'border-line bg-white hover:bg-paper-2'
            }`}
          >
            <span
              className={`flex h-[13px] w-[13px] shrink-0 items-center justify-center rounded-full border ${value === option ? 'border-accent' : 'border-ink-3'}`}
            >
              {value === option && <span className="h-[7px] w-[7px] rounded-full bg-accent" />}
            </span>
            <code className="min-w-0 flex-1 break-all font-mono text-[11px] leading-[1.45] text-ink">{option}</code>
          </button>
        ))}
      </div>
    </div>
  )
}

/** 뺀 줄 번호들 ("3,7,12") ↔ 집합 */
const parseSkipped = (value: string): Set<number> => new Set(value === '' ? [] : value.split(',').map(Number).filter((index) => Number.isInteger(index) && index >= 0))

/**
 * 옮길 파일을 고르는 목록. 처음에는 모두 골라져 있고, 누르면 그 파일을 뺀다.
 * 목록은 자르지 않는다 (몇백 개여도 칸 안에서 스크롤한다): 무엇이 옮겨지는지 다 보고 승인할 수 있어야 한다.
 */
function Pick({
  detail,
  value,
  onChange
}: {
  detail: Extract<ApprovalDetail, { kind: 'pick' }>
  value: string
  onChange: (value: string) => void
}): React.JSX.Element {
  const skipped = useMemo(() => parseSkipped(value), [value])
  const total = detail.items.length
  const chosen = detail.items.filter((_, index) => !skipped.has(index)).length
  const toggle = (index: number): void => {
    const next = new Set(skipped)
    if (next.has(index)) next.delete(index)
    else next.add(index)
    onChange([...next].sort((a, b) => a - b).join(','))
  }
  const LINK = 'border-0 bg-transparent p-0 text-[11px] text-ink-3 underline hover:text-ink disabled:no-underline disabled:opacity-40'

  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between gap-2 text-[11px] text-ink-3">
        <span>
          {detail.label}
          <span className="ml-1 font-medium text-accent-deep">
            {total.toLocaleString('ko-KR')}개 중 {chosen.toLocaleString('ko-KR')}개
          </span>
        </span>
        <span className="flex shrink-0 items-baseline gap-2">
          <button type="button" onClick={() => onChange('')} disabled={chosen === total} className={LINK}>
            모두 고르기
          </button>
          <button type="button" onClick={() => onChange(detail.items.map((_, index) => index).join(','))} disabled={chosen === 0} className={LINK}>
            모두 빼기
          </button>
        </span>
      </div>
      <div role="group" aria-label={detail.label} className="thin-scroll max-h-[176px] overflow-auto rounded-[9px] border border-line bg-white py-[3px]">
        {detail.items.map((item, index) => {
          const on = !skipped.has(index)
          return (
            <button
              key={index}
              type="button"
              role="checkbox"
              aria-checked={on}
              onClick={() => toggle(index)}
              className="flex w-full items-center gap-2 border-0 bg-transparent px-2 py-[3px] text-left hover:bg-paper-2"
            >
              <span className={`flex h-[13px] w-[13px] shrink-0 items-center justify-center rounded-[4px] border ${on ? 'border-accent bg-accent' : 'border-ink-3 bg-white'}`}>
                {on && <Check size={10} strokeWidth={3.2} className="text-white" />}
              </span>
              <span className={`min-w-0 flex-1 truncate text-[11.5px] leading-[1.5] ${on ? 'text-ink' : 'text-ink-3 line-through'}`} title={item.name}>
                {item.name}
              </span>
              {item.note && <span className="max-w-[42%] shrink-0 truncate text-[10.5px] text-ink-3">{item.note}</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function Detail({ detail, value, onChange }: { detail: ApprovalDetail; value: string; onChange: (value: string) => void }): React.JSX.Element {
  switch (detail.kind) {
    case 'pick':
      return <Pick detail={detail} value={value} onChange={onChange} />
    case 'choice':
      return <Choice detail={detail} value={value} onChange={onChange} />
    case 'input':
      return <EditableText detail={detail} value={value} onChange={onChange} />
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
  /** edits = 카드에서 고른 것 · 고친 것. Main 의 가드가 다시 검사한 뒤에 그대로 실행된다 */
  onRespond: (requestId: string, approved: boolean, edits?: ApprovalEdits) => void
}

/**
 * 도구 실행 승인 카드 (Human-in-the-Loop).
 * 실행될 내용을 미리 보여 주고, [승인]을 누르기 전까지는 아무것도 실행되지 않는다.
 * 메일은 여기서 제목과 내용을 고칠 수 있고, 계정이 둘 이상이면 어느 계정으로 보낼지 골라야 승인할 수 있다.
 * 여러 파일을 옮길 때는 옮길 파일을 여기서 고른다 (뺀 파일은 옮기지 않는다).
 */
export function ApprovalCard({ request, onRespond }: ApprovalCardProps): React.JSX.Element {
  const Icon = TOOL_ICON[request.kind]
  const editable = request.details.filter((detail): detail is Editable => detail.kind === 'choice' || detail.kind === 'input')
  const pick = request.details.find((detail): detail is Extract<ApprovalDetail, { kind: 'pick' }> => detail.kind === 'pick')
  const [edits, setEdits] = useState<ApprovalEdits>(
    () => drafts.get(request.requestId) ?? { ...Object.fromEntries(editable.map((detail) => [detail.field, detail.value])), ...(pick ? { skip: '' } : {}) }
  )
  const change = (field: ApprovalField, value: string): void => {
    setEdits((current) => {
      const next = { ...current, [field]: value }
      drafts.set(request.requestId, next)
      return next
    })
  }
  // 옮길 파일을 모두 뺐으면 승인할 것이 없다
  const nothingPicked = pick !== undefined && pick.items.every((_, index) => parseSkipped(edits.skip ?? '').has(index))
  const problem = editable.map((detail) => problemOf(detail, edits[detail.field] ?? '')).find((text) => text !== '') ?? (nothingPicked ? MISSING.skip : '')
  const respond = (approved: boolean): void => {
    if (approved && problem !== '') return
    drafts.delete(request.requestId)
    onRespond(request.requestId, approved, approved && (editable.length > 0 || pick !== undefined) ? edits : undefined)
  }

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
          <Detail
            key={index}
            detail={detail}
            value={detail.kind === 'choice' || detail.kind === 'input' || detail.kind === 'pick' ? (edits[detail.field] ?? '') : ''}
            onChange={(value) => {
              if (detail.kind === 'choice' || detail.kind === 'input' || detail.kind === 'pick') change(detail.field, value)
            }}
          />
        ))}
        {problem !== '' && (
          <p role="status" className="m-0 break-keep text-[11.5px] font-medium leading-snug text-accent-deep">
            {problem}
          </p>
        )}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={() => respond(false)}
            className="h-[34px] flex-1 rounded-[11px] border border-line bg-white text-[13px] font-medium text-ink-2 transition-colors hover:bg-paper-2 active:bg-paper-3"
          >
            거절
          </button>
          <button
            type="button"
            onClick={() => respond(true)}
            disabled={problem !== ''}
            className="flex h-[34px] flex-[1.5] items-center justify-center gap-1 rounded-[11px] border-0 bg-accent text-[13px] font-semibold text-white shadow-[0_3px_8px_-3px_var(--accent)] transition-colors hover:bg-accent-deep active:scale-[0.98] disabled:bg-paper-3 disabled:text-ink-3 disabled:shadow-none"
          >
            <Check size={15} strokeWidth={2.6} />
            승인
          </button>
        </div>
      </div>
    </motion.div>
  )
}
