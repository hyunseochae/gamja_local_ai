import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseConfig } from '../src/main/config'
import type { DocumentReader } from '../src/main/documentReader'
import { evaluateToolCall, Guard, normalizeAllowedDirectories, normalizeReadBlocked, type GuardPolicy } from '../src/main/guard'
import { chunkText, CHUNK_OVERLAP, CHUNK_TARGET } from '../src/main/knowledge/chunk'
import { embeddingInput, similarityFloor, type Embedder, type EmbedKind } from '../src/main/knowledge/embedder'
import { KnowledgeBase } from '../src/main/knowledge/knowledge'
import { findCandidates } from '../src/main/knowledge/scan'
import { fuse, lexicalScores, normalize, queryTerms, ranked, searchKey, vectorScores } from '../src/main/knowledge/search'
import { dropIndex, KnowledgeStore } from '../src/main/knowledge/store'
import { buildSystemPrompt } from '../src/main/prompt'
import { createBuiltinTools } from '../src/main/tools'

let root: string
let home: string
let indexDir: string
const put = (relative: string, content: string | Buffer = 'x'): string => {
  const target = path.join(home, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  return target
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-knowledge-')))
  home = path.join(root, 'home')
  indexDir = path.join(root, 'index')
  fs.mkdirSync(home)
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

/**
 * 가짜 임베딩: 글에 든 낱말마다 정해진 자리에 1을 더한 벡터 (낱말이 겹칠수록 가깝다).
 * 진짜 모델처럼 뜻을 알지는 못하지만, 색인 · 찾기의 흐름을 모델 없이 확인할 수 있다.
 */
class FakeEmbedder implements Embedder {
  readonly model = 'fake-embed'
  calls: { texts: string[]; kind: EmbedKind; title?: string }[] = []
  ready: boolean | null = true
  failing = false
  dims = 512

  async embed(texts: readonly string[], kind: EmbedKind, title?: string, signal?: AbortSignal): Promise<Float32Array[]> {
    signal?.throwIfAborted()
    if (this.failing) throw new Error('Ollama 가 꺼져 있다')
    this.calls.push({ texts: [...texts], kind, title })
    return texts.map((text) => {
      const vector = new Float32Array(this.dims)
      for (const word of searchKey(`${title ?? ''} ${text}`).split(/[^\p{L}\p{N}]+/u)) {
        if (word.length < 2) continue
        let hash = 0
        for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) % this.dims
        vector[hash] += 1
      }
      return normalize(vector)
    })
  }

  available(): Promise<boolean | null> {
    return Promise.resolve(this.ready)
  }
}

/** 가짜 문서 읽기: 파일의 글을 "문서에서 뽑은 글"로 돌려준다. "암호" 로 시작하면 읽지 못한다 */
const fakeDocuments: DocumentReader = async (file, options) => {
  const text = fs.readFileSync(file, 'utf8')
  if (text.startsWith('암호')) return { ok: false, message: '암호가 걸린 문서라서 내용을 읽을 수 없습니다' }
  return { ok: true, document: { kind: '한글 문서', text: text.slice(0, options.maxChars), chars: text.length, facts: [], notes: [] } }
}

function setup(overrides: Partial<ConstructorParameters<typeof KnowledgeBase>[0]> = {}): { base: KnowledgeBase; embedder: FakeEmbedder; guard: Guard } {
  const embedder = new FakeEmbedder()
  const policy: GuardPolicy = {
    allowedDirectories: normalizeAllowedDirectories([path.join(home, 'Downloads')], home),
    readEverywhere: true,
    readBlocked: normalizeReadBlocked(['~/.ssh', '~/secret'], home),
    requireApprovalFor: [],
    blockedCommands: []
  }
  const guard = new Guard(policy, home)
  const base = new KnowledgeBase({
    dir: indexDir,
    embedder,
    roots: () => [home],
    readWalk: (target) => guard.readWalk(target),
    canRead: (target) => guard.canRead(target),
    documents: fakeDocuments,
    platform: process.platform,
    home,
    rescanMs: 60_000,
    ...overrides
  })
  return { base, embedder, guard }
}

describe('조각내기', () => {
  it('줄을 깨지 않고 모으고, 이웃한 조각을 조금 겹친다', () => {
    const lines = Array.from({ length: 40 }, (_, index) => `${index + 1}번째 문단입니다. 감자를 심고 물을 주었습니다. 날씨가 맑았습니다.`)
    const chunks = chunkText(lines.join('\n'))
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) expect(chunk.text.length).toBeLessThanOrEqual(CHUNK_TARGET)
    // 모든 줄이 어느 조각엔가 온전히 들어 있다
    for (const line of lines) expect(chunks.some((chunk) => chunk.text.split('\n').includes(line)), line).toBe(true)
    // 다음 조각은 앞 조각의 끝줄들로 시작한다 (겹침은 정해 둔 크기를 넘지 않는다)
    for (let index = 1; index < chunks.length; index++) {
      const before = chunks[index - 1].text.split('\n')
      const shared = chunks[index].text.split('\n').filter((line) => before.includes(line))
      expect(shared.length).toBeGreaterThan(0)
      expect(chunks[index - 1].text.endsWith(shared.join('\n'))).toBe(true)
      expect(shared.join('\n').length).toBeLessThanOrEqual(CHUNK_OVERLAP)
    }
    expect(chunkText('')).toEqual([])
    expect(chunkText('짧은 글')).toEqual([{ text: '짧은 글', label: '' }])
  })

  it('쪽 · 슬라이드 · 시트 표시를 조각의 자리로 적는다 (슬라이드 · 시트는 조각을 끊는다)', () => {
    const pdf = chunkText(['[1쪽]', '첫 쪽의 글', '[2쪽]', '둘째 쪽의 글'].join('\n'))
    // 쪽은 글이 이어지므로 끊지 않는다: 시작한 쪽이 자리다
    expect(pdf).toEqual([{ text: '첫 쪽의 글\n둘째 쪽의 글', label: '1쪽' }])
    const slides = chunkText(['[슬라이드 1]', '표지', '', '[슬라이드 2]', '일정', '3월에 심기'].join('\n'))
    expect(slides).toEqual([
      { text: '표지', label: '슬라이드 1' },
      { text: '일정\n3월에 심기', label: '슬라이드 2' }
    ])
    const sheets = chunkText(['[시트 1: 예산]', '항목\t금액', '[시트 2: 메모]', '유효기간은 1월까지'].join('\n'))
    expect(sheets.map((chunk) => chunk.label)).toEqual(['시트 1: 예산', '시트 2: 메모'])
  })

  it('조각 하나보다 긴 줄은 문장이 끝나는 자리에서 자르고, 조각 수의 상한을 지킨다', () => {
    const long = Array.from({ length: 60 }, (_, index) => `${index + 1}번 문장은 꽤 길게 이어지는 문장입니다.`).join(' ')
    const chunks = chunkText(long)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.text.length).toBeLessThanOrEqual(CHUNK_TARGET)
    // 가운데 조각은 문장 끝에서 끊긴다
    expect(chunks[0].text.endsWith('문장입니다.')).toBe(true)
    expect(chunks.map((chunk) => chunk.text).join(' ')).toContain('60번 문장은')
    expect(chunkText(long, { maxChunks: 2 })).toHaveLength(2)
  })
})

