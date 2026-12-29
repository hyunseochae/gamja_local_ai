import { useCallback, useEffect, useReducer } from 'react'
import type { AgentEvent, ApprovalEdits, ApprovalRequest, ToolKind, ToolStatus } from '@shared/types'

export type ChatItem =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'assistant'; id: string; text: string; streaming: boolean }
  | {
      kind: 'tool'
      id: string
      tool: string
      toolKind: ToolKind
      label: string
      status: ToolStatus
      result?: string
      /** 승인 카드 내용 (승인 대상 도구일 때) */
      approval?: ApprovalRequest
      /** 사용자가 누른 결정 */
      decided?: 'approved' | 'denied'
    }
  | { kind: 'notice'; id: string; tone: 'error' | 'info'; text: string }

interface State {
  items: ChatItem[]
  running: boolean
  runId: string | null
  /** '새 대화'로 버려진 실행. 뒤늦게 도착하는 그 실행의 이벤트는 무시한다 */
  staleRunId: string | null
  /** 감자 말풍선용 진행 문구 */
  status: string
  /** 마지막 실행이 끝난 시각 (끝났다는 말풍선을 띄우는 데 쓴다) */
  finishedAt: number
  finishedReason: 'done' | 'aborted' | 'error' | 'max-iterations' | null
}

type Action =
  | { type: 'event'; event: AgentEvent }
  | { type: 'approval'; request: ApprovalRequest }
  | { type: 'user'; text: string }
  | { type: 'notice'; tone: 'error' | 'info'; text: string }
  | { type: 'decide'; requestId: string; approved: boolean }
  | { type: 'reset' }

let sequence = 0
const nextId = (prefix: string): string => `${prefix}-${++sequence}`

const initial: State = { items: [], running: false, runId: null, staleRunId: null, status: '', finishedAt: 0, finishedReason: null }

function patch(items: ChatItem[], id: string, change: (item: ChatItem) => ChatItem): ChatItem[] {
  return items.map((item) => (item.id === id ? change(item) : item))
}

const stopStreaming = (items: ChatItem[]): ChatItem[] =>
  items.map((item) => (item.kind === 'assistant' && item.streaming ? { ...item, streaming: false } : item))

function reduce(state: State, action: Action): State {
  switch (action.type) {
    case 'reset':
      return { ...initial, staleRunId: state.running ? state.runId : state.staleRunId }
    case 'user':
      return { ...state, items: [...state.items, { kind: 'user', id: nextId('user'), text: action.text }] }
    case 'notice':
      return { ...state, items: [...state.items, { kind: 'notice', id: nextId('notice'), tone: action.tone, text: action.text }] }
    case 'decide':
      return {
        ...state,
        items: state.items.map((item) =>
          item.kind === 'tool' && item.approval?.requestId === action.requestId
            ? { ...item, decided: action.approved ? 'approved' : 'denied' }
            : item
        )
      }
    case 'approval': {
      const { request } = action
      if (state.staleRunId !== null && request.callId.startsWith(`${state.staleRunId}:`)) return state
      if (state.items.some((item) => item.id === request.callId)) {
        return { ...state, items: patch(state.items, request.callId, (item) => (item.kind === 'tool' ? { ...item, approval: request } : item)) }
      }
      return {
        ...state,
        items: [
          ...stopStreaming(state.items),
          { kind: 'tool', id: request.callId, tool: request.tool, toolKind: request.kind, label: request.summary, status: 'awaiting', approval: request }
        ]
      }
    }
    case 'event': {
      const { event } = action
      if (event.runId === state.staleRunId) return state
      switch (event.type) {
        case 'run-start':
          return { ...state, running: true, runId: event.runId, status: '생각하는 중...', finishedReason: null }
        case 'status':
          return { ...state, status: event.text }
        case 'assistant-start':
          return { ...state, items: [...stopStreaming(state.items), { kind: 'assistant', id: event.messageId, text: '', streaming: true }] }
        case 'token':
          return {
            ...state,
            items: patch(state.items, event.messageId, (item) => (item.kind === 'assistant' ? { ...item, text: item.text + event.text } : item))
          }
        case 'assistant-replace':
          // 모델이 본문에 적어 넣은 도구 호출을 걷어 낸 글로 바꾼다. 남는 글이 없으면 말풍선째 없앤다
          return {
            ...state,
            items:
              event.text === ''
                ? state.items.filter((item) => item.id !== event.messageId)
                : patch(state.items, event.messageId, (item) => (item.kind === 'assistant' ? { ...item, text: event.text } : item))
          }
        case 'tool-start':
          if (state.items.some((item) => item.id === event.callId)) {
            return { ...state, items: patch(state.items, event.callId, (item) => (item.kind === 'tool' ? { ...item, status: event.status } : item)) }
          }
          return {
            ...state,
            items: [
              ...stopStreaming(state.items),
              { kind: 'tool', id: event.callId, tool: event.tool, toolKind: event.kind, label: event.label, status: event.status }
            ]
          }
        case 'tool-update':
          // 승인 카드에서 고친 것(옮길 파일을 몇 개 뺐다 · 메일 제목을 고쳤다)이 이름표에도 보이게 한다
          return {
            ...state,
            items: patch(state.items, event.callId, (item) => (item.kind === 'tool' ? { ...item, status: event.status, label: event.label ?? item.label } : item))
          }
        case 'tool-end':
          return {
            ...state,
            items: patch(state.items, event.callId, (item) => (item.kind === 'tool' ? { ...item, status: event.status, result: event.result } : item))
          }
        case 'run-end': {
          let items = stopStreaming(state.items)
            // 답이 한 글자도 오지 않은 빈 말풍선은 지운다
            .filter((item) => !(item.kind === 'assistant' && item.text.trim() === ''))
          if (event.reason === 'error') {
            items = [...items, { kind: 'notice', id: nextId('notice'), tone: 'error', text: event.message ?? '알 수 없는 문제가 생겼어요.' }]
          } else if (event.reason === 'max-iterations' && event.message) {
            items = [...items, { kind: 'notice', id: nextId('notice'), tone: 'info', text: event.message }]
          } else if (event.reason === 'aborted') {
            items = [...items, { kind: 'notice', id: nextId('notice'), tone: 'info', text: '여기서 멈췄어요.' }]
          } else if (event.reason === 'done' && event.message) {
            // 감자의 답을 바로잡는 말 (예: 보냈다고 했지만 메일이 나가지 않았다)
            items = [...items, { kind: 'notice', id: nextId('notice'), tone: 'error', text: event.message }]
          }
          return { ...state, items, running: false, status: '', finishedAt: Date.now(), finishedReason: event.reason }
        }
      }
      return state
    }
  }
}

