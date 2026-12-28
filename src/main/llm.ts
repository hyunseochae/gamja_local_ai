/**
 * 로컬 LLM(Ollama) 클라이언트. 에이전트는 LlmClient 인터페이스에만 의존한다.
 * 로컬 전용 원칙: 접속 주소는 config 에서 루프백으로 검증된 baseUrl 뿐이다.
 */
import { Ollama, type Message, type Tool } from 'ollama'
import type { Health } from '@shared/types'

export interface LlmToolCall {
  name: string
  arguments: unknown
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[]
  tool_name?: string
}

export interface LlmTool {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export interface LlmChunk {
  content?: string
  toolCalls?: LlmToolCall[]
  /** 응답이 길이 상한(maxResponseTokens)에 걸리거나, 컨텍스트가 꽉 차서 중간에 끊겼다 */
  truncated?: boolean
  /**
   * 이 요청에 든 토큰 수. 요청이 끝날 때 한 번 온다.
   * promptTokens 는 보낸 글 전체(시스템 프롬프트 · 도구 목록 · 대화)의 토큰 수다 — 앞부분이 이미 읽혀 있어도 전체 수가 온다
   * (실측 Ollama 0.40: 같은 글을 두 번 보내도 두 번 다 1,700). outputTokens 는 모델이 만든 답의 토큰 수.
   */
  usage?: { promptTokens: number; outputTokens: number }
}

export interface LlmClient {
  chat(messages: LlmMessage[], tools: LlmTool[], signal: AbortSignal): AsyncIterable<LlmChunk>
  /**
   * 모델을 미리 메모리에 올리고, 곧 보낼 요청과 앞부분이 같은 글(시스템 프롬프트 · 도구 목록 · 지금까지의 대화)을 미리 읽혀 둔다.
   * 답은 만들지 않는다. 실패해도 조용히 끝난다 — 진짜 요청이 같은 문제를 사용자에게 알린다.
   */
  warm?(messages: LlmMessage[], tools: LlmTool[]): Promise<void>
  /**
   * 이미지 한 장과 물음을 건네고 답(글)을 받는다. 대화 기록과는 별개의 한 번짜리 요청이다.
   * 이미지는 이 PC 의 Ollama 로만 간다.
   */
  describeImage?(image: Buffer, question: string, signal: AbortSignal): Promise<string>
  /** 지금 모델이 이미지를 볼 수 있는가. 아직 알아내지 못했으면(Ollama 가 꺼져 있다 · 모델이 없다) null */
  vision?(): Promise<boolean | null>
  health(): Promise<Health['ollama']>
  /** 오류를 사용자에게 보여 줄 한국어 문장으로 바꾼다. */
  describeError(error: unknown): string
}

export interface OllamaOptions {
  baseUrl: string
  model: string
  temperature: number
  numCtx: number
  /** 한 번의 응답에서 만들 수 있는 최대 토큰 수. 모델이 같은 말을 끝없이 이어 가는 것을 막는다. */
  maxResponseTokens: number
  /**
   * 답하기 전에 속으로 생각하는 기능(thinking)을 켤지. 없으면 요청에 넣지 않는다(그 모델의 기본값대로).
   * Gemma 4 는 기본이 켜짐이라 그대로 두면 첫 글자까지 5초쯤 걸린다 — false 를 보내면 바로 답한다.
   */
  think?: boolean
  /** 이미지를 볼 수 있는 모델인지. 없으면 Ollama 에 물어본다 */
  vision?: boolean
  /** 마지막으로 쓴 뒤 모델을 메모리에 남겨 두는 시간 ("30m" 등). 없으면 요청에 넣지 않는다(Ollama 의 기본값 5분) */
  keepAlive?: string
}

/**
 * keepAlive("30m" · "2h" · "90s" · "-1") → 밀리초. "-1"(끌 때까지)은 Infinity, 적지 않았으면 Ollama 의 기본값인 5분.
 */
export function keepAliveMs(keepAlive: string | undefined): number {
  if (keepAlive === undefined) return 5 * 60 * 1000
  if (keepAlive === '-1') return Infinity
  const match = /^(\d+)([smh])$/.exec(keepAlive)
  if (!match) return 5 * 60 * 1000
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as 's' | 'm' | 'h']
}

/** 이미지 설명 한 번에 만들 수 있는 최대 토큰 수 (두세 문장 + 옮겨 적은 글자) */
const IMAGE_ANSWER_TOKENS = 500

/**
 * 모델을 메모리에 올리다 실패했을 때 Ollama 가 돌려주는 글. 실제로 본 것(Windows, 다른 프로그램들이 메모리를 거의 다 쓰고 있을 때):
 * "llama-server startup failed … reported out-of-memory during startup: CUDA error: out of memory" ·
 * "llama-server process has terminated: exit status 0xc0000409 …: CUDA error: shared object initialization failed"
 */
