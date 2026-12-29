import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Guard, normalizeAllowedDirectories } from '../src/main/guard'
import type { McpManager } from '../src/main/mcpManager'
import { CONCISE_DESCRIPTIONS, createBuiltinTools, listDirectory, parseDays, runShell, slimSchema, ToolRegistry } from '../src/main/tools'

describe('모델에게 보내는 도구 정의 줄이기', () => {
  const serverSchema = {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'The file to read as text. Absolute, or relative to an allowed directory; it must resolve inside the allowed directories.'
      },
      head: { description: 'If provided, returns only the first N lines of the file', type: 'integer', minimum: 0, maximum: 9007199254740991 },
      excludePatterns: { default: [], type: 'array', items: { type: 'string' } },
      // 이름이 우연히 스키마 키워드와 같은 인자
      default: { type: 'string', description: 'fallback value' }
    },
    required: ['path'],
    additionalProperties: false,
    $schema: 'https://json-schema.org/draft/2020-12/schema'
  }

  it('호출에 필요 없는 키와 반복 문구를 걷어 낸다', () => {
    expect(slimSchema(serverSchema)).toEqual({
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The file to read as text.' },
        head: { description: 'If provided, returns only the first N lines of the file', type: 'integer', minimum: 0 },
        excludePatterns: { type: 'array', items: { type: 'string' } },
        default: { type: 'string', description: 'fallback value' }
      },
      required: ['path']
    })
  })

  it('원본 스키마는 건드리지 않는다', () => {
    slimSchema(serverSchema)
    expect(serverSchema.$schema).toBeDefined()
    expect(serverSchema.properties.head.maximum).toBe(9007199254740991)
  })

  it('자주 쓰는 파일 도구에는 짧은 설명이 있다', () => {
    for (const name of ['list_directory', 'read_text_file', 'write_file', 'create_directory', 'move_file', 'search_files']) {
      expect(CONCISE_DESCRIPTIONS[name].length).toBeGreaterThan(10)
      expect(CONCISE_DESCRIPTIONS[name].length).toBeLessThan(120)
    }
  })
})

describe('폴더 살펴보기 (내장 list_directory)', () => {
  let dir: string
  // 파일의 "생긴 시각"은 바꿀 수 없으므로, 시계를 사흘 뒤 정오로 돌려 지금 만든 파일을 "사흘 전 파일"로 만든다.
  const real = new Date()
  const now = new Date(real.getFullYear(), real.getMonth(), real.getDate() + 3, 12, 0, 0)
  const at = (daysAgo: number, hour: number): Date => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, 30, 0)
  const touch = (name: string, when: Date | null, content = 'x'): void => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, content)
    if (when) fs.utimesSync(file, when, when)
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-list-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('오늘 받거나 바뀐 것만 골라 준다', async () => {
    touch('old-report.pdf', null)
    touch('old-photo.jpg', null)
    touch('yesterday.zip', at(1, 9))
    touch('today-setup.exe', at(0, 10), 'x'.repeat(2048))
    touch('today-memo.txt', at(0, 11))
    fs.mkdirSync(path.join(dir, '사진'))

    const result = await listDirectory(dir, 1, now)
    expect(result.isError).toBe(false)
    expect(result.text).toContain('전체: 파일 5개, 폴더 1개')
    expect(result.text).toContain('받거나 바뀐 항목: 2개')
    expect(result.text).toContain('[FILE] today-memo.txt  (1B, 오늘 11:30)')
    expect(result.text).toContain('[FILE] today-setup.exe  (2.0KB, 오늘 10:30)')
    expect(result.text).not.toContain('[FILE] old-report.pdf')
    expect(result.text).not.toContain('[FILE] yesterday.zip')
    // 최신순
    expect(result.text.indexOf('today-memo.txt')).toBeLessThan(result.text.indexOf('today-setup.exe'))
  })

  it('days 를 늘리면 그만큼 더 본다', async () => {
    touch('old.pdf', null)
    touch('yesterday.zip', at(1, 9))
    touch('today.txt', at(0, 11))

    const two = await listDirectory(dir, 2, now)
    expect(two.text).toContain('[FILE] yesterday.zip  (1B, 어제 09:30)')
    expect(two.text).not.toContain('[FILE] old.pdf')
    const week = await listDirectory(dir, 7, now)
    expect(week.text).toContain('받거나 바뀐 항목: 3개')
  })

  it('해당하는 것이 없으면 없다고 알려 준다', async () => {
    touch('old.pdf', null)
    const result = await listDirectory(dir, 1, now)
    expect(result.text).toContain('받거나 바뀐 항목이 없습니다')
    expect(result.text).not.toContain('[FILE]')
  })

  it('파일이 많아도 정해진 개수만 보여 주고, 종류별 개수를 요약한다', async () => {
    for (let i = 0; i < 170; i++) touch(`doc-${String(i).padStart(3, '0')}.pdf`, null)
    for (let i = 0; i < 5; i++) touch(`pic-${i}.JPG`, null)
    touch('desktop.ini', null)
    touch('.DS_Store', null)
    touch('.localized', null, '')

    const result = await listDirectory(dir, null, now)
    expect(result.text).toContain('전체: 파일 175개, 폴더 0개')
    expect(result.text).toContain('파일 종류: .pdf 170개, .jpg 5개')
    expect(result.text.match(/\[FILE\]/g)).toHaveLength(100)
    expect(result.text).toContain('더 오래된 75개는 생략했습니다')
    expect(result.text).not.toContain('desktop.ini')
    expect(result.text).not.toContain('.DS_Store')
    expect(result.text).not.toContain('.localized')
  })

  it('없는 폴더는 오류로 돌려준다', async () => {
    const result = await listDirectory(path.join(dir, 'nope'), null, now)
    expect(result.isError).toBe(true)
  })

  it('모델이 준 days 값을 다듬는다', () => {
    expect(parseDays(1)).toBe(1)
    expect(parseDays('7')).toBe(7)
    expect(parseDays(2.9)).toBe(2)
    expect(parseDays(0)).toBeNull()
    expect(parseDays(-3)).toBeNull()
    expect(parseDays(undefined)).toBeNull()
    expect(parseDays('오늘')).toBeNull()
  })
})

