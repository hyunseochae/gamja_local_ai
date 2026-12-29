/**
 * 임베딩 — 글을 "뜻이 가까우면 가까운 자리에 놓이는" 숫자 줄(벡터)로 바꾼다. 이 PC 의 Ollama 만 쓴다 (로컬 전용 원칙).
 *
 * 문서의 글과 사용자의 물음이 여기로 들어가지만 localhost 를 벗어나지 않는다. 주소는 설정에서 localhost 만 받는다 (config.ts).
 */
import { Ollama } from 'ollama'
import { normalize } from './search'

export type EmbedKind = 'query' | 'document'

export interface Embedder {
  /** 임베딩 모델 이름 (색인을 만든 모델과 다르면 색인을 새로 만든다) */
  readonly model: string
  /** 글마다 길이 1 로 맞춘 벡터를 돌려준다. title 은 문서 조각일 때 그 문서의 이름 */
  embed(texts: readonly string[], kind: EmbedKind, title?: string, signal?: AbortSignal): Promise<Float32Array[]>
  /** 이 모델이 Ollama 에 있는가. Ollama 가 꺼져 있어 알 수 없으면 null */
  available(): Promise<boolean | null>
}

/**
 * 모델마다 권하는 머리말. embeddinggemma 는 물음과 문서를 다른 머리말로 구분하도록 배웠다 (모델 설명서의 권장 형식).
 * 그 밖의 모델(bge-m3 등)은 머리말 없이 문서 이름만 앞줄에 둔다.
 * 실측(이 저장소의 한국어 물음 44개): 문서 이름을 넣으면 3위 안에 답이 든 물음이 42 → 43개.
 */
export function embeddingInput(model: string, kind: EmbedKind, text: string, title = ''): string {
  if (model.startsWith('embeddinggemma')) {
    return kind === 'query' ? `task: search result | query: ${text}` : `title: ${title === '' ? 'none' : title} | text: ${text}`
  }
  return kind === 'query' || title === '' ? text : `${title}\n${text}`
}

/**
 * 뜻으로 찾은 조각 가운데 이보다 덜 가까운(유사도가 낮은) 것은 버린다. 유사도의 눈금은 모델마다 달라서 모델별로 둔다.
 * 실측(embeddinggemma, 한국어 문서 29개 · 조각 756개): 물음 44개에서 답이 든 조각의 유사도는 0.40~0.69 였고,
 * 문서에 없는 것을 물은 10개("고양이 사료 추천" 등)의 가장 가까운 조각은 0.19~0.39 였다.
 * 0.36 이면 답은 하나도 잃지 않고, 없는 것을 물은 10개 가운데 9개는 결과가 나오지 않는다.
 * 재 보지 않은 모델은 걸러 내지 않는다 (0).
 */
export function similarityFloor(model: string): number {
  return model.startsWith('embeddinggemma') ? 0.36 : 0
}

export interface OllamaEmbedderOptions {
  baseUrl: string
  model: string
  /** 마지막으로 쓴 뒤 모델을 메모리에 남겨 두는 시간. 적지 않으면 Ollama 의 기본값(5분) */
  keepAlive?: string
}

export function createOllamaEmbedder(options: OllamaEmbedderOptions): Embedder {
  const ollama = new Ollama({ host: options.baseUrl })
  return {
    model: options.model,
    async embed(texts, kind, title, signal) {
      if (texts.length === 0) return []
      signal?.throwIfAborted()
      const onAbort = (): void => ollama.abort()
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const response = await ollama.embed({
          model: options.model,
          input: texts.map((text) => embeddingInput(options.model, kind, text, title)),
          // 모델이 한 번에 읽을 수 있는 길이를 넘는 글은 뒤를 잘라 읽는다 (조각은 그보다 짧게 나눠 둔다)
          truncate: true,
          ...(options.keepAlive === undefined ? {} : { keep_alive: options.keepAlive })
        })
        signal?.throwIfAborted()
        if (!Array.isArray(response.embeddings) || response.embeddings.length !== texts.length) throw new Error('임베딩 모델이 글의 수만큼 답하지 않았습니다')
        return response.embeddings.map((vector) => normalize(Float32Array.from(vector)))
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
    async available() {
      try {
        const { models } = await ollama.list()
        const wanted = options.model.includes(':') ? options.model : `${options.model}:latest`
        return models.some((item) => item.name === wanted || item.model === wanted)
      } catch {
        return null
      }
    }
  }
}
