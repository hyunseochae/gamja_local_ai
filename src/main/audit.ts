/**
 * 감사 로그 — 모든 도구 호출(실행·차단·거절)을 logs/audit.log 에 한 줄 JSON 으로 남긴다.
 * 사용자가 답 속의 링크를 눌러 브라우저로 연 주소도 open_link 로 남긴다 (auto = 바로 열림, approved = 주소를 확인한 뒤 열림).
 * 로컬 파일에만 기록하며 어디로도 전송하지 않는다.
 */
import fs from 'node:fs'
import path from 'node:path'

export interface AuditEntry {
  tool: string
  args: Record<string, unknown>
  /** auto = 승인 불필요, approved = 사용자 승인, denied = 사용자 거절, blocked = 가드 차단 */
  decision: 'auto' | 'approved' | 'denied' | 'blocked'
  outcome: 'ok' | 'error' | 'not-run'
  detail?: string
  durationMs?: number
}

const MAX_STRING = 300

/** 파일 내용처럼 긴 인자는 앞부분만 남긴다. */
function abbreviate(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}… (+${value.length - MAX_STRING}자)` : value
  }
  if (depth >= 4 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => abbreviate(item, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, abbreviate(item, depth + 1)]))
}

export class AuditLog {
  constructor(readonly filePath: string) {}

  record(entry: AuditEntry): void {
    const line = JSON.stringify({
      time: new Date().toISOString(),
      tool: entry.tool,
      decision: entry.decision,
      outcome: entry.outcome,
      durationMs: entry.durationMs,
      args: abbreviate(entry.args),
      detail: typeof entry.detail === 'string' ? abbreviate(entry.detail) : undefined
    })
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      fs.appendFileSync(this.filePath, line + '\n', 'utf8')
    } catch (error) {
      console.error('[audit] 로그를 기록하지 못했습니다:', error)
    }
  }
}
