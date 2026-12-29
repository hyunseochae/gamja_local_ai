/**
 * 모델이 사용자의 말을 그대로 옮겨 적은 경로를 바로잡는다: "회사 폴더에 있는 파일" → `…\Documents\회사 폴더`.
 *
 * 사용자는 "회사" 라는 폴더를 "회사 폴더" 라고 부른다. 모델은 그 말을 통째로 폴더 이름으로 쓰곤 한다.
 * 실측(2026-12-28, gemma4:e4b): "문서 폴더의 회사 폴더에 있는 파일 전부 바탕화면의 보관 폴더로 옮겨줘" 에 6번 중 2번
 * path 를 `…\Documents\회사 폴더`, destination 을 `…\Desktop\보관 폴더` 로 불러 "폴더를 열 수 없습니다" 로 끝났다.
 *
 * 그 이름의 폴더가 없고, 끝의 "폴더"를 뗀 이름의 폴더가 있을 때만 고친다 ("새 폴더" 처럼 정말 그런 이름의 폴더는 그대로 둔다).
 * 아직 없는 폴더(새로 만들 곳)도 그대로 둔다. 고친 경로는 가드가 처음부터 다시 검사한다 — 여기서 권한을 넓히지 않는다.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ToolCall } from './guard'

export interface PathProbe {
  /**
   * 그 폴더를 읽어도 되는가 (가드의 canRead). 읽어도 되는 폴더의 바로 아래만 들여다본다 —
   * 네트워크 · 장치 경로와 읽기가 막힌 곳은 가드가 여기서 걸러서, 있는지 확인하느라 건드리는 일이 없다.
   */
  canRead: (target: string) => boolean
  exists?: (target: string) => boolean
  isDirectory?: (target: string) => boolean
}

const FOLDER_WORD = /^(.*\S)\s*폴더$/
const PATH_KEYS = ['path', 'source', 'destination'] as const

const existsOnDisk = (target: string): boolean => fs.existsSync(target)
const isDirectoryOnDisk = (target: string): boolean => {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** 경로의 마디 가운데 "○○ 폴더" 꼴이고 그런 이름이 없는 것을, "○○" 폴더가 있으면 그것으로 바꾼다 */
export function dropFolderWord(target: string, probe: PathProbe): string {
  if (!target.includes('폴더') || !path.isAbsolute(target)) return target
  const exists = probe.exists ?? existsOnDisk
  const isDirectory = probe.isDirectory ?? isDirectoryOnDisk
  const { root } = path.parse(target)
  const segments = target
    .slice(root.length)
    .split(/[\\/]+/)
    .filter((segment) => segment !== '')
  let current = root
  let changed = false
  for (const segment of segments) {
    let next = path.join(current, segment)
    const found = FOLDER_WORD.exec(segment)
    if (found && probe.canRead(current) && !exists(next)) {
      const candidate = path.join(current, found[1])
      if (isDirectory(candidate)) {
        next = candidate
        changed = true
      }
    }
    current = next
  }
  return changed ? current : target
}

/** 도구 호출의 경로 인자(path · source · destination)를 바로잡는다. 바뀐 것이 없으면 받은 호출을 그대로 돌려준다 */
export function groundPaths(call: ToolCall, probe: PathProbe): ToolCall {
  let args: Record<string, unknown> | null = null
  for (const key of PATH_KEYS) {
    const value = call.args[key]
    if (typeof value !== 'string') continue
    const fixed = dropFolderWord(value, probe)
    if (fixed !== value) args = { ...(args ?? call.args), [key]: fixed }
  }
  return args ? { ...call, args } : call
}
