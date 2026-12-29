/**
 * config.yaml 로더. Zod 로 검증하고, 경로를 절대 경로로 풀어 준다.
 * Electron 에 의존하지 않는다 (테스트 가능).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { load } from 'js-yaml'
import { z } from 'zod'
import { POTATO_SCALE_DEFAULT, POTATO_SCALE_MAX, POTATO_SCALE_MIN } from '@shared/layout'
import { isEmailAddress } from '@shared/mail'
import type { SeasonOverride } from '@shared/types'
import { sanitizeUserName } from '@shared/userName'
import { appName, DEFAULT_PERCH_APPS } from './ground'
import { DEFAULT_READ_BLOCKED, isPathAllowed, normalizeAllowedDirectories, normalizeReadBlocked } from './guard'
import { SEARCH_RESULTS_DEFAULT, SEARCH_RESULTS_MAX } from './webSearch'

export const DEFAULT_REQUIRE_APPROVAL = ['write_file', 'edit_file', 'append_file', 'copy_file', 'move_file', 'delete_file', 'run_shell']

export const DEFAULT_BLOCKED_COMMANDS = [
  'rm -rf',
  'sudo',
  'mkfs',
  'dd',
  'Remove-Item -Recurse',
  'rd /s',
  'rmdir /s',
  'del /s',
  'format',
  'Format-Volume',
  'Clear-Disk',
  'diskpart',
  'reg delete',
  'shutdown',
  'Stop-Computer',
  'Restart-Computer',
  // macOS: 디스크 지우기·포맷, 끄기·재시동, 설정 지우기
  'diskutil',
  'newfs_apfs',
  'newfs_hfs',
  'newfs_exfat',
  'newfs_msdos',
  'reboot',
  'halt',
  'defaults delete',
  // AppleScript 는 Finder·시스템을 조종해 허용 폴더 밖의 파일도 건드릴 수 있다
  'osascript'
]

/** `${allowedDirectories}` — MCP 서버 인자에서 허용 폴더 목록으로 치환되는 자리표시자 */
export const ALLOWED_DIRECTORIES_TOKEN = '${allowedDirectories}'

const DEFAULT_MCP_SERVERS = {
  filesystem: {
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', ALLOWED_DIRECTORIES_TOKEN],
    disabledTools: [
      'read_file',
      'read_media_file',
      'read_multiple_files',
      'directory_tree',
      'list_directory_with_sizes',
      'list_allowed_directories',
      'edit_file',
      'delete_file',
      'delete_directory'
    ]
  }
}

/** 로컬 전용 원칙: LLM 서버는 이 PC(루프백)여야 한다. */
function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname)
  } catch {
    return false
  }
}

const McpServerSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  disabledTools: z.array(z.string()).default([])
})

