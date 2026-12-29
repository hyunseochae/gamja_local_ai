/**
 * 미리 읽어 둘 파일 고르기 — 폴더를 훑어 문서와 글 파일을 찾는다.
 *
 * 이름으로 찾기(search_files)와 같은 규칙으로 훑는다: 가드의 훑기용 판정(Guard.readWalk)으로 읽어도 되는 곳만,
 * 숨김 폴더 · 앱 데이터 · node_modules 는 내려가지 않고, 링크는 따라가지 않는다.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ReadWalk } from '../guard'
import { descendFilter } from '../readTools'

/** 글을 뽑아 읽어 둘 문서 (documents/ 가 읽는 형식) */
export const DOCUMENT_KINDS: ReadonlySet<string> = new Set(['.pdf', '.hwp', '.hwpx', '.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm'])
/** 그대로 읽어 둘 글 파일 */
export const TEXT_KINDS: ReadonlySet<string> = new Set(['.txt', '.md'])

/**
 * 이런 것이 든 폴더는 코드를 짜는 곳이다. 그 안의 txt · md 는 읽어 두지 않는다 (의존성 목록 · 라이선스 · 꾸러미 설명서가 수천 개씩 나온다).
 * 문서(PDF · 한글 · 오피스)는 어디에 있든 읽어 둔다.
 * 실측(Windows PC 의 홈 폴더): txt · md 1,508개 가운데 1,352개가 이런 폴더 안에 있었고, 문서 119개 가운데 111개도 그 안에 있었다.
 */
const PROJECT_MARKERS = new Set([
  '.git',
  'node_modules',
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'pyvenv.cfg',
  'setup.py',
  'cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'gemfile',
  'composer.json',
  '.venv',
  'venv'
])

const WIDTH = 8

export interface Candidate {
  path: string
  kind: 'document' | 'text'
}

export interface ScanOptions {
  roots: readonly string[]
  readWalk: (root: string) => ReadWalk | null
  platform: NodeJS.Platform
  home: string
  signal?: AbortSignal
  /** 훑는 폴더 · 고르는 파일 수의 상한 */
  maxFolders?: number
  maxFiles?: number
}

/**
 * @returns files: 읽어 둘 파일. complete: 끝까지 훑었는가 (아니면 색인에서 "사라진 파일"을 지우면 안 된다)
 */
export async function findCandidates(options: ScanOptions): Promise<{ files: Candidate[]; complete: boolean }> {
  const { maxFolders = 60_000, maxFiles = 20_000 } = options
  const mayDescend = descendFilter(options.platform, options.home)
  const files: Candidate[] = []
  const seen = new Set<string>()
  let complete = true
  let visited = 0

  for (const root of options.roots) {
    const walk = options.readWalk(root)
    // 읽을 수 없거나 없는 폴더는 건너뛴다 (다른 곳의 색인은 지우지 않도록 끝까지 못 훑은 것으로 친다)
    if (walk === null) {
      complete = false
      continue
    }
    const queue: { dir: string; project: boolean }[] = [{ dir: walk.root, project: false }]
    let head = 0
    while (head < queue.length) {
      options.signal?.throwIfAborted()
      if (visited >= maxFolders || files.length >= maxFiles) {
        complete = false
        break
      }
      const batch = queue.slice(head, head + WIDTH)
      head += batch.length
      const listings = await Promise.all(batch.map((item) => fs.promises.readdir(item.dir, { withFileTypes: true }).catch(() => null)))
      for (let index = 0; index < batch.length; index++) {
        const entries = listings[index]
        if (entries === null) {
          // 시작 폴더부터 열지 못했다(없거나 권한이 없다): 그 아래를 못 본 것이므로 끝까지 훑은 것이 아니다
          if (batch[index].dir === walk.root) complete = false
          continue
        }
        visited++
        const { dir } = batch[index]
        const project = batch[index].project || entries.some((entry) => PROJECT_MARKERS.has(entry.name.toLowerCase()))
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const full = path.join(dir, entry.name)
            if (mayDescend(full, entry.name) && walk.allows(dir, entry.name)) queue.push({ dir: full, project })
            continue
          }
          if (!entry.isFile()) continue // 링크 · 장치는 건너뛴다
          const extension = path.extname(entry.name).toLowerCase()
          const kind = DOCUMENT_KINDS.has(extension) ? 'document' : TEXT_KINDS.has(extension) && !project ? 'text' : null
          // 오피스가 문서를 여는 동안 만드는 잠금 파일(~$보고서.docx)은 문서가 아니다
          if (kind === null || entry.name.startsWith('~$') || !walk.allows(dir, entry.name)) continue
          const full = path.join(dir, entry.name)
          if (seen.has(full)) continue
          // 상한을 채웠으면 더 고르지 않는다 (못 고른 파일이 있으므로 끝까지 훑은 것이 아니다)
          if (files.length >= maxFiles) {
            complete = false
            continue
          }
          seen.add(full)
          files.push({ path: full, kind })
        }
      }
    }
  }
  return { files, complete }
}
