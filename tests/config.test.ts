import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, mergeConfig, parseConfig, writeSeasonOverride, writeUiSetting, writeUserName } from '../src/main/config'
import { resolveSeason, seasonForMonth } from '../src/shared/season'

let dir: string

beforeAll(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-config-')))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('config.yaml', () => {
  it('빈 설정은 SPEC 의 기본값으로 채워진다', () => {
    const config = parseConfig({}, dir)
    expect(config.ui.seasonOverride).toBe('auto')
    expect(config.llm).toMatchObject({ baseUrl: 'http://localhost:11434', model: 'qwen2.5:14b', temperature: 0.2, maxToolIterations: 10 })
    expect(config.security.allowedDirectories).toEqual([path.join(dir, 'Downloads'), path.join(dir, 'Desktop', 'AI_Workspace')])
    expect(config.security.requireApprovalFor).toEqual(expect.arrayContaining(['write_file', 'move_file', 'delete_file', 'run_shell']))
    expect(config.security.blockedCommands).toEqual(expect.arrayContaining(['rm -rf', 'sudo', 'mkfs', 'dd']))
    expect(config.mcpServers.filesystem.command).toBe('npx')
  })

  it('모델 미리 올리기는 기본으로 켜져 있고, 이미지를 볼 수 있는지는 적지 않으면 모델에게 물어본다', () => {
    const config = parseConfig({}, dir)
    expect(config.llm.warmUp).toBe(true)
    expect(config.llm.vision).toBeUndefined()
    expect(parseConfig({ llm: { warmUp: false, vision: false } }, dir).llm).toMatchObject({ warmUp: false, vision: false })
    expect(() => parseConfig({ llm: { vision: 'auto' } }, dir)).toThrow()
    // 모델을 메모리에 남겨 두는 시간: 적지 않으면 Ollama 의 기본값대로
    expect(config.llm.keepAlive).toBeUndefined()
    for (const value of ['30m', '2h', '90s', '-1']) expect(parseConfig({ llm: { keepAlive: value } }, dir).llm.keepAlive).toBe(value)
    for (const value of ['forever', '30', '5 minutes', '-2', '']) expect(() => parseConfig({ llm: { keepAlive: value } }, dir), value).toThrow()
  })

  it('로컬 전용: localhost 가 아닌 LLM 주소는 거부한다', () => {
    expect(() => parseConfig({ llm: { baseUrl: 'https://api.example.com' } }, dir)).toThrow()
    expect(() => parseConfig({ llm: { baseUrl: 'http://192.168.0.10:11434' } }, dir)).toThrow()
    expect(parseConfig({ llm: { baseUrl: 'http://127.0.0.1:11434' } }, dir).llm.baseUrl).toBe('http://127.0.0.1:11434')
  })

  it('파일이 잘못되면 기본값으로 뜨되 오류를 알려 준다', () => {
    const file = path.join(dir, 'broken.yaml')
    fs.writeFileSync(file, 'ui:\n  seasonOverride: "monsoon"\n')
    const loaded = loadConfig(file, dir)
    expect(loaded.error).toContain('ui.seasonOverride')
    expect(loaded.config.ui.seasonOverride).toBe('auto')
  })

  it('파일이 없으면 기본값으로 뜬다', () => {
    const loaded = loadConfig(path.join(dir, 'missing.yaml'), dir)
    expect(loaded.path).toBeNull()
    expect(loaded.error).toBeUndefined()
  })

  it('계절 고정값을 주석을 보존한 채 파일에 반영한다', () => {
    const file = path.join(dir, 'config.yaml')
    fs.writeFileSync(file, '# 주석\nui:\n  seasonOverride: "auto" # 설명\nllm:\n  model: "qwen3"\n')
    expect(writeSeasonOverride(file, 'summer')).toBe(true)
    const text = fs.readFileSync(file, 'utf8')
    expect(text).toContain('seasonOverride: "summer" # 설명')
    expect(text).toContain('# 주석')
    expect(loadConfig(file, dir).config.ui.seasonOverride).toBe('summer')
  })
})

