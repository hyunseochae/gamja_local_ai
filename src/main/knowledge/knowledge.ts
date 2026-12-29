/**
 * 문서 색인 — 문서를 미리 읽어 조각내고 임베딩해 두었다가, 물음과 관련된 대목을 내용으로 찾아 준다 (RAG 의 "찾기" 쪽).
 *
 * 흐름: 폴더 훑기(scan.ts) → 글 뽑기(documents/ · 일꾼 스레드) → 조각내기(chunk.ts) → 임베딩(embedder.ts, 이 PC 의 Ollama)
 *       → 저장(store.ts, 사용자 데이터 폴더). 찾을 때는 물음을 임베딩해 뜻이 가까운 조각과 낱말이 든 조각을 함께 고른다(search.ts).
 *
 * 지키는 것:
 *  - 모두 이 PC 안에서 한다. 임베딩은 localhost 의 Ollama 로만 가고, 색인은 사용자 데이터 폴더에만 둔다.
 *  - 읽어도 되는 곳만 읽어 둔다: 훑을 때 가드의 판정(readWalk)을 쓰고, 찾은 결과를 돌려주기 전에 그 파일을 지금도 읽어도 되는지 다시 묻는다(canRead).
 *  - 사용자가 감자와 이야기하는 동안에는 쉰다 (같은 그래픽 카드를 쓰는 답이 느려지지 않게).
 */
import fs from 'node:fs'
import path from 'node:path'
import type { DocumentReader } from '../documentReader'
import type { ReadWalk } from '../guard'
import type { ToolResult } from '../mcpManager'
import { decodeText } from '../readTools'
import { chunkText } from './chunk'
import { similarityFloor, type Embedder } from './embedder'
import { findCandidates, type Candidate } from './scan'
import { fuse, lexicalScores, queryTerms, ranked, searchKey, vectorScores } from './search'
import { KnowledgeStore, type IndexedFile } from './store'

