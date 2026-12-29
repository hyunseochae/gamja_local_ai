/**
 * 색인 저장소 — 읽어 둔 문서의 조각(글)과 벡터를 메모리에 들고, 디스크에 저장해 둔다.
 *
 * 저장하는 곳은 사용자 데이터 폴더 안이고(이 PC 밖으로 나가지 않는다), 두 파일이다:
 *   index.json   어떤 파일을 읽었는지(경로 · 크기 · 수정 시각) + 조각의 글
 *   vectors.f32  조각마다의 벡터 (index.json 의 조각 순서대로 이어 붙인 32비트 실수)
 * 문서의 글이 그대로 들어 있는 사본이므로, 기능을 끄면 지운다 (knowledge.ts 의 dropIndex).
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Chunk } from './chunk'
import { searchKey } from './search'

const VERSION = 1
/** 조각 수의 상한 (벡터가 메모리에 올라간다: 768차원이면 조각 3만 개에 92MB) */
export const MAX_CHUNKS = 30_000

export interface IndexedFile {
  path: string
  size: number
  mtimeMs: number
  /** 사람이 읽는 종류 ("한글 문서" · "글 파일") */
  kind: string
  /** 조각이 하나도 없는 까닭 (암호 · 글자 없음 · 읽기 실패). 파일이 바뀌기 전에는 다시 읽지 않는다 */
  note?: string
  chunks: Chunk[]
  /** 조각 수 × dims */
  vectors: Float32Array
}

interface SavedIndex {
  version: number
  model: string
  dims: number
  files: { path: string; size: number; mtimeMs: number; kind: string; note?: string; chunks: Chunk[] }[]
}

/** 찾을 때 쓰는, 모든 조각을 한 줄로 편 모습 */
export interface FlatIndex {
  dims: number
  /** 조각 번호 → 그 조각이 든 파일 */
  owners: IndexedFile[]
  chunks: Chunk[]
  /** 낱말 찾기에 쓰는 글 (파일 이름 + 조각의 글, searchKey 로 맞춘 꼴) */
  keys: string[]
  matrix: Float32Array
}

export class KnowledgeStore {
  private readonly files = new Map<string, IndexedFile>()
  private flat: FlatIndex | null = null
  private count = 0
  private dirty = false
  dims = 0

  /**
   * @param dir 색인을 두는 폴더
   * @param model 임베딩 모델 이름. 저장된 색인이 다른 모델로 만든 것이면 쓰지 않는다 (벡터끼리 견줄 수 없다)
   */
  constructor(
    private readonly dir: string,
    readonly model: string
  ) {}

