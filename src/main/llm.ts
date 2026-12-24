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
  /** 응답이 길이 상한(maxResponseTokens)에 걸려 중간에 끊겼다 */
  truncated?: boolean
}

export interface LlmClient {
  chat(messages: LlmMessage[], tools: LlmTool[], signal: AbortSignal): AsyncIterable<LlmChunk>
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
}

export class OllamaClient implements LlmClient {
  private readonly ollama: Ollama

  constructor(private readonly options: OllamaOptions) {
    this.ollama = new Ollama({ host: options.baseUrl })
  }

  async *chat(messages: LlmMessage[], tools: LlmTool[], signal: AbortSignal): AsyncIterable<LlmChunk> {
    signal.throwIfAborted()
    // 모델을 메모리에 올리는 동안(첫 응답 전)에도 중단할 수 있게 한다.
    const onAbort = (): void => this.ollama.abort()
    signal.addEventListener('abort', onAbort, { once: true })
    let stream: { abort(): void } | undefined
    let completed = false
    try {
      const response = await this.ollama.chat({
        model: this.options.model,
        messages: messages as Message[],
        tools: tools as unknown as Tool[],
        stream: true,
        ...(this.options.think === undefined ? {} : { think: this.options.think }),
        options: {
          temperature: this.options.temperature,
          num_ctx: this.options.numCtx,
          num_predict: this.options.maxResponseTokens,
          // Qwen 권장값. 낮은 temperature 에서 같은 문장을 되풀이하는 것을 줄인다.
          repeat_penalty: 1.05
        }
      })
      stream = response
      for await (const part of response) {
        const message = part.message
        const toolCalls = message?.tool_calls?.map((call) => ({
          name: call.function.name,
          arguments: call.function.arguments as unknown
        }))
        if (message?.content || toolCalls?.length) yield { content: message?.content || undefined, toolCalls }
        if (part.done && part.done_reason === 'length') yield { truncated: true }
      }
      completed = true
    } finally {
      // 받는 쪽이 도중에 그만 읽으면(반복 출력 감지 등) 모델도 생성을 멈추게 한다.
      if (!completed) stream?.abort()
      signal.removeEventListener('abort', onAbort)
    }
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
    return `모델 응답 중 문제가 생겼어요: ${message}`
  }
}