/** 파일 하나에서 읽어 두는 글의 상한(글자 수)과 조각 수의 상한. 책 한 권짜리 파일이 색인을 다 차지하지 않게 한다 */
export const FILE_TEXT_LIMIT = 300_000
export const FILE_CHUNK_LIMIT = 300
/** 한 번에 임베딩하는 조각 수 */
const EMBED_BATCH = 16
/** 찾은 결과로 돌려주는 대목 수 · 한 파일에서 고르는 대목 수 · 대목 하나의 길이 */
export const RESULT_COUNT = 5
const PER_FILE = 3
const PASSAGE_LIMIT = 800
/** 순위를 합치기 전에 줄마다 보는 후보 수 */
const CANDIDATES = 30
/** 색인하다가 이만큼마다 디스크에 적는다 (파일 수) */
const SAVE_EVERY = 20
/** 찾을 때, 마지막으로 훑은 지 이만큼 지났으면 뒤에서 다시 훑는다 */
const STALE_MS = 60_000

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
/** 이름을 견주는 꼴: 띄어쓰기와 낱말을 잇는 기호는 뺀다 */
const squash = (text: string): string => searchKey(text).replace(/[\s_\-.,·()[\]{}'"]+/g, '')

export interface KnowledgeOptions {
  /** 색인을 두는 폴더 (사용자 데이터 폴더 안) */
  dir: string
  embedder: Embedder
  /** 미리 읽어 둘 폴더들 */
  roots: () => readonly string[]
  /** 폴더를 훑을 때 쓰는 읽기 판정 (Guard.readWalk) */
  readWalk: (root: string) => ReadWalk | null
  /** 그 파일을 지금 읽어도 되는가 (Guard.canRead) */
  canRead: (target: string) => boolean
  /** 문서 파일에서 글 뽑기 (documentReader.ts 의 일꾼) */
  documents: DocumentReader
  /** 사용자가 감자와 이야기하는 중인가. 그동안에는 색인을 쉰다 */
  busy?: () => boolean
  platform: NodeJS.Platform
  home: string
  /** 다시 훑는 간격 */
  rescanMs: number
  /** 켠 뒤 처음 훑기까지 기다리는 시간 */
  firstScanDelayMs?: number
  log?: (line: string) => void
}

export interface KnowledgeStatus {
  /** 임베딩 모델을 쓸 수 있는가 */
  ready: boolean
  files: number
  chunks: number
  scanning: boolean
  /** 지금 훑기에서 아직 읽지 않은 파일 수 */
  pending: number
  problem: string
}

export class KnowledgeBase {
  private readonly store: KnowledgeStore
  private modelReady: boolean | null = null
  private scanning: Promise<void> | null = null
  private abort = new AbortController()
  private timers: NodeJS.Timeout[] = []
  private pending = 0
  private lastScanAt = 0
  private problem = ''

  constructor(private readonly options: KnowledgeOptions) {
    this.store = new KnowledgeStore(options.dir, options.embedder.model)
  }

  /** 저장해 둔 색인을 읽고, 뒤에서 훑기 시작한다 */
  start(): void {
    this.store.load()
    this.abort = new AbortController()
    const { rescanMs, firstScanDelayMs = 15_000 } = this.options
    this.timers.push(setTimeout(() => void this.scan(), firstScanDelayMs))
    this.timers.push(setInterval(() => void this.scan(), rescanMs))
    // 임베딩 모델이 있는지: Ollama 가 아직 꺼져 있으면 알아낼 때까지 가끔 다시 묻는다
    void this.probe()
    this.timers.push(setInterval(() => void (this.modelReady === true || this.probe()), 30_000))
  }

  /** 하던 일을 멈추고 색인을 저장한다 */
  stop(): void {
    for (const timer of this.timers) clearTimeout(timer)
    this.timers = []
    this.abort.abort()
    try {
      this.store.save()
    } catch {
      // 저장하지 못해도 끄는 것을 막지 않는다 (다음에 다시 읽는다)
    }
  }

  /** 내용으로 찾기 도구를 내놓아도 되는가 (임베딩 모델이 있을 때만) */
  available(): boolean {
    return this.modelReady === true
  }

  status(): KnowledgeStatus {
    return { ready: this.modelReady === true, ...this.store.stats(), scanning: this.scanning !== null, pending: this.pending, problem: this.problem }
  }

  private async probe(): Promise<boolean | null> {
    const answer = await this.options.embedder.available()
    if (answer !== null) this.modelReady = answer
    return answer
  }

  /** 폴더를 훑어 새 파일 · 바뀐 파일을 읽어 두고, 사라진 파일은 색인에서 뺀다. 이미 하는 중이면 그 일이 끝나기를 기다린다 */
  scan(): Promise<void> {
    this.scanning ??= this.runScan(this.abort.signal)
      .catch((error: unknown) => {
        if (!this.abort.signal.aborted) {
          this.problem = error instanceof Error ? error.message : String(error)
          this.options.log?.(`[knowledge] 색인을 멈췄습니다: ${this.problem}`)
        }
      })
      .finally(() => {
        this.scanning = null
        this.pending = 0
        this.lastScanAt = Date.now()
        try {
          this.store.save()
        } catch {
          // 다음 훑기에서 다시 적는다
        }
      })
    return this.scanning
  }

  private async idle(signal: AbortSignal): Promise<void> {
    while (this.options.busy?.() === true && !signal.aborted) await sleep(400)
    signal.throwIfAborted()
  }

  private async runScan(signal: AbortSignal): Promise<void> {
    if ((await this.probe()) !== true) {
      this.problem = this.modelReady === false ? `임베딩 모델 "${this.options.embedder.model}" 이(가) 없습니다` : 'Ollama 에 연결할 수 없습니다'
      return
    }
    this.problem = ''
    const started = Date.now()
    const { files, complete } = await findCandidates({
      roots: this.options.roots(),
      readWalk: this.options.readWalk,
      platform: this.options.platform,
      home: this.options.home,
      signal
    })

    // 사라진 파일은 색인에서 뺀다 — 끝까지 훑었을 때만 (중간에 끊겼으면 못 본 것이지 사라진 것이 아니다)
    if (complete) {
      const present = new Set(files.map((file) => file.path))
      for (const known of this.store.paths()) if (!present.has(known)) this.store.remove(known)
    }

    // 새 파일 · 바뀐 파일만 고른다 (크기와 수정 시각이 같으면 그대로 둔다)
    const jobs: { candidate: Candidate; stat: fs.Stats }[] = []
    for (const candidate of files) {
      signal.throwIfAborted()
      let stat: fs.Stats
      try {
        stat = await fs.promises.stat(candidate.path)
      } catch {
        continue
      }
      const known = this.store.get(candidate.path)
      if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) continue
      jobs.push({ candidate, stat })
    }

    this.pending = jobs.length
    let done = 0
    for (const job of jobs) {
      await this.idle(signal)
      await this.indexFile(job.candidate, job.stat, signal)
      this.pending--
      if (++done % SAVE_EVERY === 0) this.store.save()
    }
    if (jobs.length > 0) {
      const { files: count, chunks } = this.store.stats()
      this.options.log?.(`[knowledge] 문서 ${jobs.length}개를 새로 읽었습니다 (${Math.round((Date.now() - started) / 1000)}초). 읽어 둔 문서 ${count}개 · 조각 ${chunks}개`)
    }
  }

  private async indexFile(candidate: Candidate, stat: fs.Stats, signal: AbortSignal): Promise<void> {
    let text = ''
    let kind = '글 파일'
    let note: string | undefined
    if (candidate.kind === 'document') {
      const outcome = await this.options.documents(candidate.path, { fromEnd: false, maxChars: FILE_TEXT_LIMIT }, signal)
      signal.throwIfAborted()
      if (outcome.ok) {
        text = outcome.document.text
        kind = outcome.document.kind
      } else {
        kind = '문서'
        note = outcome.message
      }
    } else {
      let handle: fs.promises.FileHandle | undefined
      try {
        handle = await fs.promises.open(candidate.path, 'r')
        const buffer = Buffer.alloc(Math.min(stat.size, FILE_TEXT_LIMIT * 3))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        const decoded = decodeText(buffer.subarray(0, bytesRead))
        if (decoded === null) note = '글로 읽을 수 없는 파일'
        else text = decoded.slice(0, FILE_TEXT_LIMIT)
      } catch {
        return
      } finally {
        await handle?.close().catch(() => undefined)
      }
    }

    const chunks = note === undefined ? chunkText(text, { maxChunks: FILE_CHUNK_LIMIT }) : []
    if (note === undefined && chunks.length === 0) note = '글이 없는 파일'
    if (!this.store.hasRoom(chunks.length)) {
      this.problem = '읽어 둘 수 있는 양을 다 채워서 일부 문서는 읽어 두지 못했습니다'
      return
    }
    const title = path.basename(candidate.path).replace(/\.[^.]+$/, '')
    const vectors: Float32Array[] = []
    for (let at = 0; at < chunks.length; at += EMBED_BATCH) {
      await this.idle(signal)
      const batch = chunks.slice(at, at + EMBED_BATCH).map((chunk) => chunk.text)
      vectors.push(...(await this.options.embedder.embed(batch, 'document', title, signal)))
    }
    this.store.put({ path: candidate.path, size: stat.size, mtimeMs: stat.mtimeMs, kind, note, chunks }, vectors)
  }

  /**
   * 물음과 관련된 대목을 읽어 둔 문서에서 찾는다.
   * @param name 특정 파일에서만 찾을 때 그 이름(또는 경로)의 일부. 맞는 파일이 없으면 모든 문서에서 찾는다
   */
  async search(query: string, options: { name?: string; limit?: number } = {}, signal: AbortSignal = new AbortController().signal): Promise<ToolResult> {
    const asked = query.replace(/\s+/g, ' ').trim()
    if (asked === '') return { text: '찾을 내용을 적어 주세요 (query).', isError: true }
    const limit = options.limit ?? RESULT_COUNT
    const flat = this.store.flatten()
    const progress = this.scanning !== null && this.pending > 0 ? ` 지금 문서를 읽어 두는 중입니다(${this.pending}개 남음).` : ''
    if (flat.chunks.length === 0) {
      return { text: `아직 읽어 둔 문서가 없습니다.${progress || ' 잠시 뒤에 다시 찾아보세요.'}${this.problem ? ` (${this.problem})` : ''}`, isError: true }
    }
    // 찾을 때마다, 오래됐으면 뒤에서 다시 훑어 둔다 (이번 결과에는 들어가지 않는다)
    if (this.scanning === null && Date.now() - this.lastScanAt > STALE_MS) void this.scan()

    // 지금도 읽어도 되는 파일의 조각만 본다 (설정이 바뀌었을 수 있다)
    const readable = new Map<IndexedFile, boolean>()
    const canUse = (file: IndexedFile): boolean => {
      let answer = readable.get(file)
      if (answer === undefined) {
        answer = this.options.canRead(file.path)
        readable.set(file, answer)
      }
      return answer
    }
    // 파일 이름으로 좁히기: 맞는 파일이 하나도 없으면 좁히지 않는다 (모델이 물음을 그대로 넣기도 한다)
    const wanted = squash(options.name ?? '')
    const named = wanted === '' ? null : new Set(flat.owners.filter((file) => squash(file.path).includes(wanted)))
    const narrowed = named !== null && named.size > 0
    const allowed = (index: number): boolean => canUse(flat.owners[index]) && (!narrowed || (named as Set<IndexedFile>).has(flat.owners[index]))

    const notes: string[] = []
    let byMeaning: number[] = []
    try {
      const [vector] = await this.options.embedder.embed([asked], 'query', undefined, signal)
      // 덜 가까운 조각은 버린다: 관련 없는 물음에도 "가장 가까운 것"은 언제나 나오기 때문이다
      if (vector.length === flat.dims) {
        byMeaning = ranked(vectorScores(vector, flat.matrix, flat.dims), CANDIDATES, similarityFloor(this.options.embedder.model), allowed)
      }
    } catch (error) {
      signal.throwIfAborted()
      notes.push('뜻으로 찾기를 지금 쓸 수 없어서 낱말이 들어 있는 대목만 찾았습니다')
      this.options.log?.(`[knowledge] 물음을 임베딩하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`)
    }
    const byWords = ranked(lexicalScores(queryTerms(asked), flat.keys), CANDIDATES, 0, allowed)

    // 순위를 합치고, 한 파일이 결과를 다 차지하지 않게 한다 (파일을 정해서 찾을 때는 그 파일에서만 고른다)
    const picked: number[] = []
    const perFile = new Map<IndexedFile, number>()
    for (const index of fuse([byMeaning, byWords], CANDIDATES * 2)) {
      const file = flat.owners[index]
      const used = perFile.get(file) ?? 0
      if (!narrowed && used >= PER_FILE) continue
      if (!fs.existsSync(file.path)) continue
      perFile.set(file, used + 1)
      picked.push(index)
      if (picked.length >= limit) break
    }

    const { files } = this.store.stats()
    if (named !== null && !narrowed) notes.push(`이름에 "${options.name}" 이(가) 든 문서는 읽어 둔 것이 없어서 모든 문서에서 찾았습니다`)
    if (progress !== '') notes.push(progress.trim())
    const tail = notes.length > 0 ? `\n\n※ ${notes.join(' ')}` : ''
    if (picked.length === 0) {
      return { text: `문서 내용에서 "${asked}" 찾기: 읽어 둔 문서 ${files}개에서 관련된 대목을 찾지 못했습니다.${tail}`, isError: false }
    }
    const where = narrowed ? `이름에 "${options.name}" 이(가) 든 문서 ${(named as Set<IndexedFile>).size}개` : `읽어 둔 문서 ${files}개`
    const lines = [`문서 내용에서 "${asked}" 찾기: ${where}에서 관련 있어 보이는 대목 ${picked.length}개 (가까운 것부터)`]
    picked.forEach((index, order) => {
      const file = flat.owners[index]
      const chunk = flat.chunks[index]
      const text = chunk.text.length > PASSAGE_LIMIT ? `${chunk.text.slice(0, PASSAGE_LIMIT)} …` : chunk.text
      lines.push('', `[${order + 1}] 파일: ${file.path} (${[file.kind, chunk.label].filter(Boolean).join(' · ')})`, text)
    })
    return { text: lines.join('\n') + tail, isError: false }
  }
}