export interface AgentController {
  items: ChatItem[]
  running: boolean
  status: string
  finishedAt: number
  finishedReason: State['finishedReason']
  /** 승인을 기다리는 카드 수 */
  pendingApprovals: number
  send: (text: string) => Promise<void>
  /** 대화 중간에 안내 한 줄을 끼워 넣는다 (모델에게는 가지 않는다) */
  notify: (text: string) => void
  abort: () => void
  reset: () => void
  respond: (requestId: string, approved: boolean, edits?: ApprovalEdits) => void
}

export function useAgent(): AgentController {
  const [state, dispatch] = useReducer(reduce, initial)

  useEffect(() => {
    const offEvent = window.potato.onAgentEvent((event) => dispatch({ type: 'event', event }))
    const offApproval = window.potato.onApprovalRequest((request) => dispatch({ type: 'approval', request }))
    return () => {
      offEvent()
      offApproval()
    }
  }, [])

  const send = useCallback(async (text: string) => {
    const trimmed = text.trim()
    if (trimmed === '') return
    dispatch({ type: 'user', text: trimmed })
    try {
      const result = await window.potato.sendMessage(trimmed)
      if (!result.ok) dispatch({ type: 'notice', tone: 'error', text: result.error ?? '메시지를 보내지 못했어요.' })
    } catch {
      dispatch({ type: 'notice', tone: 'error', text: '메시지를 보내지 못했어요.' })
    }
  }, [])

  const notify = useCallback((text: string) => dispatch({ type: 'notice', tone: 'info', text }), [])

  const abort = useCallback(() => window.potato.abort(), [])

  const reset = useCallback(() => {
    window.potato.resetConversation()
    dispatch({ type: 'reset' })
  }, [])

  const respond = useCallback((requestId: string, approved: boolean, edits?: ApprovalEdits) => {
    dispatch({ type: 'decide', requestId, approved })
    window.potato.respondApproval(requestId, approved, edits)
  }, [])

  const pendingApprovals = state.items.filter(
    (item) => item.kind === 'tool' && item.status === 'awaiting' && item.approval && !item.decided
  ).length

  return {
    items: state.items,
    running: state.running,
    status: state.status,
    finishedAt: state.finishedAt,
    finishedReason: state.finishedReason,
    pendingApprovals,
    send,
    notify,
    abort,
    reset,
    respond
  }
}
