/**
 * 이미지 보기(describe_image) — 파일을 알아보는 부분과, 가드 · 도구 레지스트리 · 에이전트에 붙었을 때의 흐름.
 * 실제 모델은 쓰지 않는다: 이미지를 "보는" 일(ImageDependencies.describe)만 가짜로 바꾼다.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentEvent } from '../src/shared/types'
import { Agent } from '../src/main/agent'
import { AuditLog } from '../src/main/audit'
import { Guard, normalizeAllowedDirectories, normalizeReadBlocked, type GuardPolicy } from '../src/main/guard'
import { describeImage, IMAGE_LIMIT_BYTES, IMAGE_MAX_SIDE, sniffImage, type ImageDependencies } from '../src/main/imageTools'
import type { LlmChunk, LlmClient, LlmMessage } from '../src/main/llm'
import type { McpManager } from '../src/main/mcpManager'
import { buildSystemPrompt } from '../src/main/prompt'
import { readTextFile } from '../src/main/readTools'
import { ToolRegistry, createBuiltinTools, type ImageRunner } from '../src/main/tools'
import { describeTool } from '../src/shared/toolLabels'

let root: string
let allowed: string
let outside: string

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-image-')))
  allowed = path.join(root, 'allowed')
  outside = path.join(root, 'outside')
  fs.mkdirSync(allowed)
  fs.mkdirSync(path.join(root, 'secret'), { recursive: true })
  fs.mkdirSync(outside)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

// ── 테스트용 이미지 머리말 (그림 내용은 없다: 형식과 크기를 알아보는 데 필요한 앞부분만) ──

function png(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'latin1')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

function jpeg(width: number, height: number): Buffer {
  // SOI · APP0(JFIF) · DQT(빈 것) · SOF0
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00])
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])])
}

function gif(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(13)
  buffer.write('GIF89a', 0, 'latin1')
  buffer.writeUInt16LE(width, 6)
  buffer.writeUInt16LE(height, 8)
  return buffer
}

function bmp(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(54)
  buffer.write('BM', 0, 'latin1')
  buffer.writeUInt32LE(40, 14)
  buffer.writeInt32LE(width, 18)
  // 위에서부터 저장한 비트맵은 높이가 음수다
  buffer.writeInt32LE(-height, 22)
  return buffer
}

function webp(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(30)
  buffer.write('RIFF', 0, 'latin1')
  buffer.write('WEBP', 8, 'latin1')
  buffer.write('VP8X', 12, 'latin1')
  buffer.writeUIntLE(width - 1, 24, 3)
  buffer.writeUIntLE(height - 1, 27, 3)
  return buffer
}

const put = (name: string, content: Buffer | string, dir = outside): string => {
  const file = path.join(dir, name)
  fs.writeFileSync(file, content)
  return file
}

const never = new AbortController().signal

describe('어떤 이미지인지 알아보기', () => {
  it('확장자가 아니라 파일의 앞부분으로 형식과 크기를 읽는다', () => {
    expect(sniffImage(png(640, 400))).toEqual({ format: 'PNG', width: 640, height: 400 })
    expect(sniffImage(jpeg(4032, 3024))).toEqual({ format: 'JPEG', width: 4032, height: 3024 })
    expect(sniffImage(gif(320, 200))).toEqual({ format: 'GIF', width: 320, height: 200 })
    expect(sniffImage(bmp(800, 600))).toEqual({ format: 'BMP', width: 800, height: 600 })
    expect(sniffImage(webp(1920, 1080))).toEqual({ format: 'WebP', width: 1920, height: 1080 })
  })

  it('이미지가 아닌 것 · 볼 수 없는 형식은 알아보지 않는다', () => {
    expect(sniffImage(Buffer.from('그냥 글입니다'))).toBeNull()
    expect(sniffImage(Buffer.from('%PDF-1.7\n'))).toBeNull()
    expect(sniffImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull()
    // HEIC (아이폰 사진): ftypheic
    expect(sniffImage(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic', 'latin1'), Buffer.alloc(16)]))).toBeNull()
    expect(sniffImage(Buffer.alloc(0))).toBeNull()
    // 크기를 적은 마커가 없는(잘린) JPEG 는 형식만 안다
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]))).toEqual({ format: 'JPEG', width: null, height: null })
  })
})

describe('이미지를 모델에게 보여 주고 설명 받기', () => {
  const seeing = (answer = '빨간 사과가 접시에 놓여 있습니다.'): ImageDependencies & { calls: { bytes: number; question: string }[] } => {
    const calls: { bytes: number; question: string }[] = []
    return { calls, describe: async (image, question) => (calls.push({ bytes: image.length, question }), answer) }
  }

  it('파일 정보와 모델이 본 것을 함께 돌려준다', async () => {
    const file = put('사과.jpg', jpeg(800, 600))
    const deps = seeing()
    const result = await describeImage(file, '', deps, never)
    expect(result.isError).toBe(false)
    expect(result.text).toContain(`이미지: ${file} (JPEG, 800×600, `)
    expect(result.text).toContain('[이미지를 보고 적은 설명]\n빨간 사과가 접시에 놓여 있습니다.')
    // 파일 그대로를, 본 것만 적으라는 말과 함께 건넨다
    expect(deps.calls).toEqual([{ bytes: fs.statSync(file).size, question: expect.stringContaining('보이지 않는 것은 지어내지 마') }])
    expect(deps.calls[0].question).not.toContain('물음:')
  })

  it('사용자가 따로 물은 것이 있으면 함께 묻는다', async () => {
    const deps = seeing('명함입니다. 전화번호는 02-123-4567 입니다.')
    const result = await describeImage(put('명함.png', png(600, 350)), '  여기 적힌 전화번호가 뭐야?  ', deps, never)
    expect(deps.calls[0].question).toContain('물음: 여기 적힌 전화번호가 뭐야?')
    expect(result.text).toContain('02-123-4567')
  })

  it('이름만 이미지인 파일 · 볼 수 없는 형식 · 폴더 · 없는 파일은 모델에게 보내지 않는다', async () => {
    const deps = seeing()
    const fake = await describeImage(put('메모.jpg', '사실은 글입니다'), '', deps, never)
    expect(fake.isError).toBe(true)
    expect(fake.text).toContain('볼 수 있는 이미지가 아닙니다: 메모.jpg (.jpg')
    const pdf = await describeImage(put('문서.pdf', '%PDF-1.7\n'), '', deps, never)
    expect(pdf.text).toContain('JPEG · PNG · GIF · BMP · WebP')
    expect((await describeImage(outside, '', deps, never)).text).toContain('폴더입니다')
    expect((await describeImage(path.join(outside, '없음.png'), '', deps, never)).text).toContain('이미지를 읽을 수 없습니다')
    expect(deps.calls).toEqual([])
  })

  it('너무 큰 파일은 읽지 않는다', async () => {
    const file = put('huge.png', png(100, 100))
    fs.truncateSync(file, IMAGE_LIMIT_BYTES + 1)
    const deps = seeing()
    const result = await describeImage(file, '', deps, never)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('이미지가 너무 커서 볼 수 없습니다')
    expect(deps.calls).toEqual([])
  })

  it('긴 변이 기준을 넘는 사진만 줄여서 건넨다', async () => {
    const small = Buffer.from('small')
    const shrunk: number[] = []
    const deps = { ...seeing(), shrink: (image: Buffer, maxSide: number): Buffer | null => (shrunk.push(maxSide), image.length > 0 ? small : null) }
    const calls: number[] = []
    deps.describe = async (image) => (calls.push(image.length), '설명')

    await describeImage(put('작은.jpg', jpeg(IMAGE_MAX_SIDE, 900)), '', deps, never)
    expect(shrunk).toEqual([])
    const big = put('큰.jpg', jpeg(4032, 3024))
    await describeImage(big, '', deps, never)
    expect(shrunk).toEqual([IMAGE_MAX_SIDE])
    expect(calls).toEqual([fs.statSync(path.join(outside, '작은.jpg')).size, small.length])
    // 결과에는 원래 파일의 크기를 적는다
    expect((await describeImage(big, '', deps, never)).text).toContain('4032×3024')
  })

  it('줄일 수 없는 형식이거나 줄이다 실패하면 파일 그대로 건넨다', async () => {
    const file = put('움짤.gif', gif(3000, 2000))
    const sizes: number[] = []
    const describe = async (image: Buffer): Promise<string> => (sizes.push(image.length), '설명')
    await describeImage(file, '', { describe, shrink: () => null }, never)
    await describeImage(file, '', {
      describe,
      shrink: () => {
        throw new Error('풀 수 없는 이미지')
      }
    }, never)
    await describeImage(file, '', { describe }, never)
    expect(sizes).toEqual([13, 13, 13])
  })

  it('모델이 보지 못했으면 그렇게 알리고, 설명을 지어내지 않는다', async () => {
    const file = put('a.png', png(10, 10))
    const failed = await describeImage(file, '', { describe: async () => Promise.reject(new Error('model "x" does not support images')) }, never)
    expect(failed.isError).toBe(true)
    expect(failed.text).toContain('이미지를 보지 못했습니다: model "x" does not support images')
    const empty = await describeImage(file, '', { describe: async () => '   ' }, never)
    expect(empty.isError).toBe(true)
    expect(empty.text).toContain('설명을 받지 못했습니다')
  })

  it('멈추기를 누르면 그만둔다', async () => {
    // 모델이 보고 있는 중에 멈춘다
    const controller = new AbortController()
    let started = (): void => undefined
    const looking = new Promise<void>((resolve) => (started = resolve))
    const running = describeImage(put('a.png', png(10, 10)), '', {
      describe: (_image, _question, signal) =>
        new Promise((_resolve, reject) => {
          started()
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    }, controller.signal)
    await looking
    controller.abort()
    await expect(running).rejects.toThrow()

    // 이미 멈춘 뒤라면 모델에게 보내지도 않는다
    const stopped = new AbortController()
    stopped.abort()
    let shown = 0
    await expect(describeImage(put('b.png', png(10, 10)), '', { describe: async () => (shown++, '설명') }, stopped.signal)).rejects.toThrow()
    expect(shown).toBe(0)
  })
})

// ── 가드 · 도구 레지스트리 · 에이전트에 붙었을 때 ──

const noMcp = { start: async () => undefined, listTools: () => [], getTool: () => undefined, callTool: async () => ({ text: '', isError: true }) } as unknown as McpManager

function scriptedLlm(turns: LlmChunk[][]): LlmClient & { seen: LlmMessage[][]; warmed: LlmMessage[][] } {
  let index = 0
  const seen: LlmMessage[][] = []
  const warmed: LlmMessage[][] = []
  return {
    seen,
    warmed,
    async *chat(messages, _tools, signal) {
      seen.push(messages.map((message) => ({ ...message })))
      for (const chunk of turns[Math.min(index++, turns.length - 1)]) {
        signal.throwIfAborted()
        yield chunk
      }
    },
    health: async () => ({ ok: true, modelAvailable: true, model: 'fake', baseUrl: 'http://localhost' }),
    describeError: (error) => String(error)
  }
}

function harness(turns: LlmChunk[][], image: Partial<ImageRunner> & { visible?: boolean } = {}) {
  const policy: GuardPolicy = {
    allowedDirectories: normalizeAllowedDirectories([allowed], root),
    readEverywhere: true,
    readBlocked: normalizeReadBlocked([path.join(root, 'secret')], root),
    requireApprovalFor: ['write_file'],
    blockedCommands: []
  }
  const guard = new Guard(policy, root)
  const shown: { bytes: number; question: string }[] = []
  let visible = image.visible ?? true
  const runner: ImageRunner = {
    available: () => visible,
    describe: async (bytes, question) => (shown.push({ bytes: bytes.length, question }), '감자 세 알이 바구니에 담겨 있습니다.'),
    ...image
  }
  const tools = new ToolRegistry(guard, noMcp, createBuiltinTools({ platform: process.platform, allowedDirectories: [allowed], trash: async () => undefined, image: runner }))
  const auditPath = path.join(root, 'logs', 'audit.log')
  const events: AgentEvent[] = []
  const llm = scriptedLlm(turns)
  const agent = new Agent({
    llm,
    tools,
    guard,
    audit: new AuditLog(auditPath),
    emit: (event) => events.push(event),
    requestApproval: () => {
      throw new Error('이미지 보기는 승인을 받지 않는다')
    },
    systemPrompt: () => 'system',
    maxToolIterations: 5,
    historyCharBudget: 10_000,
    home: root
  })
  const auditLines = (): Record<string, unknown>[] =>
    fs.existsSync(auditPath)
      ? fs.readFileSync(auditPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
      : []
  const toolResults = (): string[] => llm.seen.at(-1)?.filter((message) => message.role === 'tool').map((message) => message.content) ?? []
  return { agent, guard, tools, events, shown, auditLines, toolResults, llm, hide: () => (visible = false) }
}

const call = (name: string, args: Record<string, unknown>): LlmChunk => ({ toolCalls: [{ name, arguments: args }] })

describe('도구 목록', () => {
  const names = (image?: ImageRunner): string[] =>
    new ToolRegistry(new Guard({ allowedDirectories: [allowed], requireApprovalFor: [], blockedCommands: [] }, root), noMcp, createBuiltinTools({ platform: process.platform, allowedDirectories: [allowed], trash: async () => undefined, image }))
      .definitions()
      .map((tool) => tool.name)
  const describeNothing = async (): Promise<string> => ''

  it('이미지를 볼 수 있는 모델일 때만 describe_image 를 모델에게 보여 준다', () => {
    expect(names()).not.toContain('describe_image')
    expect(names({ available: () => false, describe: describeNothing })).not.toContain('describe_image')
    expect(names({ available: () => true, describe: describeNothing })).toContain('describe_image')
    // 볼 수 있게 되면(Ollama 가 늦게 켜졌다) 그때부터 보인다
    let ready = false
    const runner = { available: () => ready, describe: describeNothing }
    const registry = new ToolRegistry(new Guard({ allowedDirectories: [allowed], requireApprovalFor: [], blockedCommands: [] }, root), noMcp, createBuiltinTools({ platform: process.platform, allowedDirectories: [allowed], trash: async () => undefined, image: runner }))
    expect(registry.definitions().map((tool) => tool.name)).not.toContain('describe_image')
    ready = true
    expect(registry.definitions().map((tool) => tool.name)).toContain('describe_image')
    // 보이지 않는 동안에도 다른 도구의 목록 · 순서는 그대로다
    expect(names({ available: () => false, describe: describeNothing })).toEqual(names())
  })

  it('채팅 칩에는 "○○ 보기" 로 나온다', () => {
    expect(describeTool('describe_image', { path: path.join(outside, '사과.jpg') })).toEqual({ kind: 'image', title: '이미지 보기', label: '사과.jpg 보기', progress: '사과.jpg 보는 중...' })
  })

  it('이미지를 볼 수 있을 때만 프롬프트에 그 규칙이 들어간다', () => {
    const base = { allowedDirectories: [allowed], platform: process.platform, now: new Date(2026, 11, 28) }
    expect(buildSystemPrompt(base)).not.toContain('describe_image')
    expect(buildSystemPrompt({ ...base, vision: false })).toBe(buildSystemPrompt(base))
    const seeing = buildSystemPrompt({ ...base, vision: true })
    expect(seeing).toContain('describe_image 로 직접 보고 답해')
    // 규칙 한 줄만 늘어난다
    expect(seeing.split('\n').length).toBe(buildSystemPrompt(base).split('\n').length + 1)
  })
})

describe('에이전트가 이미지를 본다', () => {
  it('허용 폴더 밖의 사진도 승인 없이 보고, 설명을 도구 결과로 받는다', async () => {
    const file = put('바구니.jpg', jpeg(1024, 768))
    const h = harness([[call('describe_image', { path: file })], [{ content: '감자 세 알이 바구니에 담긴 사진(jpg 파일)이에요.' }]])
    await h.agent.run('바구니.jpg 어떤 파일이야?')

    expect(h.shown).toEqual([{ bytes: fs.statSync(file).size, question: expect.any(String) }])
    expect(h.toolResults()[0]).toContain(`이미지: ${file} (JPEG, 1024×768`)
    expect(h.toolResults()[0]).toContain('감자 세 알이 바구니에 담겨 있습니다.')
    expect(h.events.some((event) => event.type === 'tool-start' && event.kind === 'image' && event.label === '바구니.jpg 보기')).toBe(true)
    expect(h.events.at(-1)).toMatchObject({ type: 'run-end', reason: 'done' })
    expect(h.auditLines()).toMatchObject([{ tool: 'describe_image', decision: 'auto', outcome: 'ok', args: { path: file } }])
  })

  it('읽지 않는 곳의 이미지는 모델에게 보여 주지 않는다 (링크로 돌아가도)', async () => {
    const hidden = put('여권.png', png(800, 600), path.join(root, 'secret'))
    const detour = path.join(outside, 'link')
    fs.symlinkSync(path.join(root, 'secret'), detour, process.platform === 'win32' ? 'junction' : 'dir')
    const h = harness([[call('describe_image', { path: hidden })], [call('describe_image', { path: path.join(detour, '여권.png') })], [{ content: '볼 수 없어요.' }]])
    await h.agent.run('여권 사진 보여줘')

    expect(h.shown).toEqual([])
    expect(h.auditLines()).toMatchObject([
      { tool: 'describe_image', decision: 'blocked', outcome: 'not-run' },
      { tool: 'describe_image', decision: 'blocked', outcome: 'not-run' }
    ])
  })

  it('읽기 범위를 넓히지 않았으면 허용 폴더 안의 이미지만 본다', async () => {
    const policy: GuardPolicy = { allowedDirectories: normalizeAllowedDirectories([allowed], root), requireApprovalFor: [], blockedCommands: [] }
    const guard = new Guard(policy, root)
    expect(guard.evaluate({ name: 'describe_image', args: { path: put('a.png', png(1, 1)) } }, { readOnly: true, destructive: false }).action).toBe('block')
    const inside = put('b.png', png(1, 1), allowed)
    expect(guard.evaluate({ name: 'describe_image', args: { path: 'b.png', question: '뭐야?' } }, { readOnly: true, destructive: false })).toEqual({
      action: 'allow',
      args: { path: inside, question: '뭐야?' }
    })
  })

  it('이미지를 볼 수 없는 모델이 그래도 부르면, 볼 수 없다고 답한다', async () => {
    const file = put('a.png', png(10, 10))
    const h = harness([[call('describe_image', { path: file })], [{ content: '이미지는 볼 수 없어요.' }]], { visible: false })
    await h.agent.run('a.png 뭐야?')
    expect(h.shown).toEqual([])
    expect(h.toolResults()[0]).toContain('이미지를 볼 수 없습니다')
  })

  it('글 읽기 도구로 이미지를 열면, 이미지 보기 도구를 쓰라고 알려 준다', async () => {
    const file = put('사진.png', Buffer.concat([png(10, 10), Buffer.alloc(64)]))
    expect((await readTextFile(file, { canSeeImages: true })).text).toContain('describe_image 를 쓰세요')
    // 이미지를 볼 수 없는 모델에게는 없는 도구를 권하지 않는다
    expect((await readTextFile(file)).text).not.toContain('describe_image')
    expect((await readTextFile(file)).text).toContain('글로 된 파일이 아니라서')
    // 이미지가 아닌 이진 파일은 그대로
    expect((await readTextFile(put('x.bin', Buffer.alloc(64)), { canSeeImages: true })).text).not.toContain('describe_image')
  })
})

describe('모델 미리 깨우기', () => {
  const warmable = (turns: LlmChunk[][], delay = 0): ReturnType<typeof scriptedLlm> => {
    const llm = scriptedLlm(turns)
    llm.warm = async (messages) => {
      llm.warmed.push(messages.map((message) => ({ ...message })))
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    }
    return llm
  }
  const agentWith = (llm: LlmClient): Agent => {
    const guard = new Guard({ allowedDirectories: normalizeAllowedDirectories([allowed], root), requireApprovalFor: [], blockedCommands: [] }, root)
    return new Agent({
      llm,
      tools: new ToolRegistry(guard, noMcp, createBuiltinTools({ platform: process.platform, allowedDirectories: [allowed], trash: async () => undefined })),
      guard,
      audit: new AuditLog(path.join(root, 'logs', 'audit.log')),
      emit: () => undefined,
      requestApproval: () => undefined,
      systemPrompt: () => 'system',
      maxToolIterations: 3,
      historyCharBudget: 10_000,
      home: root
    })
  }
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

  it('진짜 요청과 앞부분이 같은 글을 보내고, 대화 기록은 바꾸지 않는다', async () => {
    const llm = warmable([[{ content: '안녕하세요.' }]])
    const agent = agentWith(llm)
    agent.warmUp()
    await settle()
    expect(llm.warmed).toHaveLength(1)
    expect(llm.warmed[0]).toEqual([
      { role: 'system', content: 'system' },
      { role: 'user', content: '.' }
    ])
    expect(agent.userMessages()).toEqual([])

    await agent.run('안녕')
    // 깨울 때 보낸 글의 앞부분(시스템 프롬프트)이 진짜 요청의 앞부분과 같다
    expect(llm.seen[0][0]).toEqual(llm.warmed[0][0])
    expect(llm.seen[0].map((message) => message.content)).toEqual(['system', '안녕'])
  })

  it('방금 깨웠거나 방금 답했으면 다시 깨우지 않는다', async () => {
    const llm = warmable([[{ content: '네.' }]])
    const agent = agentWith(llm)
    agent.warmUp()
    agent.warmUp()
    await settle()
    agent.warmUp()
    await settle()
    expect(llm.warmed).toHaveLength(1)

    const fresh = warmable([[{ content: '네.' }]])
    const other = agentWith(fresh)
    await other.run('안녕')
    other.warmUp()
    await settle()
    expect(fresh.warmed).toEqual([])
  })

  it('깨우는 중에 보낸 말은 깨우기가 끝난 뒤에 모델로 간다', async () => {
    const llm = warmable([[{ content: '네.' }]], 60)
    const agent = agentWith(llm)
    agent.warmUp()
    await settle()
    const running = agent.run('안녕')
    await settle()
    expect(llm.seen).toEqual([])
    await running
    expect(llm.seen).toHaveLength(1)
  })

  it('깨울 줄 모르는 모델 · 깨우다 난 오류는 조용히 넘어간다', async () => {
    const plain = scriptedLlm([[{ content: '네.' }]])
    const quiet = agentWith(plain)
    quiet.warmUp()
    await settle()
    await quiet.run('안녕')
    expect(plain.seen).toHaveLength(1)

    const broken = scriptedLlm([[{ content: '네.' }]])
    broken.warm = async () => Promise.reject(new Error('Ollama 가 꺼져 있다'))
    const agent = agentWith(broken)
    agent.warmUp()
    await settle()
    await agent.run('안녕')
    expect(broken.seen).toHaveLength(1)
  })
})