describe('찾기 (낱말 · 뜻 · 합치기)', () => {
  it('물음에서 찾을 낱말만 고른다: 조사를 떼고, 묻는 말은 뺀다', () => {
    expect(queryTerms('견적서의 유효기간은 언제까지야?')).toEqual(['견적서', '유효기간'])
    // 서술어("하기로 했어" · "나와 있었지")는 어느 글에나 나오므로 찾을 낱말로 쓰지 않는다
    expect(queryTerms('지붕 수리는 언제 하기로 했어?')).toEqual(['지붕', '수리'])
    expect(queryTerms('화재로 다친 사람이 몇 명이라고 나와 있었지?')).toEqual(['화재', '다친', '사람'])
    expect(queryTerms('주민세 재산분 이름이 뭐로 바뀐다고 했지?')).toEqual(['주민세', '재산분', '이름', '바뀐'])
    expect(queryTerms('HWPTAG_PARA_LINE_SEG 가 뭐야')).toEqual(['hwptag', 'para', 'line', 'seg'])
    expect(queryTerms('Tax rates in 2024')).toEqual(['tax', 'rates', '2024'])
    expect(queryTerms('무엇을 어떻게 왜')).toEqual([])
  })

  it('낱말이 든 조각에 점수를 주고, 드문 낱말일수록 높게 친다', () => {
    const keys = ['감자를 심었다', '감자와 고구마를 심었다', '지붕을 고쳤다', '감자 감자 감자'].map(searchKey)
    const scores = lexicalScores(['감자', '고구마'], keys)
    // 조사가 붙어 있어도 맞는다
    expect(scores[0]).toBeGreaterThan(0)
    expect(scores[2]).toBe(0)
    // 드문 낱말(고구마)까지 든 조각이 가장 높다
    expect(ranked(scores, 10, 0)[0]).toBe(1)
    // 여러 번 나오면 조금 더 준다
    expect(scores[3]).toBeGreaterThan(scores[0])
    expect(lexicalScores([], keys)).toEqual(new Float32Array(4))
  })

  it('벡터의 내적으로 가까운 조각을 고르고, 바닥보다 낮은 것 · 허락되지 않은 것은 뺀다', () => {
    const matrix = new Float32Array([1, 0, 0.6, 0.8, 0, 1])
    const scores = vectorScores(new Float32Array([1, 0]), matrix, 2)
    expect([...scores].map((value) => Number(value.toFixed(2)))).toEqual([1, 0.6, 0])
    expect(ranked(scores, 10)).toEqual([0, 1, 2])
    expect(ranked(scores, 10, 0.5)).toEqual([0, 1])
    expect(ranked(scores, 10, 0.5, (index) => index !== 0)).toEqual([1])
    expect(ranked(scores, 1)).toEqual([0])
    expect([...normalize(new Float32Array([3, 4]))].map((value) => Number(value.toFixed(2)))).toEqual([0.6, 0.8])
  })

  it('두 순위를 합치면 양쪽에 모두 든 조각이 앞에 온다', () => {
    expect(fuse([[1, 2, 3], [3, 4, 1]], 10)).toEqual([1, 3, 2, 4])
    expect(fuse([[1, 2, 3], []], 2)).toEqual([1, 2])
    expect(fuse([[], []], 5)).toEqual([])
  })
})