  /** 저장해 둔 색인을 읽는다. 없거나 · 깨졌거나 · 다른 모델의 것이면 빈 색인으로 시작한다 */
  load(): void {
    this.files.clear()
    this.flat = null
    this.count = 0
    this.dims = 0
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(this.dir, 'index.json'), 'utf8')) as SavedIndex
      if (saved.version !== VERSION || saved.model !== this.model || !Number.isInteger(saved.dims) || saved.dims <= 0) return
      const raw = fs.readFileSync(path.join(this.dir, 'vectors.f32'))
      const total = saved.files.reduce((sum, file) => sum + file.chunks.length, 0)
      if (raw.length !== total * saved.dims * 4) return
      // 파일의 바이트를 그대로 가리키지 않고 복사한다 (자리 맞춤과 수명을 걱정하지 않아도 되게)
      const all = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length))
      let at = 0
      for (const file of saved.files) {
        const size = file.chunks.length * saved.dims
        this.files.set(file.path, { ...file, vectors: all.subarray(at, at + size) })
        at += size
        this.count += file.chunks.length
      }
      this.dims = saved.dims
    } catch {
      this.files.clear()
      this.count = 0
      this.dims = 0
    }
  }

  /** 바뀐 것이 있으면 디스크에 적는다 (임시 파일에 쓴 뒤 이름을 바꿔, 쓰다 만 색인이 남지 않게) */
  save(): void {
    if (!this.dirty) return
    fs.mkdirSync(this.dir, { recursive: true })
    const files = [...this.files.values()]
    const saved: SavedIndex = {
      version: VERSION,
      model: this.model,
      dims: this.dims,
      files: files.map(({ vectors: _vectors, ...rest }) => rest)
    }
    const matrix = new Float32Array(this.count * this.dims)
    let at = 0
    for (const file of files) {
      matrix.set(file.vectors, at)
      at += file.vectors.length
    }
    const write = (name: string, data: string | Uint8Array): void => {
      const target = path.join(this.dir, name)
      fs.writeFileSync(`${target}.tmp`, data)
      fs.renameSync(`${target}.tmp`, target)
    }
    write('vectors.f32', new Uint8Array(matrix.buffer, matrix.byteOffset, matrix.byteLength))
    write('index.json', JSON.stringify(saved))
    this.dirty = false
  }

  get(file: string): IndexedFile | undefined {
    return this.files.get(file)
  }

  paths(): string[] {
    return [...this.files.keys()]
  }

  /** 읽어 둔 파일 수(조각이 있는 것만)와 조각 수 */
  stats(): { files: number; chunks: number } {
    let files = 0
    for (const file of this.files.values()) if (file.chunks.length > 0) files++
    return { files, chunks: this.count }
  }

  /** 조각을 더 넣을 자리가 있는가 */
  hasRoom(extra: number): boolean {
    return this.count + extra <= MAX_CHUNKS
  }

  /** 파일 하나의 조각을 넣는다 (있던 것은 바꾼다). 벡터의 차원이 색인과 다르면 넣지 않는다 */
  put(file: Omit<IndexedFile, 'vectors'>, vectors: readonly Float32Array[]): boolean {
    const dims = vectors[0]?.length ?? this.dims
    if (vectors.length !== file.chunks.length || vectors.some((vector) => vector.length !== dims)) return false
    if (this.count > 0 && vectors.length > 0 && this.dims !== 0 && dims !== this.dims) return false
    this.remove(file.path)
    if (vectors.length > 0) this.dims = dims
    const joined = new Float32Array(vectors.length * dims)
    vectors.forEach((vector, index) => joined.set(vector, index * dims))
    this.files.set(file.path, { ...file, vectors: joined })
    this.count += file.chunks.length
    this.flat = null
    this.dirty = true
    return true
  }

  remove(file: string): void {
    const old = this.files.get(file)
    if (!old) return
    this.files.delete(file)
    this.count -= old.chunks.length
    this.flat = null
    this.dirty = true
  }

  /** 모든 조각을 한 줄로 편 모습 (바뀌기 전까지 다시 만들지 않는다) */
  flatten(): FlatIndex {
    if (this.flat) return this.flat
    const owners: IndexedFile[] = []
    const chunks: Chunk[] = []
    const keys: string[] = []
    const matrix = new Float32Array(this.count * this.dims)
    let at = 0
    for (const file of this.files.values()) {
      const name = path.basename(file.path)
      for (const chunk of file.chunks) {
        owners.push(file)
        chunks.push(chunk)
        keys.push(searchKey(`${name}\n${chunk.text}`))
      }
      matrix.set(file.vectors, at)
      at += file.vectors.length
    }
    this.flat = { dims: this.dims, owners, chunks, keys, matrix }
    return this.flat
  }

  /** 색인을 통째로 지운다 (메모리와 디스크 모두) */
  drop(): void {
    this.files.clear()
    this.flat = null
    this.count = 0
    this.dims = 0
    this.dirty = false
    dropIndex(this.dir)
  }
}

/** 디스크의 색인 파일을 지운다 (기능을 껐을 때 문서 글의 사본이 남지 않게) */
export function dropIndex(dir: string): void {
  for (const name of ['index.json', 'vectors.f32', 'index.json.tmp', 'vectors.f32.tmp']) {
    try {
      fs.rmSync(path.join(dir, name), { force: true })
    } catch {
      // 못 지워도 앱을 멈추지 않는다
    }
  }
}
