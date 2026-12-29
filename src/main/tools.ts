/**
 * 도구 레지스트리 — 모델에게 보여 줄 도구 목록과 "유일한" 실행 진입점.
 *
 * execute() 는 가드가 발급한 1회용 티켓만 받는다. 티켓에는 검증·승인된 인자가 들어 있고
 * 그 인자 그대로만 실행하므로, 가드를 거치지 않거나 승인과 다른 내용으로 실행하는 길이 없다.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { folderName } from '@shared/toolLabels'
import { DAY_MS, formatDate, formatSize, formatWhen, startOfDay } from './fileFormat'
import { isInside, type Guard, type GuardTicket, type MovePlan, type OrganizePlan, type ReadWalk, type ToolTraits } from './guard'
import type { DocumentReader } from './documentReader'
import { describeImage, type ImageDependencies } from './imageTools'
import { copyFile, fileInfo, readTextFile, searchFiles } from './readTools'
import type { McpManager, ToolResult } from './mcpManager'

export type { ToolResult }

export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  traits: ToolTraits
  source: string
}

/** 에이전트가 의존하는 도구 인터페이스 (테스트에서 대체 가능) */
export interface ToolRuntime {
  ready(): Promise<void>
  definitions(): ToolDefinition[]
  traitsOf(name: string): ToolTraits | undefined
  execute(ticket: GuardTicket, signal: AbortSignal): Promise<ToolResult>
}

interface BuiltinTool extends ToolDefinition {
  run(args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<ToolResult>
  /** 지금 쓸 수 있는 도구인가. 거짓이면 모델에게 보여 주지 않는다 (이미지를 볼 수 없는 모델에서의 describe_image) */
  enabled?(): boolean
}

export interface BuiltinDependencies {
  platform: NodeJS.Platform
  /** 홈 폴더. 파일을 찾을 때 그 안의 앱 데이터 폴더(macOS 의 ~/Library)를 건너뛰는 데 쓴다 */
  home?: string
  /** 파일을 옮기고 지울 수 있는 폴더 */
  allowedDirectories: readonly string[]
  /** 새 파일을 만들 수 있는 폴더. 없으면 allowedDirectories 와 같다 */
  outputDirectories?: readonly string[]
  /** 그 경로를 읽어도 되는가 (가드에게 묻는다). 없으면 모두 읽을 수 있다고 본다 — 가드가 이미 검증한 경로만 들어오므로 */
  canRead?: (target: string) => boolean
  /** 폴더를 훑을 때 하위 항목마다 쓰는 읽기 판정 (Guard.readWalk). 없으면 항목마다 canRead 로 묻는다 */
  readWalk?: (root: string) => ReadWalk | null
  /** 휴지통으로 보내기 (Electron shell.trashItem) */
  trash: (target: string) => Promise<void>
  /** 현재 시각 (테스트에서 바꿔 끼운다) */
  now?: () => Date
  /** 인터넷을 쓰는 도구의 실행부. 없는 것은 도구 목록에 넣지 않는다 (설정에서 끈 도구) */
  internet?: InternetRunners
  /** 이미지를 보는 도구(describe_image)의 실행부. 없으면 도구 목록에 넣지 않는다 */
  image?: ImageRunner
  /** 문서 파일(PDF · 한글 · 오피스)에서 글을 뽑는 일꾼 (documentReader.ts). 없으면 read_text_file 은 글로 된 파일만 읽는다 */
  documents?: DocumentReader
  /** 읽어 둔 문서의 내용에서 찾기 (knowledge/). 없으면 도구 목록에 넣지 않는다 */
  knowledge?: KnowledgeRunner
}

/** 읽어 둔 문서의 내용에서 찾는 일 (knowledge/knowledge.ts) */
export interface KnowledgeRunner {
  /** 지금 쓸 수 있는가 (임베딩 모델이 있을 때). 거짓인 동안에는 모델에게 이 도구를 보여 주지 않는다 */
  available: () => boolean
  search: (query: string, name: string, signal: AbortSignal) => Promise<ToolResult>
}

/** 이미지를 모델에게 보여 주는 일 (imageTools.ts). 이미지는 이 PC 의 Ollama 로만 간다 */
export interface ImageRunner extends ImageDependencies {
  /** 지금 모델이 이미지를 볼 수 있는가. 거짓인 동안에는 모델에게 이 도구를 보여 주지 않는다 */
  available: () => boolean
}

/**
 * 인터넷 도구가 실제로 하는 일. 인자는 가드가 다듬어 티켓에 담은 값 그대로 들어온다 (guard.ts 의 인터넷 도구 판정).
 * 어디에 접속하는지는 internet.ts · mail.ts 에 있다.
 */
export interface InternetRunners {
  weather?: (place: string, days: number, signal: AbortSignal) => Promise<ToolResult>
  search?: (query: string, signal: AbortSignal) => Promise<ToolResult>
  email?: (mail: { from: string; to: string[]; subject: string; text: string }, signal: AbortSignal) => Promise<ToolResult>
}

/**
 * 모델에게 보여 줄 도구 설명. 여기에 없는 도구는 MCP 서버가 준 설명을 그대로 쓴다.
 *
 * 파일시스템 서버의 원래 설명은 도구마다 수백 자라, 그대로 보내면 도구 목록만으로 컨텍스트의 절반을 쓴다.
 * 로컬 모델은 프롬프트가 짧을수록 첫 응답이 빠르고 도구도 더 정확히 고르므로, 고르는 데 필요한 말만 남긴다.
 */
export const CONCISE_DESCRIPTIONS: Record<string, string> = {
  read_text_file: '텍스트 파일의 내용을 읽는다. head·tail 로 앞·뒤 N줄만 읽을 수 있다.',
  read_multiple_files: '여러 텍스트 파일을 한 번에 읽는다.',
  write_file: '새 파일을 만들거나 기존 파일을 통째로 덮어쓴다. 상위 폴더가 먼저 있어야 한다.',
  append_file: '파일 끝에 글을 덧붙인다(파일이 없으면 만든다). 줄바꿈은 직접 넣는다.',
  edit_file: '파일에서 oldText 를 찾아 newText 로 바꾼다. 일부만 고칠 때 쓴다.',
  create_directory: '폴더를 만든다. 상위 폴더도 함께 만들고, 이미 있으면 그대로 성공한다.',
  list_directory: '폴더 바로 아래의 파일([FILE])과 폴더([DIR]) 목록을 본다.',
  list_directory_with_sizes: '폴더 목록을 파일 크기와 함께 본다. 크기가 필요할 때만 쓴다.',
  directory_tree: '폴더 구조를 하위 폴더까지 한 번에 본다.',
  move_file: '파일·폴더를 옮기거나 이름을 바꾼다. destination 은 새 이름까지 포함한 전체 경로이고, 그 자리에 이미 있으면 실패한다.',
  copy_file: '파일 하나를 복사한다. destination 은 새 이름까지 포함한 전체 경로이고, 덮어쓰지 않는다.',
  search_files: '이름으로 파일을 찾는다(내용 검색 아님). pattern 은 glob: "*.pdf" 는 바로 아래, "**/*.pdf" 는 모든 하위 폴더.',
  get_file_info: '파일·폴더의 크기와 만든·수정한 시각 등을 본다.',
  list_allowed_directories: '접근할 수 있는 폴더 목록을 본다.'
}

/** 경로 인자마다 반복되는 안내 문구. 같은 내용이 시스템 프롬프트에 한 번 들어 있다. */
const PATH_BOILERPLATE = /\s*Absolute, or relative to an allowed directory; it must resolve inside the allowed directories\./g

/** JSON Schema 에서 모델이 도구를 호출하는 데 필요 없는 부분을 걷어 낸다. */
export function slimSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(slimSchema)
  if (schema === null || typeof schema !== 'object') return schema
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && value !== null && typeof value === 'object') {
      // 여기의 키는 인자 이름이므로 걸러 내지 않는다
      result.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, slimSchema(child)]))
    } else if (key === '$schema' || key === 'additionalProperties' || key === 'default') {
      continue
    } else if (key === 'maximum' && typeof value === 'number' && value >= Number.MAX_SAFE_INTEGER) {
      continue
    } else if (key === 'description' && typeof value === 'string') {
      result.description = value.replace(PATH_BOILERPLATE, '').trim()
    } else {
      result[key] = slimSchema(value)
    }
  }
  return result
}