describe.runIf(process.platform !== 'win32')('셸 명령 실행 (run_shell, sh)', () => {
  let dir: string
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 400 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(condition()).toBe(true)
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-shell-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('작업 폴더에서 실행하고 출력과 종료 코드를 돌려준다', async () => {
    fs.writeFileSync(path.join(dir, '메모.txt'), 'x')
    const ok = await runShell('ls', dir, process.platform, new AbortController().signal)
    expect(ok.isError).toBe(false)
    expect(ok.text.normalize('NFC')).toContain('메모.txt')
    const failed = await runShell('ls no-such-file', dir, process.platform, new AbortController().signal)
    expect(failed.isError).toBe(true)
    expect(failed.text).toContain('종료 코드: ')
  })

  it('중단하면 셸이 띄운 자식 프로세스까지 함께 끝낸다', async () => {
    const pidFile = path.join(dir, 'child.pid')
    const controller = new AbortController()
    const running = runShell('sleep 30 & echo $! > child.pid; wait', dir, process.platform, controller.signal)
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '')
    const child = Number(fs.readFileSync(pidFile, 'utf8'))
    expect(alive(child)).toBe(true)
    controller.abort()
    expect((await running).text).toContain('중단')
    await until(() => !alive(child))
  })
})

describe('도구 결과의 한글 표기', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-nfc-')))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('macOS 에서는 자모로 풀린 파일 이름을 완성형으로 바꿔서 돌려주고, 다른 운영체제에서는 디스크에 적힌 그대로 준다', async () => {
    const decomposed = '회의메모.txt'.normalize('NFD')
    const composed = '회의메모.txt'.normalize('NFC')
    fs.writeFileSync(path.join(dir, decomposed), 'x')
    // 이 테스트는 디스크가 이름을 적어 준 그대로 돌려줄 때만 뜻이 있다
    if (!fs.readdirSync(dir).includes(decomposed)) return

    const guard = new Guard({ allowedDirectories: normalizeAllowedDirectories([dir], dir), requireApprovalFor: [], blockedCommands: [] }, dir)
    const mcp = { start: async () => undefined, listTools: () => [], getTool: () => undefined } as unknown as McpManager
    const builtins = createBuiltinTools({ platform: process.platform, allowedDirectories: [dir], trash: async () => undefined })
    const list = async (platform: NodeJS.Platform): Promise<string> => {
      const authorization = await guard.authorize({ name: 'list_directory', args: { path: dir } }, { readOnly: true, destructive: false }, { onApprovalNeeded: () => undefined })
      if (authorization.status !== 'allowed') throw new Error('가드를 통과하지 못했습니다')
      return (await new ToolRegistry(guard, mcp, builtins, platform).execute(authorization.ticket, new AbortController().signal)).text
    }

    const onMac = await list('darwin')
    expect(onMac).toContain(`[FILE] ${composed}`)
    expect(onMac).not.toContain(decomposed)
    expect(await list('win32')).toContain(`[FILE] ${decomposed}`)
  })
})