export const ConfigSchema = z.object({
  ui: z
    .object({
      seasonOverride: z.enum(['auto', 'spring', 'summer', 'autumn', 'winter']).default('auto'),
      /** 감자 크기 배율 (1 = 폭 140px) */
      potatoScale: z.number().min(POTATO_SCALE_MIN).max(POTATO_SCALE_MAX).default(POTATO_SCALE_DEFAULT),
      /** 감자가 박힌 자리의 화면 좌표 [x, y]. "auto" 면 화면 오른쪽 아래 */
      potatoPosition: z.union([z.literal('auto'), z.tuple([z.number(), z.number()])]).default('auto'),
      /** 감자가 올라앉을 수 있는 창의 프로그램 이름(실행 파일 이름). 비우면 감자는 바닥에만 선다 */
      perchApps: z
        .array(z.string().trim().min(1).max(64))
        .max(32)
        .default(DEFAULT_PERCH_APPS)
        .transform((names) => [...new Set(names.map(appName))]),
      /** 감자가 사용자를 부르는 이름. 비어 있으면 채팅을 처음 열 때 감자가 물어본다 */
      userName: z.string().default('')
    })
    .prefault({}),
  llm: z
    .object({
      baseUrl: z
        .string()
        .default('http://localhost:11434')
        .refine(isLoopbackUrl, { message: '로컬 전용 원칙에 따라 localhost(127.0.0.1) 주소만 사용할 수 있습니다' }),
      model: z.string().min(1).default('qwen2.5:14b'),
      temperature: z.number().min(0).max(2).default(0.2),
      maxToolIterations: z.number().int().min(1).max(50).default(10),
      numCtx: z.number().int().min(2048).max(262144).default(12288),
      maxResponseTokens: z.number().int().min(128).max(32768).default(2048),
      /** 생각(thinking) 기능을 켤지. 적지 않으면 모델의 기본값대로 (생각 기능이 없는 모델에는 적지 않는다) */
      think: z.boolean().optional(),
      /** 채팅을 열거나 글을 쓰기 시작하면 모델을 미리 메모리에 올려 둘지. 끄면 첫 답이 모델을 올리는 시간만큼 늦다 */
      warmUp: z.boolean().default(true),
      /**
       * 마지막으로 쓴 뒤 모델을 메모리에 얼마나 남겨 둘지 ("30m" · "2h" · "90s", "-1" 은 끌 때까지).
       * 적지 않으면 Ollama 의 기본값(5분)대로다. 길게 잡으면 쉬었다 하는 첫 답이 빨라지고, 그동안 모델이 메모리를 차지한다.
       */
      keepAlive: z
        .string()
        .regex(/^(-1|\d{1,5}[smh])$/, { message: '"30m" · "2h" · "90s" 처럼 적거나, 끌 때까지 남겨 두려면 "-1" 을 적으세요' })
        .optional(),
      /** 이미지를 볼 수 있는 모델인지. 적지 않으면 Ollama 에 물어본다 (볼 수 없는 모델에서는 이미지 설명 도구를 내놓지 않는다) */
      vision: z.boolean().optional()
    })
    .prefault({}),
  security: z
    .object({
      /** 읽기 범위. everywhere = 이 PC 의 디스크 전체, allowed = allowedDirectories 안에서만 */
      readAccess: z.enum(['allowed', 'everywhere']).default('allowed'),
      /**
       * 옮기기 범위. everywhere = 읽을 수 있는 곳 어디서든 파일을 옮기고 폴더를 만들 수 있다 (운영체제 · 프로그램 · 앱 데이터 폴더와
       * 읽기 차단 경로는 빼고, 옮길 때마다 승인을 받는다). allowed = allowedDirectories 안에서만.
       */
      moveAccess: z.enum(['allowed', 'everywhere']).default('allowed'),
      /** readAccess 가 everywhere 여도 읽지 않는 곳 (비밀번호·인증 키 보관소) */
      readBlockedPaths: z.array(z.string()).default([...DEFAULT_READ_BLOCKED]),
      /** 파일을 옮기고 지울 수 있는 폴더 (정리) */
      allowedDirectories: z.array(z.string().min(1)).min(1).default(['~/Downloads', '~/Desktop/AI_Workspace']),
      /** 새 파일을 만들 수 있는 폴더. 생략하면 allowedDirectories 와 같다. allowedDirectories 안이어야 한다 */
      outputDirectories: z.array(z.string().min(1)).min(1).optional(),
      requireApprovalFor: z.array(z.string()).default(DEFAULT_REQUIRE_APPROVAL),
      blockedCommands: z.array(z.string()).default(DEFAULT_BLOCKED_COMMANDS)
    })
    .prefault({}),
  /**
   * 인터넷을 쓰는 도구. 모델과 파일 도구는 이 PC 안에서만 돌고, 밖으로 나가는 것은 이 셋뿐이다.
   * 기본값은 모두 꺼짐이다: 설정 파일에 켠다고 적어야만 밖으로 나가는 요청이 생긴다.
   * 메일 계정(주소·비밀번호)은 여기에 적지 않는다 — 감자 메뉴의 "메일 계정 연결"로 넣고, 사용자 데이터 폴더에 암호화해 둔다.
   */
  internet: z
    .object({
      weather: z
        .object({
          enabled: z.boolean().default(false),
          /** 지역을 말하지 않고 날씨를 물었을 때 쓰는 곳. 비워 두면 감자가 되묻는다 */
          defaultPlace: z.string().max(60).default('')
        })
        .prefault({}),
      search: z
        .object({
          enabled: z.boolean().default(false),
          provider: z.enum(['duckduckgo']).default('duckduckgo'),
          maxResults: z.number().int().min(1).max(SEARCH_RESULTS_MAX).default(SEARCH_RESULTS_DEFAULT),
          /** 검색 지역·언어 (DuckDuckGo 의 kl 값). 예: kr-kr, us-en */
          region: z.string().regex(/^[a-z]{2}-[a-z]{2}$/).default('kr-kr')
        })
        .prefault({}),
      email: z
        .object({
          enabled: z.boolean().default(false),
          /** 비어 있지 않으면 여기 적힌 주소·도메인("@example.com")에게만 보낼 수 있다 */
          allowedRecipients: z.array(z.string()).default([])
        })
        .prefault({})
    })
    .prefault({}),
  /**
   * 문서 색인 — 문서를 미리 읽어 조각내고 임베딩해 두었다가 내용으로 찾는다 (search_documents).
   * 임베딩은 이 PC 의 Ollama 로만 하고, 색인은 사용자 데이터 폴더에 둔다.
   * 기본값은 꺼짐이다: 켜면 읽을 수 있는 문서의 글이 색인 파일에 사본으로 저장된다. 끄면 그 색인을 지운다.
   */
  knowledge: z
    .object({
      enabled: z.boolean().default(false),
      /** 임베딩 모델 (ollama pull 로 받아 둔 것). 바꾸면 색인을 처음부터 다시 만든다 */
      embeddingModel: z.string().trim().min(1).max(100).default('embeddinggemma'),
      /** 미리 읽어 둘 폴더. 비워 두면 읽을 수 있는 범위 전체 (readAccess 가 everywhere 면 홈 폴더, 아니면 allowedDirectories) */
      directories: z.array(z.string().min(1)).max(32).default([]),
      /** 새 파일 · 바뀐 파일을 찾으러 폴더를 다시 훑는 간격(분) */
      rescanMinutes: z.number().int().min(1).max(1440).default(10)
    })
    .prefault({}),
  mcpServers: z.record(z.string(), McpServerSchema).default(DEFAULT_MCP_SERVERS)
})