// ───────────────────────────── 폴더 살펴보기 ─────────────────────────────

/**
 * 한 번에 보여 주는 항목 수. 폴더가 아무리 커도 모델이 읽고 답하는 양이 일정하도록 묶어 둔다.
 * 40개이던 때에는 항목이 55개인 다운로드 폴더에서 "사진 전부 보여줘" 에 사진 43개 가운데 40개만 답했다 (실측 2026-12-28, gemma4:e4b —
 * 나머지 3개는 목록에 나오지 않았다). 한 줄이 40자쯤이라 100개여도 4,000자다.
 */
export const LIST_LIMIT = 100
/** 목록에서 빼는 시스템 파일 (Windows 의 desktop.ini · thumbs.db, macOS 의 .DS_Store · .localized) */
const LIST_SKIPPED = new Set(['desktop.ini', 'thumbs.db', '.ds_store', '.localized'])

/**
 * 폴더 바로 아래 항목을 최신순으로 보여 준다. (MCP 서버의 list_directory 를 대신한다)
 *
 * 서버의 list_directory 는 이름만, 그것도 전부 돌려준다. 그래서 "오늘 받은 파일"을 가려낼 수 없고,
 * 파일이 수백 개인 다운로드 폴더에서는 모델이 목록을 통째로 읊느라 답이 끝나지 않는다.
 * 여기서는 날짜·크기를 함께 주고, 최근 N일로 거를 수 있게 하고, 보여 주는 개수를 묶어 둔다.
 *
 * 항목의 날짜는 "이 폴더에 생긴 시각"과 "마지막으로 바뀐 시각" 중 늦은 쪽이다.
 * (내려받은 파일은 수정 시각이 원본 서버의 옛 시각으로 남아 있는 일이 흔하다)
 */