describe('임베딩 모델에 건네는 글', () => {
  it('embeddinggemma 에는 물음과 문서를 구분하는 머리말을 붙인다', () => {
    expect(embeddingInput('embeddinggemma', 'query', '견적 유효기간')).toBe('task: search result | query: 견적 유효기간')
    expect(embeddingInput('embeddinggemma:latest', 'document', '본문', '견적서_최종')).toBe('title: 견적서_최종 | text: 본문')
    expect(embeddingInput('embeddinggemma', 'document', '본문')).toBe('title: none | text: 본문')
    expect(embeddingInput('bge-m3', 'query', '물음')).toBe('물음')
    expect(embeddingInput('bge-m3', 'document', '본문', '견적서')).toBe('견적서\n본문')
    expect(similarityFloor('embeddinggemma')).toBeGreaterThan(0.3)
    expect(similarityFloor('다른-모델')).toBe(0)
  })
})

describe('색인 저장소', () => {
  const chunk = (text: string, label = ''): { text: string; label: string } => ({ text, label })
  const vector = (...values: number[]): Float32Array => Float32Array.from(values)

  it('넣고 · 바꾸고 · 빼고, 디스크에 저장했다가 그대로 읽는다', () => {
    const store = new KnowledgeStore(indexDir, 'fake-embed')
    store.load()
    expect(store.stats()).toEqual({ files: 0, chunks: 0 })
    expect(store.put({ path: 'a.hwp', size: 10, mtimeMs: 1.5, kind: '한글 문서', chunks: [chunk('가'), chunk('나', '2쪽')] }, [vector(1, 0), vector(0, 1)])).toBe(true)
    expect(store.put({ path: 'b.pdf', size: 20, mtimeMs: 2, kind: 'PDF 문서', note: '글자 없음', chunks: [] }, [])).toBe(true)
    expect(store.stats()).toEqual({ files: 1, chunks: 2 })
    // 차원이 다른 벡터 · 조각 수와 맞지 않는 벡터는 받지 않는다
    expect(store.put({ path: 'c.txt', size: 1, mtimeMs: 1, kind: '글 파일', chunks: [chunk('다')] }, [vector(1, 0, 0)])).toBe(false)
    expect(store.put({ path: 'c.txt', size: 1, mtimeMs: 1, kind: '글 파일', chunks: [chunk('다')] }, [])).toBe(false)
    store.save()

    const again = new KnowledgeStore(indexDir, 'fake-embed')
    again.load()
    expect(again.stats()).toEqual({ files: 1, chunks: 2 })
    expect(again.get('a.hwp')).toMatchObject({ size: 10, mtimeMs: 1.5, chunks: [chunk('가'), chunk('나', '2쪽')] })
    expect(again.get('b.pdf')?.note).toBe('글자 없음')
    const flat = again.flatten()
    expect(flat.dims).toBe(2)
    expect([...flat.matrix]).toEqual([1, 0, 0, 1])
    expect(flat.keys).toEqual(['a.hwp\n가', 'a.hwp\n나'])

    // 바꾸면 옛 조각은 사라진다
    again.put({ path: 'a.hwp', size: 11, mtimeMs: 3, kind: '한글 문서', chunks: [chunk('새 글')] }, [vector(0.6, 0.8)])
    expect(again.stats().chunks).toBe(1)
    again.remove('a.hwp')
    expect(again.flatten().chunks).toEqual([])
  })

  it('다른 모델로 만든 색인 · 깨진 색인은 쓰지 않고, 지우면 파일이 남지 않는다', () => {
    const store = new KnowledgeStore(indexDir, 'fake-embed')
    store.put({ path: 'a.txt', size: 1, mtimeMs: 1, kind: '글 파일', chunks: [chunk('가')] }, [vector(1, 0)])
    store.save()
    const other = new KnowledgeStore(indexDir, '다른-모델')
    other.load()
    expect(other.stats().chunks).toBe(0)

    fs.appendFileSync(path.join(indexDir, 'vectors.f32'), Buffer.alloc(4))
    const broken = new KnowledgeStore(indexDir, 'fake-embed')
    broken.load()
    expect(broken.stats().chunks).toBe(0)

    dropIndex(indexDir)
    expect(fs.readdirSync(indexDir)).toEqual([])
    dropIndex(path.join(root, '없는-폴더'))
  })
})