const LOAD_FAILURE = /out[- ]of[- ]memory|CUDA error|llama-server (startup failed|process has terminated)/i
/** 올리다 실패한 뒤 다시 해 보기 전에 기다리는 시간 */
const LOAD_RETRY_DELAY_MS = 1500

function isLoadFailure(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message
  return typeof message === 'string' && LOAD_FAILURE.test(message)
}

/** ms 만큼 기다린다. 그사이 멈추기 신호가 오면 그만둔다 */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      if (signal.aborted) reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      else resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

export class OllamaClient implements LlmClient {
  private readonly ollama: Ollama
  /** 미리 깨우는 요청만 보내는 연결. 답을 멈출 때(abort) 함께 끊기지 않게 따로 둔다 */
  private readonly warmer: Ollama

  constructor(private readonly options: OllamaOptions) {
    this.ollama = new Ollama({ host: options.baseUrl })
    this.warmer = new Ollama({ host: options.baseUrl })
  }

  /** 모든 요청에 똑같이 붙이는 값: 생각 기능을 켤지, 모델을 메모리에 얼마나 남겨 둘지 (설정에 적었을 때만) */
  private get common(): { think?: boolean; keep_alive?: string } {
    return {
      ...(this.options.think === undefined ? {} : { think: this.options.think }),
      ...(this.options.keepAlive === undefined ? {} : { keep_alive: this.options.keepAlive })
    }
  }

  /**
   * 실측(Windows, RTX 5060 Laptop, gemma4:e4b, 2026-12-28): 모델이 내려가 있을 때 말을 걸면 첫 글자까지 13.7~15.4초
   * (그중 1.0초가 시스템 프롬프트와 도구 목록 3,699토큰을 읽는 시간이고 나머지는 모델을 올리는 시간),
   * 모델이 올라와 있고 앞부분이 읽혀 있으면 0.1~0.6초. 그래서 사용자가 글을 쓰는 동안 이 둘을 미리 해 둔다.
   * 깨우고 20초 뒤에 말을 걸면 첫 글자까지 0.6초였고, 3초 · 8초 뒤에 걸면 올리는 일이 끝나기를 15~18초 더 기다렸다
   * (그날은 다른 프로그램들이 메모리를 거의 다 써서 올리는 데만 15~29초가 걸렸다).
   *
   * 모델을 올릴 때 쓰는 값(num_ctx)은 chat 과 똑같이 보낸다 — 다르면 Ollama 가 모델을 내렸다가 다시 올린다.
   * 토큰은 하나만 만들게 한다(0 은 "제한 없음"으로 읽는 판이 있다).
   */
  async warm(messages: LlmMessage[], tools: LlmTool[]): Promise<void> {
    try {
      await this.warmer.chat({
        model: this.options.model,
        messages: messages as Message[],
        tools: tools as unknown as Tool[],
        stream: false,
        ...this.common,
        options: { temperature: this.options.temperature, num_ctx: this.options.numCtx, num_predict: 1, repeat_penalty: 1.05 }
      })
    } catch {
      // Ollama 가 꺼져 있거나 모델이 없다: 사용자가 말을 걸면 그때 알려 준다
    }
  }

