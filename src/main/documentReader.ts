/**
 * 문서 읽기 일꾼 — 문서에서 글을 뽑는 일(documents/)을 감자의 본체와 떨어진 스레드에서 돌린다.
 *
 * 남이 만든 파일을 풀어 읽는 일이라 얼마나 걸릴지, 메모리를 얼마나 쓸지 미리 알 수 없다. 본체(Main)에서 하면 그동안
 * 감자가 멈춘다(커서 따라가기 · 클릭 통과가 Main 에서 돈다). 그래서 문서마다 스레드를 하나 띄워 맡기고,
 * 정해 둔 시간을 넘기거나 사용자가 멈추면 그 스레드를 끝낸다. 일꾼은 파일을 읽기만 한다.
 */
import { extractDocument } from './documents/extract'
import { DocumentError, type DocumentText } from './documents/types'

export type DocumentOutcome = { ok: true; document: DocumentText } | { ok: false; message: string }

/** 문서 파일 하나에서 글을 뽑아 온다. 읽지 못하면 이유를 돌려준다 (던지지 않는다) */
export type DocumentReader = (file: string, options: { fromEnd: boolean; maxChars: number }, signal: AbortSignal) => Promise<DocumentOutcome>

/** 이 시간을 넘기면 읽은 데까지만 돌려준다 (일꾼이 스스로 멈춘다) */
export const DOCUMENT_SOFT_LIMIT_MS = 20_000
/** 이 시간을 넘기면 일꾼을 끝낸다 (스스로 멈추지 못한 경우) */
export const DOCUMENT_HARD_LIMIT_MS = 30_000
/** 일꾼이 쓸 수 있는 메모리(JS 힙)의 상한 */
export const DOCUMENT_WORKER_HEAP_MB = 1024

export interface DocumentJob {
  file: string
  fromEnd: boolean
  maxChars: number
  softLimitMs: number
}

/** 일꾼이 돌려주는 답. message 가 null 이면 예상하지 못한 오류다 (내용은 밖으로 내지 않는다) */
export type DocumentReply = { ok: true; document: DocumentText } | { ok: false; message: string | null }

const UNREADABLE = '문서를 풀어 읽는 중에 문제가 생겼습니다 (파일이 깨져 있을 수 있습니다)'
const STOPPED = '읽기를 멈췄습니다'

/** 일꾼 스레드가 하는 일 (documentWorker.ts) */
export async function runDocumentJob(job: DocumentJob): Promise<DocumentReply> {
  try {
    return { ok: true, document: await extractDocument(job.file, { fromEnd: job.fromEnd, maxChars: job.maxChars, deadline: Date.now() + job.softLimitMs }) }
  } catch (error) {
    return { ok: false, message: error instanceof DocumentError ? error.message : null }
  }
}

/** 같은 스레드에서 읽는다 (테스트에서, 그리고 일꾼을 띄울 수 없는 곳에서) */
export const readDocumentInline: DocumentReader = async (file, options) => {
  const reply = await runDocumentJob({ file, fromEnd: options.fromEnd, maxChars: options.maxChars, softLimitMs: DOCUMENT_SOFT_LIMIT_MS })
  return reply.ok ? reply : { ok: false, message: reply.message ?? UNREADABLE }
}

/** 일꾼 스레드에서 쓰는 부분 (node:worker_threads 의 Worker 가 이 꼴이다) */
export interface WorkerLike {
  on(event: 'message', listener: (value: unknown) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  terminate(): unknown
}

/**
 * 문서마다 일꾼 스레드를 하나 띄워 읽는 DocumentReader 를 만든다.
 * @param spawn 일꾼을 띄운다 (index.ts 가 documentWorker 로 만든다)
 */
export function createWorkerReader(
  spawn: (job: DocumentJob) => WorkerLike,
  limits: { softMs: number; hardMs: number } = { softMs: DOCUMENT_SOFT_LIMIT_MS, hardMs: DOCUMENT_HARD_LIMIT_MS }
): DocumentReader {
  return (file, options, signal) =>
    new Promise<DocumentOutcome>((resolve) => {
      if (signal.aborted) {
        resolve({ ok: false, message: STOPPED })
        return
      }
      let worker: WorkerLike
      try {
        worker = spawn({ file, fromEnd: options.fromEnd, maxChars: options.maxChars, softLimitMs: limits.softMs })
      } catch {
        resolve({ ok: false, message: '문서를 읽을 준비를 하지 못했습니다' })
        return
      }
      let settled = false
      const finish = (outcome: DocumentOutcome): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        // 답을 받았든 못 받았든 일꾼은 여기서 끝낸다 (문서 하나에 일꾼 하나)
        void Promise.resolve(worker.terminate()).catch(() => undefined)
        resolve(outcome)
      }
      const onAbort = (): void => finish({ ok: false, message: STOPPED })
      const timer = setTimeout(
        () => finish({ ok: false, message: `문서를 읽는 데 너무 오래 걸려서(${Math.round(limits.hardMs / 1000)}초) 그만두었습니다` }),
        limits.hardMs
      )
      signal.addEventListener('abort', onAbort, { once: true })
      worker.on('message', (value) => {
        const reply = value as DocumentReply
        finish(reply.ok ? reply : { ok: false, message: reply.message ?? UNREADABLE })
      })
      worker.on('error', (error) => {
        const outOfMemory = (error as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY'
        finish({ ok: false, message: outOfMemory ? '문서를 푸는 데 메모리가 너무 많이 들어서 그만두었습니다' : UNREADABLE })
      })
      worker.on('exit', () => finish({ ok: false, message: UNREADABLE }))
    })
}