describe('읽어 둘 파일 고르기', () => {
  it('문서는 어디에 있든, 글 파일은 코드를 짜는 폴더 밖의 것만 고른다', async () => {
    put('Documents/계획서.hwp')
    put('Documents/메모.txt')
    put('Documents/보고서.PDF')
    put('Documents/사진.jpg')
    put('Documents/~$계획서.docx')
    put('dev/app/package.json', '{}')
    put('dev/app/README.md')
    put('dev/app/docs/설계서.pdf')
    put('dev/app/docs/notes.txt')
    put('dev/app/node_modules/lib/guide.pdf')
    put('.cache/숨김.pdf')
    put('secret/비밀.pdf')
    const { guard } = setup()
    const { files, complete } = await findCandidates({ roots: [home], readWalk: (target) => guard.readWalk(target), platform: process.platform, home })
    expect(complete).toBe(true)
    expect(files.map((file) => `${file.kind}:${path.relative(home, file.path).replaceAll('\\', '/')}`).sort()).toEqual([
      'document:Documents/계획서.hwp',
      'document:Documents/보고서.PDF',
      'document:dev/app/docs/설계서.pdf',
      'text:Documents/메모.txt'
    ])
  })

  it('끝까지 훑지 못했으면 그렇게 알린다 (없는 폴더 · 상한)', async () => {
    put('a/1.pdf')
    put('b/2.pdf')
    const { guard } = setup()
    const readWalk = (target: string): ReturnType<Guard['readWalk']> => guard.readWalk(target)
    expect((await findCandidates({ roots: [home, path.join(root, '없는-폴더')], readWalk, platform: process.platform, home })).complete).toBe(false)
    const capped = await findCandidates({ roots: [home], readWalk, platform: process.platform, home, maxFiles: 1 })
    expect(capped.complete).toBe(false)
    const stopped = new AbortController()
    stopped.abort()
    await expect(findCandidates({ roots: [home], readWalk, platform: process.platform, home, signal: stopped.signal })).rejects.toThrow()
  })
})