describe('이 컴퓨터만의 설정 (config.local.yaml)', () => {
  const write = (folder: string, name: string, text: string): string => {
    fs.mkdirSync(path.join(dir, folder), { recursive: true })
    const file = path.join(dir, folder, name)
    fs.writeFileSync(file, text)
    return file
  }

  it('같은 키는 덮어쓰고, 적지 않은 키는 config.yaml 의 값을 그대로 쓴다', () => {
    const file = write('local-a', 'config.yaml', 'llm:\n  model: "qwen2.5:7b"\n  temperature: 0.2\ninternet:\n  weather:\n    enabled: true\n')
    write('local-a', 'config.local.yaml', '# 이 PC 만\nllm:\n  model: "gemma4:e4b-it-qat"\n  think: false\n')
    const loaded = loadConfig(file, dir)
    expect(loaded.error).toBeUndefined()
    expect(loaded.localPath).toBe(path.join(dir, 'local-a', 'config.local.yaml'))
    expect(loaded.config.llm).toMatchObject({ model: 'gemma4:e4b-it-qat', think: false, temperature: 0.2 })
    expect(loaded.config.internet.weather.enabled).toBe(true)
  })

  it('없으면 config.yaml 만 읽고, 생각 설정은 보내지 않는다', () => {
    const file = write('local-b', 'config.yaml', 'llm:\n  model: "qwen2.5:7b"\n')
    const loaded = loadConfig(file, dir)
    expect(loaded.localPath).toBeUndefined()
    expect(loaded.config.llm.model).toBe('qwen2.5:7b')
    expect(loaded.config.llm.think).toBeUndefined()
  })

  it('비어 있는 파일은 없는 것과 같고, 잘못된 파일은 어느 파일인지 알려 준다', () => {
    const empty = write('local-c', 'config.yaml', 'llm:\n  model: "qwen2.5:7b"\n')
    write('local-c', 'config.local.yaml', '# 아직 아무것도 없음\n')
    const loaded = loadConfig(empty, dir)
    expect(loaded.error).toBeUndefined()
    expect(loaded.config.llm.model).toBe('qwen2.5:7b')

    const broken = write('local-d', 'config.yaml', 'llm:\n  model: "qwen2.5:7b"\n')
    write('local-d', 'config.local.yaml', 'llm: [oops\n')
    expect(loadConfig(broken, dir).error).toContain('config.local.yaml')

    const list = write('local-e', 'config.yaml', 'llm:\n  model: "qwen2.5:7b"\n')
    write('local-e', 'config.local.yaml', '- "gemma"\n')
    expect(loadConfig(list, dir).error).toContain('config.local.yaml')

    // 덮어쓴 값도 같은 검증을 거친다 (로컬 전용: LLM 주소)
    const remote = write('local-f', 'config.yaml', 'llm:\n  model: "qwen2.5:7b"\n')
    write('local-f', 'config.local.yaml', 'llm:\n  baseUrl: "https://api.example.com"\n')
    expect(loadConfig(remote, dir).error).toContain('llm.baseUrl')
  })

  it('묶음은 안쪽까지 합치고 목록은 통째로 바꾼다', () => {
    expect(mergeConfig({ a: { b: 1, c: 2 }, list: [1, 2], keep: 'x' }, { a: { c: 3 }, list: [9] })).toEqual({ a: { b: 1, c: 3 }, list: [9], keep: 'x' })
    expect(mergeConfig({ a: 1 }, {})).toEqual({ a: 1 })
    expect(mergeConfig({ a: { b: 1 } }, { a: null })).toEqual({ a: null })
  })
})

describe('인터넷 도구 설정', () => {
  it('기본값은 좁다: 적지 않으면 날씨 · 검색 · 메일 모두 꺼져 있다', () => {
    const { internet } = parseConfig({}, dir)
    expect(internet.weather).toEqual({ enabled: false, defaultPlace: '' })
    expect(internet.search).toEqual({ enabled: false, provider: 'duckduckgo', maxResults: 5, region: 'kr-kr' })
    expect(internet.email).toEqual({ enabled: false, allowedRecipients: [] })
  })

  it('켠 것만 켜지고, 값은 다듬어진다', () => {
    const { internet } = parseConfig(
      { internet: { weather: { enabled: true, defaultPlace: '  서울   강남구 ' }, email: { enabled: true, allowedRecipients: [' Me@Example.com ', '@Team.example.com', ''] } } },
      dir
    )
    expect(internet.weather).toEqual({ enabled: true, defaultPlace: '서울 강남구' })
    expect(internet.search.enabled).toBe(false)
    expect(internet.email).toEqual({ enabled: true, allowedRecipients: ['me@example.com', '@team.example.com'] })
  })

  it('이상한 값은 거부한다', () => {
    expect(() => parseConfig({ internet: { search: { provider: 'somewhere-else' } } }, dir)).toThrow()
    expect(() => parseConfig({ internet: { search: { maxResults: 100 } } }, dir)).toThrow()
    expect(() => parseConfig({ internet: { search: { region: 'https://evil.example' } } }, dir)).toThrow()
    expect(() => parseConfig({ internet: { weather: { defaultPlace: '가'.repeat(61) } } }, dir)).toThrow()
    expect(() => parseConfig({ internet: { email: { allowedRecipients: ['누구나'] } } }, dir)).toThrow(/allowedRecipients/)
    expect(() => parseConfig({ internet: { email: { allowedRecipients: ['@'] } } }, dir)).toThrow(/allowedRecipients/)
  })

  it('이 저장소의 config.yaml 은 올바르고, 메일 계정을 담고 있지 않다', () => {
    const file = path.resolve(__dirname, '..', 'config.yaml')
    const loaded = loadConfig(file, dir)
    expect(loaded.error).toBeUndefined()
    expect(loaded.config.internet).toMatchObject({ weather: { enabled: true }, search: { enabled: true, provider: 'duckduckgo' }, email: { enabled: true } })
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/password|비밀번호\s*:/i)
  })
})