export type AppConfig = z.infer<typeof ConfigSchema>
export type McpServerConfig = z.infer<typeof McpServerSchema>

export interface LoadedConfig {
  /** security.allowedDirectories 는 정규화된 절대 경로 */
  config: AppConfig
  path: string | null
  /** 함께 읽은 config.local.yaml (있을 때만) */
  localPath?: string
  /** 파일을 읽거나 검증하지 못했을 때의 설명. 이 경우 config 는 기본값이며 에이전트는 실행을 거부한다. */
  error?: string
}

function describeError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('\n')
  }
  return error instanceof Error ? error.message : String(error)
}

export function parseConfig(raw: unknown, home: string = os.homedir()): AppConfig {
  const config = ConfigSchema.parse(raw ?? {})
  config.ui.userName = sanitizeUserName(config.ui.userName)
  const { security } = config
  security.allowedDirectories = normalizeAllowedDirectories(security.allowedDirectories, home)
  security.readBlockedPaths = normalizeReadBlocked(security.readBlockedPaths, home)
  if (security.outputDirectories) {
    security.outputDirectories = normalizeAllowedDirectories(security.outputDirectories, home)
    const stray = security.outputDirectories.find((dir) => !isPathAllowed(dir, security.allowedDirectories))
    if (stray) throw new Error(`security.outputDirectories: ${stray} 은(는) allowedDirectories 안에 있어야 합니다`)
  }
  const { email } = config.internet
  email.allowedRecipients = email.allowedRecipients.map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== '')
  const odd = email.allowedRecipients.find((entry) => !isEmailAddress(entry.startsWith('@') ? `a${entry}` : entry))
  if (odd !== undefined) throw new Error(`internet.email.allowedRecipients: "${odd}" 은(는) 메일 주소나 "@도메인" 꼴이 아닙니다`)
  config.internet.weather.defaultPlace = config.internet.weather.defaultPlace.replace(/\s+/g, ' ').trim()
  return config
}

/** config.yaml 옆에 두는, 이 컴퓨터만의 설정 파일 */
export const LOCAL_CONFIG_NAME = 'config.local.yaml'

const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 설정 두 벌을 합친다: 같은 키는 over 가 이긴다. 묶음(객체)은 안쪽까지 합치고, 목록과 값은 통째로 바꾼다 */
export function mergeConfig(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(over)) merged[key] = mergeConfig(base[key], value)
  return merged
}