describe('문서 색인 (읽어 두기 · 내용으로 찾기)', () => {
  const seed = (): void => {
    put('Downloads/견적서_최종.hwp', '견적은 2027년 1월 15일까지 유효합니다.\n담당: 강원 종묘 최영업 과장')
    put('Documents/회사/회의록.hwp', '12월 주간 회의록\n창고 지붕 수리는 1월 둘째 주에 하기로 했다.\n씨감자 400kg 을 주문한다.')
    put('Documents/메모.txt', '다음 주 화요일 오후 3시에 디자인 검토')
    put('Documents/비밀문서.hwp', '암호가 걸린 문서')
    put('secret/숨긴 계획.hwp', '지붕 수리 비밀 계획')
  }

  it('읽을 수 있는 문서를 읽어 두고, 내용으로 찾으면 어느 파일의 어느 대목인지 돌려준다', async () => {
    seed()
    const { base, embedder } = setup()
    expect(base.available()).toBe(false)
    await base.scan()
    expect(base.available()).toBe(true)
    // 암호 문서는 조각 없이 적어 두기만 하고, 읽기 차단 폴더의 문서는 아예 읽지 않는다
    expect(base.status()).toMatchObject({ ready: true, files: 3, chunks: 3, scanning: false, pending: 0, problem: '' })
    expect(embedder.calls.filter((call) => call.kind === 'document').map((call) => call.title).sort()).toEqual(['견적서_최종', '메모', '회의록'])

    const result = await base.search('지붕 수리는 언제 하기로 했어?')
    expect(result.isError).toBe(false)
    const lines = result.text.split('\n')
    expect(lines[0]).toBe('문서 내용에서 "지붕 수리는 언제 하기로 했어?" 찾기: 읽어 둔 문서 3개에서 관련 있어 보이는 대목 1개 (가까운 것부터)')
    expect(lines[2]).toBe(`[1] 파일: ${path.join(home, 'Documents', '회사', '회의록.hwp')} (한글 문서)`)
    expect(result.text).toContain('창고 지붕 수리는 1월 둘째 주에 하기로 했다.')
    expect(result.text).not.toContain('비밀 계획')
    expect(embedder.calls.at(-1)).toMatchObject({ kind: 'query', texts: ['지붕 수리는 언제 하기로 했어?'] })

    expect((await base.search('고양이 사료 추천')).text).toContain('관련된 대목을 찾지 못했습니다')
    expect((await base.search('  ')).isError).toBe(true)
  })

  it('바뀐 파일만 다시 읽고, 사라진 파일은 색인에서 뺀다. 다시 켜도 색인이 남아 있다', async () => {
    seed()
    const first = setup()
    await first.base.scan()
    const embedded = first.embedder.calls.length
    await first.base.scan()
    expect(first.embedder.calls.length).toBe(embedded)

    const memo = path.join(home, 'Documents', '메모.txt')
    fs.writeFileSync(memo, '디자인 검토는 수요일 오전 10시로 옮겼다')
    fs.utimesSync(memo, new Date(), new Date(Date.now() + 5000))
    fs.rmSync(path.join(home, 'Downloads', '견적서_최종.hwp'))
    await first.base.scan()
    expect(first.embedder.calls.length).toBe(embedded + 1)
    expect(first.base.status()).toMatchObject({ files: 2, chunks: 2 })
    expect((await first.base.search('디자인 검토')).text).toContain('수요일 오전 10시')
    first.base.stop()

    // 새로 켠 감자: 저장해 둔 색인을 읽어 바로 찾고, 문서를 다시 임베딩하지 않는다
    const second = setup()
    second.base.start()
    second.base.stop()
    expect(second.base.status()).toMatchObject({ files: 2, chunks: 2 })
    await second.base.scan().catch(() => undefined)
    expect(second.embedder.calls.filter((call) => call.kind === 'document')).toEqual([])
  })

  it('파일 이름으로 좁혀 찾을 수 있고, 맞는 이름이 없으면 모든 문서에서 찾는다', async () => {
    seed()
    put('Documents/작년 회의록.hwp', '작년 회의에서도 지붕 수리 이야기가 나왔다.')
    const { base } = setup()
    await base.scan()
    const all = await base.search('지붕 수리')
    expect(all.text).toContain('작년 회의록.hwp')
    expect(all.text).toContain(path.join('회사', '회의록.hwp'))
    const narrowed = await base.search('지붕 수리', { name: '작년 회의록' })
    expect(narrowed.text.split('\n')[0]).toContain('이름에 "작년 회의록" 이(가) 든 문서 1개에서')
    expect(narrowed.text).not.toContain(path.join('회사', '회의록.hwp'))
    const unknown = await base.search('지붕 수리', { name: '없는 파일 이름' })
    expect(unknown.text).toContain('이름에 "없는 파일 이름" 이(가) 든 문서는 읽어 둔 것이 없어서 모든 문서에서 찾았습니다')
    expect(unknown.text).toContain('회의록.hwp')
  })

  it('읽어 둔 뒤에 읽으면 안 되게 된 파일 · 사라진 파일은 결과로 내지 않는다', async () => {
    seed()
    let blocked = false
    const { base, guard } = setup({ canRead: (target) => !blocked || !target.includes('회의록') })
    void guard
    await base.scan()
    expect((await base.search('지붕 수리')).text).toContain('회의록.hwp')
    blocked = true
    expect((await base.search('지붕 수리')).text).not.toContain('1월 둘째 주')
    blocked = false
    fs.rmSync(path.join(home, 'Documents', '회사', '회의록.hwp'))
    expect((await base.search('지붕 수리')).text).not.toContain('1월 둘째 주')
  })

  it('임베딩 모델이 없으면 도구를 내놓지 않고, 찾는 중에 모델이 답하지 않으면 낱말로만 찾는다', async () => {
    seed()
    const missing = setup()
    missing.embedder.ready = false
    await missing.base.scan()
    expect(missing.base.available()).toBe(false)
    expect(missing.base.status().problem).toContain('임베딩 모델 "fake-embed" 이(가) 없습니다')
    expect((await missing.base.search('지붕')).text).toContain('아직 읽어 둔 문서가 없습니다')

    const { base, embedder } = setup()
    await base.scan()
    embedder.failing = true
    const result = await base.search('지붕 수리')
    expect(result.text).toContain('창고 지붕 수리는')
    expect(result.text).toContain('뜻으로 찾기를 지금 쓸 수 없어서 낱말이 들어 있는 대목만 찾았습니다')
  })

  it('사용자가 감자와 이야기하는 동안에는 색인을 쉰다', async () => {
    seed()
    let chatting = true
    const { base, embedder } = setup({ busy: () => chatting })
    const scanning = base.scan()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(embedder.calls).toEqual([])
    expect(base.status().scanning).toBe(true)
    chatting = false
    await scanning
    expect(base.status()).toMatchObject({ files: 3, scanning: false })
    // 끄면 하던 색인을 멈춘다
    chatting = true
    put('Documents/새 문서.hwp', '새로 생긴 문서')
    const again = base.scan()
    await new Promise((resolve) => setTimeout(resolve, 50))
    base.stop()
    await again
    expect(base.status().files).toBe(3)
  })
})

