/**
 * Ollama 클라이언트 — 오류를 사용자에게 보여 줄 말로 바꾸는 부분과, 모델을 올리다 실패했을 때 다시 해 보는 부분.
 * 실제 Ollama 에는 접속하지 않는다: 이 PC 안(127.0.0.1)에 정해진 대답만 하는 서버를 잠깐 띄운다.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { keepAliveMs, OllamaClient, type LlmChunk } from '../src/main/llm'

const LOAD_ERROR = 'llama-server startup failed before projector CPU offload retry: llama-server reported out-of-memory during startup: CUDA error\nCUDA error: out of memory'

let server: http.Server | undefined
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())))

/** replies 를 차례로 돌려주는 가짜 Ollama. 글이면 500 오류, 배열이면 그 글들을 스트림으로 준다 */
async function fakeOllama(
  replies: (string | string[])[],
  options: { keepAlive?: string } = {}
): Promise<{ client: OllamaClient; requests: () => number; bodies: Record<string, unknown>[] }> {
  let count = 0
  const bodies: Record<string, unknown>[] = []
  server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
    request.on('end', () => {
      bodies.push(JSON.parse(body || '{}') as Record<string, unknown>)
      const reply = replies[Math.min(count++, replies.length - 1)]
      if (typeof reply === 'string') {
        response.writeHead(500, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: reply }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      for (const content of reply) response.write(JSON.stringify({ model: 'x', message: { role: 'assistant', content }, done: false }) + '\n')
      response.end(JSON.stringify({ model: 'x', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' }) + '\n')
    })
  })
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    client: new OllamaClient({ baseUrl: `http://127.0.0.1:${port}`, model: 'x', temperature: 0.2, numCtx: 8192, maxResponseTokens: 256, ...options }),
    requests: () => count,
    bodies
  }
}

async function collect(stream: AsyncIterable<LlmChunk>): Promise<string> {
  let text = ''
  for await (const chunk of stream) text += chunk.content ?? ''
  return text
}

describe('모델을 메모리에 남겨 두는 시간 (llm.keepAlive)', () => {
  it('설정에 적었을 때만 요청에 넣는다', async () => {
    const plain = await fakeOllama([['네.']])
    await collect(plain.client.chat([{ role: 'user', content: '안녕' }], [], new AbortController().signal))
    expect(plain.bodies[0]).not.toHaveProperty('keep_alive')
    await new Promise<void>((resolve) => server?.close(() => resolve()))

    const kept = await fakeOllama([['네.']], { keepAlive: '30m' })
    await collect(kept.client.chat([{ role: 'user', content: '안녕' }], [], new AbortController().signal))
    expect(kept.bodies[0]).toMatchObject({ keep_alive: '30m', stream: true, options: { num_ctx: 8192, num_predict: 256 } })
  })

  it('미리 깨우는 요청은 진짜 요청과 같은 값으로 올리되, 토큰은 하나만 만든다', async () => {
    const { client, bodies } = await fakeOllama([['']], { keepAlive: '2h' })
    await client.warm([{ role: 'system', content: 'system' }, { role: 'user', content: '.' }], [])
    expect(bodies[0]).toMatchObject({ keep_alive: '2h', stream: false, options: { num_ctx: 8192, num_predict: 1 } })
  })

  it('얼마 동안 남아 있는지 셈한다', () => {
    expect(keepAliveMs(undefined)).toBe(5 * 60 * 1000)
    expect(keepAliveMs('30m')).toBe(30 * 60 * 1000)
    expect(keepAliveMs('2h')).toBe(2 * 60 * 60 * 1000)
    expect(keepAliveMs('90s')).toBe(90 * 1000)
    expect(keepAliveMs('-1')).toBe(Infinity)
    expect(keepAliveMs('soon')).toBe(5 * 60 * 1000)
  })
})

describe('모델을 올리다 실패하면 한 번 다시 해 본다', () => {
  it('다시 했을 때 올라가면 사용자는 오류를 보지 않는다', async () => {
    const { client, requests } = await fakeOllama([LOAD_ERROR, ['안녕', '하세요.']])
    expect(await collect(client.chat([{ role: 'user', content: '안녕' }], [], new AbortController().signal))).toBe('안녕하세요.')
    expect(requests()).toBe(2)
  })

  it('다시 해도 실패하면 그 오류를 알린다 (끝없이 되풀이하지 않는다)', async () => {
    const { client, requests } = await fakeOllama([LOAD_ERROR])
    const failed = collect(client.chat([{ role: 'user', content: '안녕' }], [], new AbortController().signal))
    await expect(failed).rejects.toThrow(/out of memory/)
    expect(requests()).toBe(2)
    expect(client.describeError(await failed.catch((error: unknown) => error))).toContain('모델을 메모리에 올리지 못했어요')
  })

  it('다른 오류는 다시 하지 않는다', async () => {
    const { client, requests } = await fakeOllama(['model "x" not found, try pulling it first'])
    await expect(collect(client.chat([{ role: 'user', content: '안녕' }], [], new AbortController().signal))).rejects.toThrow(/not found/)
    expect(requests()).toBe(1)
  })

  it('기다리는 동안 멈추기를 누르면 다시 하지 않는다', async () => {
    const { client, requests } = await fakeOllama([LOAD_ERROR, ['늦은 답']])
    const controller = new AbortController()
    const running = collect(client.chat([{ role: 'user', content: '안녕' }], [], controller.signal))
    setTimeout(() => controller.abort(), 300)
    await expect(running).rejects.toThrow()
    expect(requests()).toBe(1)
  })
})

const llm = new OllamaClient({ baseUrl: 'http://localhost:11434', model: 'gemma4:e4b-it-qat', temperature: 0.2, numCtx: 8192, maxResponseTokens: 2048 })

describe('모델 오류를 알리는 말', () => {
  it('모델을 메모리에 올리지 못했을 때는 무엇을 하면 되는지 알려 준다 (Windows 에서 실제로 본 오류들)', () => {
    const seen = [
      'llama-server startup failed before projector CPU offload retry: llama-server reported out-of-memory during startup: CUDA error\nCUDA error: out of memory; error stopping failed process: TerminateProcess: Access is denied.',
      'llama-server process has terminated: exit status 0xc0000409: The system detected an overrun of a stack-based buffer in this application.: CUDA error: shared object initialization failed'
    ]
    for (const message of seen) {
      const said = llm.describeError(new Error(message))
      expect(said).toContain('모델을 메모리에 올리지 못했어요')
      expect(said).toContain('프로그램을 닫고')
      // 알아볼 수 없는 영어 오류를 그대로 보여 주지 않는다
      expect(said).not.toContain('llama-server')
    }
  })

  it('다른 오류는 전과 같이 알린다', () => {
    expect(llm.describeError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toContain('Ollama가 켜져 있는지')
    expect(llm.describeError(new Error('registry.ollama.ai/library/x does not support tools'))).toContain('도구 호출을 지원하지 않아요')
    expect(llm.describeError(Object.assign(new Error('model "gemma4:e4b-it-qat" not found'), { status_code: 404 }))).toContain('ollama pull gemma4:e4b-it-qat')
    expect(llm.describeError(new Error('뭔가 다른 문제'))).toBe('모델 응답 중 문제가 생겼어요: 뭔가 다른 문제')
  })

  it('이미지를 볼 수 있는지는 설정에 적었으면 묻지 않고 그 값을 쓴다', async () => {
    const options = { baseUrl: 'http://localhost:11434', model: 'x', temperature: 0.2, numCtx: 8192, maxResponseTokens: 2048 }
    expect(await new OllamaClient({ ...options, vision: true }).vision()).toBe(true)
    expect(await new OllamaClient({ ...options, vision: false }).vision()).toBe(false)
  })
})