describe('읽기 · 새 파일 범위 설정', () => {
  it('기본값은 좁다: 읽기도 허용 폴더 안에서만, 새 파일도 허용 폴더 어디든', () => {
    const { security } = parseConfig({}, dir)
    expect(security.readAccess).toBe('allowed')
    expect(security.outputDirectories).toBeUndefined()
    expect(security.readBlockedPaths).toContain(path.join(dir, '.ssh'))
    expect(security.requireApprovalFor).toContain('copy_file')
  })

  it('새 파일 폴더는 절대 경로로 풀리고, 허용 폴더 안이어야 한다', () => {
    const { security } = parseConfig({ security: { readAccess: 'everywhere', outputDirectories: ['~/Desktop/AI_Workspace'] } }, dir)
    expect(security.readAccess).toBe('everywhere')
    expect(security.outputDirectories).toEqual([path.join(dir, 'Desktop', 'AI_Workspace')])
    expect(() => parseConfig({ security: { outputDirectories: ['~/Documents'] } }, dir)).toThrow(/allowedDirectories 안/)
    expect(() => parseConfig({ security: { readAccess: 'all' } }, dir)).toThrow()
  })

  it('읽기 차단 목록은 비울 수 있다', () => {
    expect(parseConfig({ security: { readBlockedPaths: [] } }, dir).security.readBlockedPaths).toEqual([])
  })
})

describe('감자 크기·자리 설정', () => {
  it('기본값은 조금 작은 감자, 오른쪽 아래 자리다', () => {
    const config = parseConfig({}, dir)
    expect(config.ui.potatoScale).toBe(0.75)
    expect(config.ui.potatoPosition).toBe('auto')
  })

  it('저장된 자리는 [x, y] 로 읽고, 범위를 벗어난 배율은 거부한다', () => {
    expect(parseConfig({ ui: { potatoScale: 1.2, potatoPosition: [-300, 950] } }, dir).ui).toMatchObject({ potatoScale: 1.2, potatoPosition: [-300, 950] })
    expect(() => parseConfig({ ui: { potatoScale: 5 } }, dir)).toThrow()
    expect(() => parseConfig({ ui: { potatoPosition: 'left' } }, dir)).toThrow()
  })

  it('감자가 올라앉을 수 있는 창은 기본이 웹 브라우저들이고, 프로그램 이름은 실행 파일 이름으로 다듬는다', () => {
    expect(parseConfig({}, dir).ui.perchApps).toEqual(expect.arrayContaining(['chrome', 'msedge', 'whale', 'firefox']))
    expect(parseConfig({ ui: { perchApps: ['Chrome.EXE', ' msedge ', 'chrome', 'C:\\Apps\\Code.exe'] } }, dir).ui.perchApps).toEqual(['chrome', 'msedge', 'code'])
    // Mac 의 앱 이름으로 적어도 같은 이름이 된다 (config.yaml 은 여러 컴퓨터가 함께 쓴다)
    expect(parseConfig({ ui: { perchApps: ['Google Chrome', 'Safari', 'chrome', 'Visual Studio Code.app'] } }, dir).ui.perchApps).toEqual(['chrome', 'safari', 'visual studio code'])
    // 비우면 감자는 바닥에만 선다
    expect(parseConfig({ ui: { perchApps: [] } }, dir).ui.perchApps).toEqual([])
    expect(() => parseConfig({ ui: { perchApps: 'chrome' } }, dir)).toThrow()
  })

  it('있는 줄은 값만 바꾸고 주석은 그대로 둔다', () => {
    const file = path.join(dir, 'ui-existing.yaml')
    fs.writeFileSync(file, '# 머리말\nui:\n  seasonOverride: "auto" # 계절\n  potatoScale: 0.75 # 크기\n  potatoPosition: "auto" # 자리\nllm:\n  model: "m"\n')
    expect(writeUiSetting(file, 'potatoScale', '1.2')).toBe(true)
    expect(writeUiSetting(file, 'potatoPosition', '[-300, 950]')).toBe(true)
    const text = fs.readFileSync(file, 'utf8')
    expect(text).toContain('  potatoScale: 1.2 # 크기\n')
    expect(text).toContain('  potatoPosition: [-300, 950] # 자리\n')
    expect(text).toContain('# 머리말')
    expect(loadConfig(file, dir).config.ui).toMatchObject({ seasonOverride: 'auto', potatoScale: 1.2, potatoPosition: [-300, 950] })

    // [x, y] → "auto" 로 되돌리기
    expect(writeUiSetting(file, 'potatoPosition', '"auto"')).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toContain('  potatoPosition: "auto" # 자리\n')
    expect(loadConfig(file, dir).config.ui.potatoPosition).toBe('auto')
  })

  it('예전 설정 파일처럼 줄이 없으면 ui: 아래에 새로 넣는다', () => {
    const file = path.join(dir, 'ui-missing.yaml')
    fs.writeFileSync(file, 'ui:\n  seasonOverride: "winter" # 계절\n\nllm:\n  model: "m"\n')
    expect(writeUiSetting(file, 'potatoScale', '0.6')).toBe(true)
    expect(writeUiSetting(file, 'potatoPosition', '[100, 200]')).toBe(true)
    const loaded = loadConfig(file, dir)
    expect(loaded.error).toBeUndefined()
    expect(loaded.config.ui).toMatchObject({ seasonOverride: 'winter', potatoScale: 0.6, potatoPosition: [100, 200] })
    expect(loaded.config.llm.model).toBe('m')
  })

  it('ui 항목이 아예 없으면 건드리지 않는다', () => {
    const file = path.join(dir, 'ui-none.yaml')
    fs.writeFileSync(file, 'llm:\n  model: "m"\n')
    expect(writeUiSetting(file, 'potatoScale', '0.6')).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe('llm:\n  model: "m"\n')
  })
})