export async function listDirectory(dir: string, days: number | null, now: Date, limit: number = LIST_LIMIT): Promise<ToolResult> {
  let names: string[]
  try {
    names = await fs.promises.readdir(dir)
  } catch (error) {
    return { text: `폴더를 열 수 없습니다: ${error instanceof Error ? error.message : String(error)}`, isError: true }
  }

  const entries: { name: string; isDir: boolean; size: number; when: Date }[] = []
  await Promise.all(
    names.map(async (name) => {
      if (LIST_SKIPPED.has(name.toLowerCase())) return
      try {
        const stat = await fs.promises.lstat(path.join(dir, name))
        entries.push({ name, isDir: stat.isDirectory(), size: stat.size, when: new Date(Math.max(stat.birthtimeMs, stat.mtimeMs)) })
      } catch {
        // 그사이 사라졌거나 읽을 수 없는 항목은 건너뛴다
      }
    })
  )
  entries.sort((a, b) => b.when.getTime() - a.when.getTime() || a.name.localeCompare(b.name))

  const files = entries.filter((entry) => !entry.isDir)
  const lines = [`폴더: ${dir}`, `전체: 파일 ${files.length}개, 폴더 ${entries.length - files.length}개`]

  if (files.length > 0) {
    const counts = new Map<string, number>()
    for (const file of files) {
      const extension = path.extname(file.name).toLowerCase() || '(확장자 없음)'
      counts.set(extension, (counts.get(extension) ?? 0) + 1)
    }
    const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    const shown = ranked.slice(0, 10).map(([extension, count]) => `${extension} ${count}개`)
    lines.push(`파일 종류: ${shown.join(', ')}${ranked.length > 10 ? ` 외 ${ranked.length - 10}종` : ''}`)
  }

  let selected = entries
  if (days !== null) {
    const since = new Date(startOfDay(now).getTime() - (days - 1) * DAY_MS)
    selected = entries.filter((entry) => entry.when.getTime() >= since.getTime())
    const period = days === 1 ? `오늘(${formatDate(now)})` : `최근 ${days}일(${formatDate(since)}부터)`
    lines.push(selected.length > 0 ? `${period} 받거나 바뀐 항목: ${selected.length}개` : `${period} 받거나 바뀐 항목이 없습니다.`)
  }

  if (selected.length > 0) {
    lines.push('', days === null ? '최신순 목록:' : '목록:')
    for (const entry of selected.slice(0, limit)) {
      lines.push(
        entry.isDir
          ? `[DIR] ${entry.name}  (${formatWhen(entry.when, now)})`
          : `[FILE] ${entry.name}  (${formatSize(entry.size)}, ${formatWhen(entry.when, now)})`
      )
    }
    if (selected.length > limit) {
      lines.push(`… 더 오래된 ${selected.length - limit}개는 생략했습니다.`)
    }
  }
  return { text: lines.join('\n'), isError: false }
}

/** 모델이 준 days 값을 1 이상의 정수로 다듬는다. 없거나 이상하면 null(전체). */
export function parseDays(value: unknown): number | null {
  const days = typeof value === 'string' ? Number(value) : value
  if (typeof days !== 'number' || !Number.isFinite(days) || days < 1) return null
  return Math.min(Math.floor(days), 3650)
}

// ───────────────────────────── 폴더 정리 ─────────────────────────────

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target)
    return true
  } catch {
    return false
  }
}

async function moveOne(source: string, destination: string): Promise<void> {
  try {
    await fs.promises.rename(source, destination)
  } catch (error) {
    // 다른 드라이브로는 이름 바꾸기로 옮길 수 없다: 복사한 뒤 원본을 지운다
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await fs.promises.copyFile(source, destination, fs.constants.COPYFILE_EXCL)
    await fs.promises.unlink(source)
  }
}

const sample = (names: string[], max = 5): string => names.slice(0, max).join(', ') + (names.length > max ? ` 외 ${names.length - max}개` : '')

/** 파일 · 폴더 하나를 옮기거나 이름을 바꾼다. 옮겨 넣을 폴더가 없으면 만들고, 그 자리에 이미 있으면 덮어쓰지 않는다. */
export async function moveFile(source: string, destination: string): Promise<ToolResult> {
  if (source === '' || destination === '') return { text: 'source 와 destination 이 필요합니다.', isError: true }
  try {
    if (!(await pathExists(source))) return { text: `옮길 파일이 없습니다: ${source}`, isError: true }
    if (await pathExists(destination)) return { text: `그 자리에 같은 이름이 이미 있어서 옮기지 않았습니다: ${destination}`, isError: true }
    await fs.promises.mkdir(path.dirname(destination), { recursive: true })
    await moveOne(source, destination)
    return { text: `옮겼습니다: ${source} → ${destination}`, isError: false }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const reason = code === 'EISDIR' || code === 'EPERM' ? '폴더는 다른 드라이브로 옮길 수 없습니다' : error instanceof Error ? error.message : String(error)
    return { text: `옮기지 못했습니다: ${reason}`, isError: true }
  }
}