/**
 * 설정을 읽는다. config.yaml 옆에 config.local.yaml 이 있으면 그 위에 덮어쓴다.
 *
 * config.yaml 은 저장소에 올라가 여러 컴퓨터가 함께 쓰므로, 컴퓨터마다 달라야 하는 값(예: 그래픽 메모리에 맞는 모델)은
 * 저장소에 올리지 않는 config.local.yaml 에 적는다. 감자가 직접 고쳐 쓰는 ui 값(자리 · 크기 · 이름)은 지금도
 * config.yaml 에 쓰이므로, config.local.yaml 에는 ui 를 적지 않는다 (적으면 메뉴에서 바꾼 값이 다음 실행에 가려진다).
 */
export function loadConfig(filePath: string | null, home: string = os.homedir()): LoadedConfig {
  if (filePath === null || !fs.existsSync(filePath)) {
    return { config: parseConfig({}, home), path: null }
  }
  const localPath = path.join(path.dirname(filePath), LOCAL_CONFIG_NAME)
  const hasLocal = fs.existsSync(localPath)
  try {
    let raw = load(fs.readFileSync(filePath, 'utf8'))
    if (hasLocal) {
      let local: unknown
      try {
        const text = fs.readFileSync(localPath, 'utf8')
        // 주석만 있는 파일은 비어 있는 것으로 본다 (js-yaml 은 빈 문서를 오류로 본다)
        local = text.replace(/^\s*(#.*)?$/gm, '').trim() === '' ? undefined : load(text)
      } catch (error) {
        throw new Error(`${LOCAL_CONFIG_NAME}: ${describeError(error)}`)
      }
      if (local !== undefined && local !== null && !isPlainObject(local)) throw new Error(`${LOCAL_CONFIG_NAME}: 설정은 "항목: 값" 꼴이어야 합니다`)
      raw = mergeConfig(raw ?? {}, local ?? {})
    }
    return { config: parseConfig(raw, home), path: filePath, localPath: hasLocal ? localPath : undefined }
  } catch (error) {
    return { config: parseConfig({}, home), path: filePath, localPath: hasLocal ? localPath : undefined, error: describeError(error) }
  }
}

/**
 * config.yaml 의 ui 설정 한 줄을 바꾼다. 주석과 나머지 내용은 건드리지 않는다.
 * 그 키가 아직 없으면 `ui:` 바로 아래에 새 줄을 넣는다. 쓰지 못하면 false (이번 실행 동안만 메모리에 유지).
 *
 * yamlValue 는 한 줄짜리 YAML 값이어야 한다. 예: `"summer"`, `0.8`, `[1200, 980]`
 */
export function writeUiSetting(
  filePath: string,
  key: 'seasonOverride' | 'potatoScale' | 'potatoPosition' | 'userName',
  yamlValue: string
): boolean {
  try {
    const text = fs.readFileSync(filePath, 'utf8')
    // 값: 따옴표 문자열 · [ ... ] · 공백 없는 낱말 중 하나. 뒤따르는 주석은 그대로 둔다.
    const line = new RegExp(`^([ \\t]+${key}[ \\t]*:[ \\t]*)("[^"\\n]*"|'[^'\\n]*'|\\[[^\\]\\n]*\\]|[^\\s#]+)`, 'm')
    let next: string
    if (line.test(text)) {
      next = text.replace(line, (_match, prefix: string) => prefix + yamlValue)
    } else {
      const section = /^ui[ \t]*:[ \t]*(#.*)?\r?\n/m
      const found = section.exec(text)
      if (!found) return false
      const indent = /^([ \t]+)\S/m.exec(text.slice(found.index + found[0].length))?.[1] ?? '  '
      const at = found.index + found[0].length
      next = `${text.slice(0, at)}${indent}${key}: ${yamlValue}\n${text.slice(at)}`
    }
    fs.writeFileSync(filePath, next, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 사용자를 부르는 이름을 config.yaml 에 반영한다. (따옴표·역슬래시가 없는 한 줄로 다듬어서 넣는다) */
export function writeUserName(filePath: string, name: string): boolean {
  return writeUiSetting(filePath, 'userName', `"${sanitizeUserName(name)}"`)
}

/** 계절 수동 고정값을 config.yaml 에 반영한다. */
export function writeSeasonOverride(filePath: string, value: SeasonOverride): boolean {
  return writeUiSetting(filePath, 'seasonOverride', `"${value}"`)
}