describe('부르는 이름 설정', () => {
  it('기본값은 빈 이름이다 (감자가 물어본다)', () => {
    expect(parseConfig({}, dir).ui.userName).toBe('')
  })

  it('손으로 적은 이름은 한 줄·20자로 다듬어 읽는다', () => {
    expect(parseConfig({ ui: { userName: '  현서  ' } }, dir).ui.userName).toBe('현서')
    expect(parseConfig({ ui: { userName: '가'.repeat(40) } }, dir).ui.userName).toBe('가'.repeat(20))
  })

  it('이름을 저장하고, 다시 바꿔도 주석과 다른 줄은 그대로다', () => {
    const file = path.join(dir, 'name.yaml')
    fs.writeFileSync(file, 'ui:\n  potatoScale: 0.7 # 크기\n  userName: "" # 이름\nllm:\n  model: "m"\n')
    expect(writeUserName(file, '현서')).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toContain('  userName: "현서" # 이름\n')
    expect(loadConfig(file, dir).config.ui).toMatchObject({ userName: '현서', potatoScale: 0.7 })

    expect(writeUserName(file, '김 대리')).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toContain('  userName: "김 대리" # 이름\n')
    expect(loadConfig(file, dir).config.ui.userName).toBe('김 대리')
  })

  it('예전 설정 파일처럼 줄이 없으면 ui: 아래에 새로 넣는다', () => {
    const file = path.join(dir, 'name-missing.yaml')
    fs.writeFileSync(file, 'ui:\n  seasonOverride: "winter"\nllm:\n  model: "m"\n')
    expect(writeUserName(file, '현서')).toBe(true)
    const loaded = loadConfig(file, dir)
    expect(loaded.error).toBeUndefined()
    expect(loaded.config.ui).toMatchObject({ userName: '현서', seasonOverride: 'winter' })
  })

  it('따옴표나 역슬래시가 섞인 이름도 설정 파일을 깨뜨리지 않는다', () => {
    const file = path.join(dir, 'name-quotes.yaml')
    fs.writeFileSync(file, 'ui:\n  userName: ""\nllm:\n  model: "m"\n')
    expect(writeUserName(file, '현"서\\n: #')).toBe(true)
    const loaded = loadConfig(file, dir)
    expect(loaded.error).toBeUndefined()
    expect(loaded.config.ui.userName).toBe('현서n:')
    expect(loaded.config.llm.model).toBe('m')
  })
})

describe('계절 판별', () => {
  it('봄 3~5 · 여름 6~8 · 가을 9~11 · 겨울 12~2', () => {
    const expected = ['winter', 'winter', 'spring', 'spring', 'spring', 'summer', 'summer', 'summer', 'autumn', 'autumn', 'autumn', 'winter']
    expect(Array.from({ length: 12 }, (_, index) => seasonForMonth(index + 1))).toEqual(expected)
  })

  it('수동 고정값이 자동 판별보다 우선한다', () => {
    const july = new Date(2026, 6, 15)
    expect(resolveSeason('auto', july)).toBe('summer')
    expect(resolveSeason('winter', july)).toBe('winter')
  })
})