/** 폴더를 만든다. 상위 폴더도 함께 만들고, 이미 있으면 그대로 성공한다. */
export async function createDirectory(target: string): Promise<ToolResult> {
  if (target === '') return { text: 'path 가 필요합니다.', isError: true }
  try {
    await fs.promises.mkdir(target, { recursive: true })
    return { text: `폴더를 만들었습니다: ${target}`, isError: false }
  } catch (error) {
    return { text: `폴더를 만들지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, isError: true }
  }
}

/**
 * 가드가 확정하고 사용자가 고른 옮기기 계획(plan.moves)을 그대로 실행한다. 목록에 없는 파일은 건드리지 않는다.
 * 같은 이름의 파일이 이미 있으면 덮어쓰지 않고 건너뛴다.
 */
export async function moveFiles(plan: MovePlan, signal: AbortSignal): Promise<ToolResult> {
  const skipped: string[] = []
  const failed: string[] = []
  let moved = 0
  let stopped = false
  if (plan.moves.length > 0) {
    try {
      await fs.promises.mkdir(plan.destination, { recursive: true })
    } catch (error) {
      return { text: `옮겨 넣을 폴더를 만들지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, isError: true }
    }
  }
  for (const move of plan.moves) {
    if (signal.aborted) {
      stopped = true
      break
    }
    const name = path.basename(move.source)
    try {
      if (await pathExists(move.destination)) {
        skipped.push(name)
        continue
      }
      await moveOne(move.source, move.destination)
      moved++
    } catch (error) {
      failed.push(`${name} (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  // 한 폴더에서 골랐는데 맞는 파일이 없다: 하위 폴더나 다른 곳에 있을 수 있으니 찾아보게 한다.
  // 실측(gemma4:e4b): "회의록 파일 바탕화면으로 옮겨줘" 에 문서 폴더 바로 아래에서만 골라 보고 "찾을 수 없어서 옮기지 못했습니다" 로 끝냈다 (회의록은 문서\회사 에 있었다).
  const nothing =
    plan.from !== undefined
      ? `옮길 파일이 없습니다: ${plan.from} 폴더 바로 아래에는 맞는 파일이 없습니다. 하위 폴더나 다른 폴더에 있을 수 있으니, search_files 로 찾은 다음 찾은 경로를 sources 에 넣어 move_files 를(하나면 move_file 을) 다시 호출하세요.`
      : '옮길 파일이 없습니다 (맞는 파일이 없거나 이미 그 폴더에 있습니다).'
  const lines = [moved > 0 ? `파일 ${moved}개를 ${plan.destination} 폴더로 옮겼습니다.` : plan.moves.length === 0 ? nothing : '옮긴 파일이 없습니다.']
  if ((plan.excluded ?? 0) > 0) lines.push(`사용자가 목록에서 빼서 옮기지 않고 그대로 둔 파일 ${plan.excluded}개 (전부 옮긴 것이 아닙니다)`)
  if (skipped.length > 0) lines.push(`같은 이름의 파일이 이미 있어서 건너뜀 ${skipped.length}개: ${sample(skipped)}`)
  if (failed.length > 0) lines.push(`옮기지 못함 ${failed.length}개: ${sample(failed, 3)}`)
  if (plan.missing.length > 0) lines.push(`찾을 수 없어서 뺀 경로 ${plan.missing.length}개: ${sample(plan.missing, 3)}`)
  if (plan.deferred > 0) lines.push(`한 번에 옮길 수 있는 수를 넘어 남겨 둔 파일 ${plan.deferred}개 (같은 말로 한 번 더 실행하면 옮겨집니다)`)
  if (stopped) lines.push('사용자가 중단해서 여기까지만 옮겼습니다.')
  return { text: lines.join('\n'), isError: moved === 0 && failed.length > 0 }
}

/**
 * 가드가 확정한 정리 계획(plan.moves)을 그대로 실행한다. 목록에 없는 파일은 건드리지 않는다.
 * 같은 이름의 파일이 이미 있으면 덮어쓰지 않고 건너뛴다.
 */
export async function organizeFiles(plan: OrganizePlan, signal: AbortSignal): Promise<ToolResult> {
  const moved = new Map<string, number>()
  const skipped: string[] = []
  const failed: string[] = []
  let stopped = false

  for (const move of plan.moves) {
    if (signal.aborted) {
      stopped = true
      break
    }
    const name = path.basename(move.source)
    const folder = path.dirname(move.destination)
    try {
      await fs.promises.mkdir(folder, { recursive: true })
      if (await pathExists(move.destination)) {
        skipped.push(name)
        continue
      }
      await moveOne(move.source, move.destination)
      moved.set(folder, (moved.get(folder) ?? 0) + 1)
    } catch (error) {
      failed.push(`${name} (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  const total = [...moved.values()].reduce((sum, count) => sum + count, 0)
  const lines = [total > 0 ? `파일 ${total}개를 옮겼습니다.` : '옮긴 파일이 없습니다.']
  for (const [folder, count] of moved) lines.push(`- ${folderName(folder)} 폴더: ${count}개`)
  if (skipped.length > 0) lines.push(`같은 이름의 파일이 이미 있어서 건너뜀 ${skipped.length}개: ${sample(skipped)}`)
  if (failed.length > 0) lines.push(`옮기지 못함 ${failed.length}개: ${sample(failed, 3)}`)
  if ((plan.excluded ?? 0) > 0) lines.push(`사용자가 목록에서 빼서 옮기지 않고 그대로 둔 파일 ${plan.excluded}개 (전부 옮긴 것이 아닙니다)`)
  if (plan.unmatched > 0) lines.push(`어느 규칙에도 해당하지 않아 그대로 둔 파일 ${plan.unmatched}개: ${sample(plan.unmatchedSamples, 8)}`)
  if (plan.deferred > 0) lines.push(`한 번에 옮길 수 있는 수를 넘어 남겨 둔 파일 ${plan.deferred}개 (같은 규칙으로 한 번 더 실행하면 옮겨집니다)`)
  if (stopped) lines.push('사용자가 중단해서 여기까지만 옮겼습니다.')
  return { text: lines.join('\n'), isError: total === 0 && failed.length > 0 }
}

const SHELL_TIMEOUT_MS = 30_000
const SHELL_OUTPUT_LIMIT = 16_000

function killTree(pid: number | undefined, platform: NodeJS.Platform): void {
  if (pid === undefined) return
  try {
    if (platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    // 셸을 프로세스 그룹의 우두머리로 띄웠으므로(detached) 음수 pid 로 그 그룹 전체를 끝낸다.
    // 셸만 끝내면 파이프라인의 자식들이 살아남아 출력 파이프를 붙들고, 시간 초과가 끝나지 않는다.
    else process.kill(-pid, 'SIGKILL')
  } catch {
    // 이미 끝난 프로세스
  }
}

/** 허용 폴더 안(cwd)에서 셸 명령을 실행한다. 명령·cwd 검증과 승인은 가드가 이미 마친 상태다. */
export function runShell(command: string, cwd: string, platform: NodeJS.Platform, signal: AbortSignal): Promise<ToolResult> {
  return new Promise((resolve) => {
    const [file, args] =
      platform === 'win32'
        ? [
            'powershell.exe',
            [
              '-NoLogo',
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              // 한글 출력이 깨지지 않도록 UTF-8 로 맞춘다.
              `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; ${command}`
            ]
          ]
        : ['/bin/sh', ['-c', command]]

    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const child = spawn(file, args, { cwd, windowsHide: true, detached: platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })

    const finish = (result: ToolResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const onAbort = (): void => {
      killTree(child.pid, platform)
      finish({ text: '사용자가 중단했습니다.', isError: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid, platform)
    }, SHELL_TIMEOUT_MS)
    signal.addEventListener('abort', onAbort, { once: true })

    const collect = (current: string, chunk: Buffer): string =>
      current.length >= SHELL_OUTPUT_LIMIT ? current : (current + chunk.toString('utf8')).slice(0, SHELL_OUTPUT_LIMIT)
    child.stdout.on('data', (chunk: Buffer) => (stdout = collect(stdout, chunk)))
    child.stderr.on('data', (chunk: Buffer) => (stderr = collect(stderr, chunk)))

    child.on('error', (error) => finish({ text: `명령을 시작하지 못했습니다: ${error.message}`, isError: true }))
    child.on('close', (code) => {
      const parts = [timedOut ? `시간 초과(${SHELL_TIMEOUT_MS / 1000}초)로 중단했습니다.` : `종료 코드: ${code ?? '알 수 없음'}`]
      if (stdout.trim() !== '') parts.push(`[stdout]\n${stdout.trimEnd()}`)
      if (stderr.trim() !== '') parts.push(`[stderr]\n${stderr.trimEnd()}`)
      if (stdout.trim() === '' && stderr.trim() === '') parts.push('(출력 없음)')
      finish({ text: parts.join('\n'), isError: timedOut || code !== 0 })
    })
  })
}

/** 날씨 · 검색 · 메일. 실행부가 주어진(= 설정에서 켠) 도구만 만든다. */
function createInternetTools(run: InternetRunners): BuiltinTool[] {
  const tools: BuiltinTool[] = []
  const { weather, search, email } = run
  if (weather) {
    tools.push({
      name: 'get_weather',
      source: 'builtin',
      traits: { readOnly: true, destructive: false },
      description: '어느 지역의 지금 날씨와 오늘·내일·모레의 예보(기온·강수확률)를 알아본다.',
      parameters: {
        type: 'object',
        properties: {
          place: { type: 'string', description: '지역 이름. 예: "서울", "해운대구", "제주". 사용자가 지역을 말하지 않았으면 넣지 않는다.' },
          days: { type: 'integer', description: '사흘보다 먼 날을 물었을 때만 넣는다. 오늘부터 며칠치를 볼지(4~7).' }
        }
      },
      run(args, signal) {
        return weather(String(args.place ?? ''), Number(args.days), signal)
      }
    })
  }
  if (search) {
    tools.push({
      name: 'web_search',
      source: 'builtin',
      traits: { readOnly: true, destructive: false },
      description: '웹에서 검색해 결과 목록(제목·요약·주소)을 가져온다. 사용자가 검색을 부탁했거나 뉴스·일정·가격 같은 바깥 세상의 사실을 물었을 때만 쓴다.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '검색어. 짧은 낱말 몇 개로 쓴다.' } },
        required: ['query']
      },
      run(args, signal) {
        return search(String(args.query ?? ''), signal)
      }
    })
  }
  if (email) {
    tools.push({
      name: 'send_email',
      source: 'builtin',
      // 되돌릴 수 없고 이 PC 밖으로 내용이 나간다. 가드가 언제나 승인을 받는다
      traits: { readOnly: false, destructive: true },
      description: '글로 된 메일을 보낸다. 사용자가 승인해야 보내진다.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '받는 사람의 메일 주소. 여러 명이면 쉼표로 나눈다. 사용자가 알려 준 주소만 쓴다.' },
          subject: { type: 'string', description: '메일 제목' },
          body: { type: 'string', description: '메일 본문' }
        },
        required: ['to', 'subject', 'body']
      },
      run(args, signal) {
        // 인자는 가드가 만든 것이다: from · to(배열) · subject · body (guard.ts evaluateEmail)
        return email(
          { from: String(args.from ?? ''), to: Array.isArray(args.to) ? args.to.map(String) : [], subject: String(args.subject ?? ''), text: String(args.body ?? '') },
          signal
        )
      }
    })
  }
  return tools
}

/**
 * 이미지 보기. 실행부가 주어졌을 때만 만들고, 지금 모델이 이미지를 볼 수 있을 때만 모델에게 보여 준다.
 * 경로는 가드가 읽기 범위로 검사한다 (guard.ts 의 PATH_ARGUMENTS).
 */
function createImageTools(image: ImageRunner | undefined): BuiltinTool[] {
  if (!image) return []
  return [
    {
      name: 'describe_image',
      source: 'builtin',
      traits: { readOnly: true, destructive: false },
      description:
        '사진·그림 파일(jpg·png·gif·bmp·webp)을 직접 보고 무엇이 담겨 있는지 알려 준다. 이미지 파일이 어떤 파일인지, 안에 무엇이 있는지 · 뭐라고 적혀 있는지 물으면 쓴다.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '볼 이미지 파일의 절대 경로' },
          question: { type: 'string', description: '사용자가 그 이미지에 대해 따로 물은 것. 예: "여기 적힌 전화번호가 뭐야?". 무엇이 담겼는지만 물었으면 넣지 않는다.' }
        },
        required: ['path']
      },
      enabled: () => image.available(),
      run(args, signal) {
        if (!image.available()) return Promise.resolve({ text: '지금 쓰는 모델은 이미지를 볼 수 없습니다. 파일 이름 · 크기 · 날짜만 알려 줄 수 있습니다 (get_file_info).', isError: true })
        return describeImage(String(args.path ?? ''), typeof args.question === 'string' ? args.question : '', image, signal)
      }
    }
  ]
}