  async *chat(messages: LlmMessage[], tools: LlmTool[], signal: AbortSignal): AsyncIterable<LlmChunk> {
    signal.throwIfAborted()
    // 모델을 메모리에 올리는 동안(첫 응답 전)에도 중단할 수 있게 한다.
    const onAbort = (): void => this.ollama.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    let stream: { abort(): void } | undefined
    let completed = false
    try {
      const request = () =>
        this.ollama.chat({
          model: this.options.model,
          messages: messages as Message[],
          tools: tools as unknown as Tool[],
          stream: true,
          ...this.common,
          options: {
            temperature: this.options.temperature,
            num_ctx: this.options.numCtx,
            num_predict: this.options.maxResponseTokens,
            // Qwen 권장값. 낮은 temperature 에서 같은 문장을 되풀이하는 것을 줄인다.
            repeat_penalty: 1.05
          }
        })
      let response: Awaited<ReturnType<typeof request>>
      try {
        response = await request()
      } catch (error) {
        // 모델을 메모리에 올리다 실패했다: 한 번만 다시 해 본다.
        // 실측(Windows, 메모리가 거의 찬 PC, 2026-12-28): 모델을 올린 12번 가운데 4번이 이렇게 실패했고,
        // 실패한 지 몇 초 안에 다시 한 2번은 모두 올라갔다 (2분 반 뒤에 다시 한 1번은 또 실패했다).
        // 실패한 시도 뒤에 Windows 의 커밋 한도가 28.6GB → 32.2GB 로 늘어 있었다 — 그사이 가상 메모리가 늘어난 것으로 보인다.
        if (signal.aborted || !isLoadFailure(error)) throw error
        await pause(LOAD_RETRY_DELAY_MS, signal)
        response = await request()
      }
      stream = response
      for await (const part of response) {
        const message = part.message
        const toolCalls = message?.tool_calls?.map((call) => ({
          name: call.function.name,
          arguments: call.function.arguments as unknown
        }))
        if (message?.content || toolCalls?.length) yield { content: message?.content || undefined, toolCalls }
        if (part.done) {
          const usage = typeof part.prompt_eval_count === 'number' ? { promptTokens: part.prompt_eval_count, outputTokens: part.eval_count ?? 0 } : undefined
          if (part.done_reason === 'length') yield { truncated: true, usage }
          else if (usage) yield { usage }
        }
      }
      completed = true
    } finally {
      // 받는 쪽이 도중에 그만 읽으면(반복 출력 감지 등) 모델도 생성을 멈추게 한다.
      if (!completed) stream?.abort()
      signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * 이미지를 보여 주고 설명을 받는다 (imageTools.ts 의 describe_image).
   * 올릴 때 쓰는 값(num_ctx)은 chat 과 같게 보낸다 — 다르면 Ollama 가 모델을 내렸다가 다시 올린다.
   */
  async describeImage(image: Buffer, question: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const onAbort = (): void => this.ollama.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const response = await this.ollama.chat({
        model: this.options.model,
        messages: [{ role: 'user', content: question, images: [image.toString('base64')] }],
        stream: true,
        ...this.common,
        options: { temperature: this.options.temperature, num_ctx: this.options.numCtx, num_predict: IMAGE_ANSWER_TOKENS, repeat_penalty: 1.05 }
      })
      let text = ''
      for await (const part of response) {
        signal.throwIfAborted()
        text += part.message?.content ?? ''
      }
      return text
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** 알아낸 답은 기억해 둔다 (모델은 앱을 다시 켜야 바뀐다). 알아내지 못했으면 다음에 다시 묻는다 */
  private visionKnown: boolean | null = null

  async vision(): Promise<boolean | null> {
    if (this.options.vision !== undefined) return this.options.vision
    if (this.visionKnown !== null) return this.visionKnown
    try {
      const info = await this.ollama.show({ model: this.options.model })
      this.visionKnown = Array.isArray(info.capabilities) && info.capabilities.includes('vision')
    } catch {
      return null
    }
    return this.visionKnown
  }

  async health(): Promise<Health['ollama']> {
    const { baseUrl, model } = this.options
    try {
      const { models } = await this.ollama.list()
      const wanted = model.includes(':') ? model : `${model}:latest`
      const modelAvailable = models.some((item) => item.name === wanted || item.model === wanted)
      return {
        ok: true,
        modelAvailable,
        model,
        baseUrl,
        message: modelAvailable ? undefined : `모델 "${model}"이(가) 아직 없어요.`
      }
    } catch (error) {
      return { ok: false, modelAvailable: false, model, baseUrl, message: this.describeError(error) }
    }
  }

  describeError(error: unknown): string {
    const { baseUrl, model } = this.options
    const err = (error ?? {}) as { message?: string; status_code?: number; cause?: { code?: string } }
    const message = typeof err.message === 'string' ? err.message : String(error)
    if (err.cause?.code === 'ECONNREFUSED' || /fetch failed|ECONNREFUSED|ENOTFOUND|socket hang up/i.test(message)) {
      return `Ollama(${baseUrl})에 연결할 수 없어요. Ollama가 켜져 있는지 확인해 주세요.`
    }
    if (/does not support tools/i.test(message)) {
      return `모델 "${model}"은(는) 도구 호출을 지원하지 않아요. config.yaml 의 llm.model 을 qwen2.5:7b 같은 Tool Calling 지원 모델로 바꿔 주세요.`
    }
    if (/does not support thinking/i.test(message)) {
      return `모델 "${model}"에는 생각 기능이 없어요. 설정의 llm.think 줄을 지워 주세요.`
    }
    if (err.status_code === 404 || /not found/i.test(message)) {
      return `모델 "${model}"이(가) 설치되어 있지 않아요. 터미널에서 \`ollama pull ${model}\` 을 실행해 주세요.`
    }
    // 모델을 메모리에 올리다 실패했다 (한 번 다시 해 본 뒤에도)
    if (LOAD_FAILURE.test(message)) {
      return '모델을 메모리에 올리지 못했어요. PC 의 메모리가 모자랄 때 생기는 일이에요 — 쓰지 않는 프로그램을 닫고 다시 말해 주세요.'
    }
    return `모델 응답 중 문제가 생겼어요: ${message}`
  }
}