describe('도구 · 프롬프트 · 가드 · 설정', () => {
  const baseDeps = { platform: 'win32' as const, allowedDirectories: ['C:\\Users\\me\\Downloads'], trash: async () => undefined }

  it('내용으로 찾기 도구는 실행부가 있을 때만 만들고, 임베딩 모델을 쓸 수 있을 때만 켜진다', async () => {
    let ready = false
    const asked: [string, string][] = []
    const knowledge = {
      available: () => ready,
      search: async (query: string, name: string) => {
        asked.push([query, name])
        return { text: '찾은 대목', isError: false }
      }
    }
    expect(createBuiltinTools(baseDeps).some((tool) => tool.name === 'search_documents')).toBe(false)
    const tool = createBuiltinTools({ ...baseDeps, knowledge }).find((item) => item.name === 'search_documents') as unknown as {
      enabled: () => boolean
      traits: { readOnly: boolean; destructive: boolean }
      run: (args: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string; isError: boolean }>
    }
    expect(tool.traits).toEqual({ readOnly: true, destructive: false })
    expect(tool.enabled()).toBe(false)
    expect((await tool.run({ query: '지붕' }, new AbortController().signal)).isError).toBe(true)
    ready = true
    expect(tool.enabled()).toBe(true)
    expect(await tool.run({ query: '지붕 수리', name: '회의록' }, new AbortController().signal)).toEqual({ text: '찾은 대목', isError: false })
    await tool.run({ query: '견적' }, new AbortController().signal)
    expect(asked).toEqual([['지붕 수리', '회의록'], ['견적', '']])
  })

  it('프롬프트에는 도구를 쓸 수 있을 때만 내용으로 찾는 규칙을 넣는다', () => {
    const prompt = (knowledge: boolean): string => buildSystemPrompt({ allowedDirectories: ['C:\\Users\\me\\Downloads'], knowledge, platform: 'win32', now: new Date(2026, 11, 28) })
    expect(prompt(true)).toContain('search_documents 로 문서 내용에서 찾아')
    expect(prompt(false)).not.toContain('search_documents')
  })

  it('가드는 내용으로 찾기를 읽기 전용 도구로 보고 승인 없이 통과시킨다', () => {
    const policy: GuardPolicy = { allowedDirectories: normalizeAllowedDirectories([path.join(home, 'Downloads')], home), requireApprovalFor: ['write_file'], blockedCommands: [] }
    const decision = evaluateToolCall({ name: 'search_documents', args: { query: '계약 기간', name: 'C:\\Windows\\계약서' } }, policy, { readOnly: true, destructive: false }, home)
    // name 은 열어 보는 경로가 아니라 색인 안에서 이름으로 좁히는 글이다: 바꾸지 않고 그대로 넘긴다
    expect(decision).toEqual({ action: 'allow', args: { query: '계약 기간', name: 'C:\\Windows\\계약서' } })
  })

  it('설정의 기본값은 꺼짐이고, 모델 · 폴더 · 간격을 정할 수 있다', () => {
    expect(parseConfig({}, home).knowledge).toEqual({ enabled: false, embeddingModel: 'embeddinggemma', directories: [], rescanMinutes: 10 })
    expect(parseConfig({ knowledge: { enabled: true, embeddingModel: ' bge-m3 ', directories: ['~/Documents'], rescanMinutes: 30 } }, home).knowledge).toEqual({
      enabled: true,
      embeddingModel: 'bge-m3',
      directories: ['~/Documents'],
      rescanMinutes: 30
    })
    expect(() => parseConfig({ knowledge: { rescanMinutes: 0 } }, home)).toThrow()
    expect(() => parseConfig({ knowledge: { embeddingModel: '' } }, home)).toThrow()
  })
})