/**
 * 문서 내용에서 찾기. 실행부가 주어졌을 때만 만들고, 임베딩 모델을 쓸 수 있을 때만 모델에게 보여 준다.
 * 경로 인자가 없다: 색인에는 가드가 읽어도 된다고 한 파일만 들어 있고, 결과는 돌려주기 전에 다시 확인한다 (knowledge.ts).
 */
function createKnowledgeTools(knowledge: KnowledgeRunner | undefined): BuiltinTool[] {
  if (!knowledge) return []
  return [
    {
      name: 'search_documents',
      source: 'builtin',
      traits: { readOnly: true, destructive: false },
      description:
        '이 컴퓨터의 문서(PDF·한글·워드·엑셀·파워포인트·txt)를 미리 읽어 둔 것에서, 내용으로 관련된 대목을 찾는다. 어느 파일에 적혀 있는지 모르는 내용을 물을 때, "○○에 대한 문서"·"○○라고 적힌 파일"을 찾을 때 쓴다 (파일 이름으로 찾는 것은 search_files).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '찾을 내용. 사용자가 궁금해하는 것을 그대로 적는다. 예: "견적 유효기간", "지붕 수리는 언제 하기로 했는지"' },
          name: { type: 'string', description: '특정 파일 안에서만 찾을 때 그 파일 이름의 일부. 예: "계약서". 모든 문서에서 찾을 때는 넣지 않는다.' }
        },
        required: ['query']
      },
      enabled: () => knowledge.available(),
      run(args, signal) {
        if (!knowledge.available()) return Promise.resolve({ text: '지금은 문서 내용으로 찾을 수 없습니다 (임베딩 모델이 준비되지 않았습니다). 파일 이름으로 찾으려면 search_files 를 쓰세요.', isError: true })
        return knowledge.search(String(args.query ?? ''), typeof args.name === 'string' ? args.name : '', signal)
      }
    }
  ]
}

export function createBuiltinTools(deps: BuiltinDependencies): BuiltinTool[] {
  const shellName = deps.platform === 'win32' ? 'Windows PowerShell' : 'sh'
  const now = deps.now ?? ((): Date => new Date())
  const canRead = deps.canRead ?? ((): boolean => true)
  const outputDirectories = deps.outputDirectories && deps.outputDirectories.length > 0 ? deps.outputDirectories : deps.allowedDirectories
  return [
    {
      name: 'read_text_file',
      source: 'builtin',
      traits: { readOnly: true, destructive: false },
      description: deps.documents
        ? '파일의 내용을 읽는다. 글로 된 파일(txt·md·csv·json·코드 등)과 문서 파일(PDF·한글 hwp/hwpx·워드 docx·엑셀 xlsx·파워포인트 pptx)을 읽을 수 있다. head·tail 로 앞·뒤 N줄만 읽을 수 있다. 사진·그림의 내용은 읽지 못한다.'
        : '글로 된 파일(txt·md·csv·json·코드 등)의 내용을 읽는다. head·tail 로 앞·뒤 N줄만 읽을 수 있다. PDF·한글·워드·사진의 내용은 읽지 못한다.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '읽을 파일의 절대 경로' },
          head: { type: 'integer', description: '앞에서부터 읽을 줄 수' },
          tail: { type: 'integer', description: '뒤에서부터 읽을 줄 수' }
        },
        required: ['path']
      },
      run(args, signal) {
        return readTextFile(
          String(args.path ?? ''),
          { head: args.head, tail: args.tail, canSeeImages: deps.image?.available() === true, documents: deps.documents },
          signal
        )
      }
    },
    ...createImageTools(deps.image),
    {
      name: 'search_files',
      source: 'builtin',
      traits: { readOnly: true, destructive: false },
      description: '폴더와 그 하위 폴더 전체에서 이름으로 파일·폴더를 찾는다(내용 검색 아님). 어디 있는지 모르는 파일이나 폴더를 찾을 때 쓴다.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              deps.home && canRead(deps.home)
                ? `찾기 시작할 폴더의 절대 경로. 사용자가 폴더를 말하지 않았으면 홈 폴더 ${deps.home} 를 적는다 (그 아래 전체에서 찾는다)`
                : '찾기 시작할 폴더의 절대 경로'
          },
          pattern: { type: 'string', description: '이름에 들어 있을 낱말. 예: "대학교"(이름 어디에든 그 글자가 든 것), "기사 기출문제"(두 낱말이 모두 든 것), "*.pdf"(확장자가 pdf 인 것)' },
          english: { type: 'string', description: '같은 이름을 영어로 적은 것. 이름이 영어로 저장돼 있어도 찾도록 함께 찾는다. 예: 게임허브 → "gamehub", 자료구조 → "data structure"' }
        },
        required: ['path', 'pattern', 'english']
      },
      run(args) {
        return searchFiles(String(args.path ?? ''), String(args.pattern ?? '*'), {
          canRead,
          readWalk: deps.readWalk,
          now: now(),
          platform: deps.platform,
          home: deps.home,
          also: typeof args.english === 'string' ? args.english : undefined
        })
      }
    },
    ...createKnowledgeTools(deps.knowledge),
    {
      name: 'get_file_info',
      source: 'builtin',
      traits: { readOnly: true, destructive: false },
      description: '파일·폴더의 크기와 만든·수정한 날짜를 본다.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '파일·폴더의 절대 경로' } },
        required: ['path']
      },
      run(args) {
        return fileInfo(String(args.path ?? ''))
      }
    },
    {
      name: 'copy_file',
      source: 'builtin',
      traits: { readOnly: false, destructive: false },
      description:
        '파일 하나를 복사해 온다. source 는 어느 폴더의 파일이든 되고, destination 은 새 파일을 만들 수 있는 폴더 안이어야 한다. 같은 이름이 있으면 덮어쓰지 않는다.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '복사할 파일의 절대 경로' },
          destination: { type: 'string', description: '복사본을 둘 경로(새 이름까지) 또는 폴더' }
        },
        required: ['source', 'destination']
      },
      run(args) {
        return copyFile(String(args.source ?? ''), String(args.destination ?? ''))
      }
    },
    {
      name: 'list_directory',
      source: 'builtin',
      traits: { readOnly: true, destructive: false },
      description:
        '폴더 바로 아래의 파일([FILE])과 폴더([DIR])를 최신순으로 본다. 크기와 받은(바뀐) 날짜가 함께 나온다.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '살펴볼 폴더의 절대 경로' },
          days: {
            type: 'integer',
            description: '사용자가 "오늘"·"어제"·"최근" 처럼 때를 말했을 때만 넣는다. 오늘 것만 = 1, 어제부터 = 2, 최근 일주일 = 7. 때를 말하지 않았으면 넣지 않는다(전체 보기).'
          }
        },
        required: ['path']
      },
      run(args) {
        return listDirectory(String(args.path ?? ''), parseDays(args.days), now())
      }
    },
    {
      name: 'move_file',
      source: 'builtin',
      traits: { readOnly: false, destructive: true },
      description:
        '파일·폴더 하나를 옮기거나 이름을 바꾼다. destination 은 새 이름까지 포함한 전체 경로이고, 그 자리에 이미 있으면 옮기지 않는다. 폴더는 없으면 만든다. 여러 개를 옮길 때는 move_files 를 쓴다. 사용자가 승인해야 실행된다.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '옮길 파일·폴더의 절대 경로' },
          destination: { type: 'string', description: '옮긴 뒤의 절대 경로 (새 이름까지)' }
        },
        required: ['source', 'destination']
      },
      run(args) {
        return moveFile(String(args.source ?? ''), String(args.destination ?? ''))
      }
    },
    {
      name: 'move_files',
      source: 'builtin',
      traits: { readOnly: false, destructive: true },
      description:
        '파일 여러 개를 한 폴더로 한꺼번에 옮긴다. 파일을 둘 이상 옮길 때는 move_file 을 되풀이하지 말고 이것을 한 번만 쓴다. ' +
        '한 폴더 안에서 고를 때는 path 와 pattern 을, 찾은 파일들을 옮길 때는 sources 를 준다. ' +
        '옮길 파일의 목록이 승인 버튼과 함께 사용자에게 보이고, 사용자가 거기서 옮길 것을 고른다.',
      parameters: {
        type: 'object',
        properties: {
          destination: { type: 'string', description: '옮겨 넣을 폴더의 절대 경로. 없으면 만든다.' },
          path: { type: 'string', description: '파일을 고를 폴더의 절대 경로. 이 폴더 바로 아래의 파일 가운데 pattern 에 맞는 것을 옮긴다.' },
          pattern: {
            type: 'string',
            description: 'path 와 함께 쓴다. 옮길 파일의 종류나 이름 패턴. 예: "사진", "동영상", "*.pdf", "보고서*", "jpg, png". 그 폴더의 파일을 전부 옮기려면 "*".'
          },
          sources: { type: 'array', items: { type: 'string' }, description: 'path 대신 쓴다. 옮길 파일들의 절대 경로 (찾기 결과에 나온 경로 그대로).' }
        },
        required: ['destination']
      },
      run(args, signal) {
        // 인자는 가드가 만들고 사용자가 고른 옮기기 계획이다 (guard.ts evaluateMoveFiles · reviseMoves)
        return moveFiles(args as unknown as MovePlan, signal)
      }
    },
    {
      name: 'create_directory',
      source: 'builtin',
      traits: { readOnly: false, destructive: false },
      description: '폴더를 만든다. 상위 폴더도 함께 만들고, 이미 있으면 그대로 성공한다.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '만들 폴더의 절대 경로' } },
        required: ['path']
      },
      run(args) {
        return createDirectory(String(args.path ?? ''))
      }
    },
    {
      name: 'organize_files',
      source: 'builtin',
      traits: { readOnly: false, destructive: true },
      description:
        '폴더 바로 아래의 파일들을 종류별 하위 폴더로 한꺼번에 옮긴다. 폴더를 정리할 때 쓴다. ' +
        'rules 를 생략하면 사진·동영상·음악·문서·압축 파일·설치 파일로 나눈다. ' +
        '폴더는 없으면 만들고, 이름이 겹치는 파일은 덮어쓰지 않고 건너뛴다. 사용자가 승인해야 실행된다.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '정리할 폴더의 절대 경로' },
          rules: {
            type: 'array',
            description: '사용자가 나누는 기준을 따로 말했을 때만 준다. 어떤 파일을 어느 폴더로 옮길지이며, 파일마다 위에서부터 먼저 맞는 규칙 하나만 적용된다.',
            items: {
              type: 'object',
              properties: {
                folder: { type: 'string', description: '옮겨 넣을 하위 폴더 이름. 예: "사진"' },
                pattern: { type: 'string', description: '파일 이름 패턴. 쉼표로 여러 개를 쓴다. 예: "*.jpg, *.png"' }
              },
              required: ['folder', 'pattern']
            }
          }
        },
        required: ['path']
      },
      run(args, signal) {
        // 인자는 가드가 만든 정리 계획이다 (guard.ts evaluateOrganize)
        return organizeFiles(args as unknown as OrganizePlan, signal)
      }
    },
    {
      name: 'delete_file',
      source: 'builtin',
      traits: { readOnly: false, destructive: true },
      description:
        '파일 또는 폴더 하나를 휴지통으로 보낸다. 휴지통에서 복구할 수 있다. 사용자가 승인해야 실행된다.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '휴지통으로 보낼 파일·폴더의 절대 경로' } },
        required: ['path']
      },
      async run(args) {
        const target = String(args.path ?? '')
        if (target === '') return { text: 'path 가 필요합니다.', isError: true }
        if ([...deps.allowedDirectories, ...outputDirectories].some((dir) => isInside(dir, target))) {
          return { text: '허용 폴더 자체(또는 그 상위 폴더)는 휴지통으로 보낼 수 없습니다.', isError: true }
        }
        try {
          await deps.trash(target)
          return { text: `휴지통으로 보냈습니다: ${target}`, isError: false }
        } catch (error) {
          return { text: `휴지통으로 보내지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, isError: true }
        }
      }
    },
    {
      name: 'run_shell',
      source: 'builtin',
      traits: { readOnly: false, destructive: true },
      description:
        `새 파일을 만들 수 있는 폴더 안에서 셸 명령(${shellName} 문법)을 실행하고 출력을 돌려준다. ` +
        '파일을 읽고 쓰고 옮기는 일은 전용 파일 도구를 먼저 쓰고, 그것으로 안 되는 일에만 사용한다. ' +
        '그 폴더 밖의 경로는 쓸 수 없다. 사용자가 승인해야 실행된다.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '실행할 명령' },
          cwd: { type: 'string', description: '작업 폴더의 절대 경로. 생략하면 새 파일을 만들 수 있는 첫 번째 폴더' }
        },
        required: ['command']
      },
      run(args, signal) {
        return runShell(String(args.command ?? ''), String(args.cwd ?? outputDirectories[0]), deps.platform, signal)
      }
    },
    ...createInternetTools(deps.internet ?? {})
  ]
}

export class ToolRegistry implements ToolRuntime {
  private readonly builtins: Map<string, BuiltinTool>

  constructor(
    private readonly guard: Guard,
    private readonly mcp: McpManager,
    builtins: BuiltinTool[],
    private readonly platform: NodeJS.Platform = process.platform
  ) {
    this.builtins = new Map(builtins.map((tool) => [tool.name, tool]))
  }

  ready(): Promise<void> {
    return this.mcp.start()
  }

  /** 내장 도구가 같은 이름의 MCP 도구보다 우선한다. */
  definitions(): ToolDefinition[] {
    const mcpTools = this.mcp
      .listTools()
      .filter((tool) => !this.builtins.has(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: CONCISE_DESCRIPTIONS[tool.name] ?? tool.description,
        parameters: slimSchema(tool.inputSchema) as Record<string, unknown>,
        traits: tool.traits,
        source: tool.server
      }))
    // 지금 쓸 수 없는 내장 도구는 보여 주지 않는다 (그래도 MCP 서버의 같은 이름 도구가 대신 나오지는 않는다)
    const builtins = [...this.builtins.values()]
      .filter((tool) => tool.enabled?.() !== false)
      .map(({ run: _run, enabled: _enabled, ...definition }) => definition)
    return [...mcpTools, ...builtins]
  }

  traitsOf(name: string): ToolTraits | undefined {
    return this.builtins.get(name)?.traits ?? this.mcp.getTool(name)?.traits
  }

  /**
   * 티켓에 담긴 인자 그대로 도구를 실행한다.
   *
   * macOS 에서는 결과 글을 완성형(NFC)으로 바꿔서 돌려준다. macOS 는 한글 파일 이름을 자모로 풀어서(NFD)
   * 저장하는 일이 흔한데, 그대로 주면 모델이 글자를 제대로 읽지 못하고 사용자에게 옮겨 말할 때도 깨진다.
   * macOS 의 파일시스템은 두 표기를 같은 이름으로 보므로 모델이 완성형으로 되돌려 준 경로도 같은 파일을 가리킨다.
   * (Windows · Linux 의 파일시스템은 두 표기를 다른 이름으로 보므로 거기서는 바꾸지 않는다)
   */
  async execute(ticket: GuardTicket, signal: AbortSignal): Promise<ToolResult> {
    if (!this.guard.redeem(ticket)) {
      throw new Error('가드를 통과하지 않은 도구 호출은 실행할 수 없습니다')
    }
    const builtin = this.builtins.get(ticket.tool)
    const result = await (builtin ? builtin.run(ticket.args, signal) : this.mcp.callTool(ticket.tool, { ...ticket.args }, signal))
    return this.platform === 'darwin' ? { ...result, text: result.text.normalize('NFC') } : result
  }
}
