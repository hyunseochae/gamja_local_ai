import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApprovalRequest } from '../src/main/approvalView'
import { parseConfig } from '../src/main/config'
import { extensionsOfKind } from '../src/main/fileKinds'
import { defaultMoveBlocked, evaluateToolCall, Guard, normalizeAllowedDirectories, normalizeReadBlocked, ORGANIZE_LIMIT, type GuardPolicy, type MovePlan } from '../src/main/guard'
import type { McpManager } from '../src/main/mcpManager'
import { buildSystemPrompt } from '../src/main/prompt'
import { nameMatcher } from '../src/main/readTools'
import { createBuiltinTools, createDirectory, moveFile, moveFiles, ToolRegistry } from '../src/main/tools'

const isWindows = process.platform === 'win32'
const WRITES = { readOnly: false, destructive: true }
const HARMLESS = { readOnly: false, destructive: false }

let root: string
let home: string
let downloads: string
let photos: string
let system: string
let policy: GuardPolicy
const put = (target: string, content = 'x'): string => {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  return target
}
/** 설정을 바꿔 가며 판정한다 */
const decide = (name: string, args: Record<string, unknown>, change: Partial<GuardPolicy> = {}, traits = WRITES): ReturnType<typeof evaluateToolCall> =>
  evaluateToolCall({ name, args }, { ...policy, ...change }, traits, home)
const reason = (decision: ReturnType<typeof evaluateToolCall>): string => (decision.action === 'block' ? decision.reason : `(막지 않음: ${decision.action})`)
const plan = (decision: ReturnType<typeof evaluateToolCall>): MovePlan => {
  if (decision.action === 'block') throw new Error(`막혔다: ${decision.reason}`)
  return decision.args as unknown as MovePlan
}
const names = (moves: { source: string }[]): string[] => moves.map((move) => path.basename(move.source))

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-move-')))
  home = path.join(root, 'home')
  downloads = path.join(home, 'Downloads')
  photos = path.join(home, 'Pictures', '여행')
  system = path.join(root, 'system')
  for (const dir of [downloads, path.join(home, 'Desktop', 'AI_Workspace'), path.join(home, 'Pictures'), path.join(home, 'Documents'), path.join(home, '.ssh'), system]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  for (const name of ['바다.jpg', '산.PNG', '영수증.pdf', '메모.txt', '영상.mp4', 'desktop.ini']) put(path.join(home, 'Documents', name))
  fs.mkdirSync(path.join(home, 'Documents', '하위 폴더'))
  put(path.join(home, '.ssh', 'id_rsa'), 'key')
  put(path.join(system, 'driver.sys'))
  policy = {
    // 휴지통 · 새로 만들기는 여전히 이 폴더 안에서만
    allowedDirectories: normalizeAllowedDirectories([path.join(home, 'Desktop', 'AI_Workspace')], home),
    readEverywhere: true,
    readBlocked: normalizeReadBlocked(['~/.ssh'], home),
    moveEverywhere: true,
    moveBlocked: normalizeReadBlocked([system], home),
    movePinned: normalizeReadBlocked([home, path.join(home, 'Documents'), path.join(home, 'Pictures'), downloads], home),
    requireApprovalFor: ['write_file', 'move_file', 'delete_file'],
    blockedCommands: []
  }
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('옮기기 범위 — 어디서든 (security.moveAccess)', () => {
  it('켜면 허용 폴더 밖의 파일도 옮길 수 있고, 옮기기 전에 승인을 받는다', () => {
    const source = path.join(home, 'Documents', '영수증.pdf')
    const destination = path.join(home, 'Pictures', '영수증.pdf')
    expect(decide('move_file', { source, destination })).toEqual({ action: 'ask', args: { source, destination } })
    // 끄면(기본값) 예전처럼 허용 폴더 안에서만
    expect(reason(decide('move_file', { source, destination }, { moveEverywhere: false }))).toContain('읽기만 할 수 있는 위치입니다')
    expect(reason(decide('move_file', { source, destination }, { moveEverywhere: false, readEverywhere: false }))).toContain('허용된 폴더 밖의 경로입니다')
  })

  it('운영체제 · 프로그램이 쓰는 곳과 비밀번호 보관소의 파일은 옮기지 않는다 (원본도, 옮겨 넣을 곳도)', () => {
    const inside = path.join(home, 'Documents', '메모.txt')
    expect(reason(decide('move_file', { source: path.join(system, 'driver.sys'), destination: path.join(home, 'Documents', 'driver.sys') }))).toContain('운영체제나 프로그램이 쓰는 곳')
    expect(reason(decide('move_file', { source: inside, destination: path.join(system, '메모.txt') }))).toContain('운영체제나 프로그램이 쓰는 곳')
    expect(reason(decide('move_file', { source: path.join(home, '.ssh', 'id_rsa'), destination: path.join(home, 'Documents', 'id_rsa') }))).toContain('인증 정보가 보관된 곳')
    expect(reason(decide('move_file', { source: inside, destination: path.join(home, '.ssh', '메모.txt') }))).toContain('인증 정보가 보관된 곳')
    // 돌아가는 길(..)도 실제 위치로 판정한다
    expect(reason(decide('move_file', { source: path.join(home, 'Documents', '..', '..', 'system', 'driver.sys'), destination: path.join(home, 'x.sys') }))).toContain('운영체제나 프로그램')
    if (isWindows) expect(decide('move_file', { source: '\\\\server\\share\\a.txt', destination: path.join(home, 'a.txt') }).action).toBe('block')
  })

  it('홈 폴더 · 문서 · 다운로드 같은 폴더와 허용 폴더는 통째로 옮기지 않는다 (그 안의 파일은 옮긴다)', () => {
    const to = path.join(home, 'Pictures', '옮김')
    for (const source of [home, root, path.parse(root).root, path.join(home, 'Documents'), downloads, path.join(home, 'Desktop', 'AI_Workspace'), path.join(home, 'Desktop')]) {
      expect(reason(decide('move_file', { source, destination: to })), source).toContain('통째로 옮길 수 없습니다')
    }
    expect(decide('move_file', { source: path.join(home, 'Documents', '하위 폴더'), destination: to }).action).toBe('ask')
  })

  it('폴더 만들기 · 폴더 정리도 어디서든 되고, 휴지통은 여전히 허용 폴더 안에서만 된다', () => {
    const folder = path.join(home, 'Documents', '새 폴더')
    expect(decide('create_directory', { path: folder }, {}, HARMLESS)).toEqual({ action: 'allow', args: { path: folder } })
    expect(decide('create_directory', { path: folder }, { moveEverywhere: false }, HARMLESS).action).toBe('block')
    expect(decide('create_directory', { path: path.join(system, '새 폴더') }, {}, HARMLESS).action).toBe('block')

    const organized = decide('organize_files', { path: path.join(home, 'Documents') })
    expect(organized.action).toBe('ask')
    expect(names(plan(organized).moves).sort()).toEqual(['메모.txt', '바다.jpg', '산.PNG', '영상.mp4', '영수증.pdf'].sort())
    expect(decide('organize_files', { path: path.join(home, 'Documents') }, { moveEverywhere: false }).action).toBe('block')
    expect(decide('organize_files', { path: system }).action).toBe('block')

    expect(reason(decide('delete_file', { path: path.join(home, 'Documents', '메모.txt') }))).toContain('지울 수 있는 폴더')
  })

  it('옮기지 않는 곳의 기본 목록은 운영체제마다 다르다', () => {
    const windows = defaultMoveBlocked('win32', 'C:\\Users\\me', { SystemRoot: 'D:\\Windows', SystemDrive: 'D:' })
    expect(windows).toContain('D:\\Windows')
    expect(windows.some((dir) => dir.endsWith('Program Files'))).toBe(true)
    expect(windows.some((dir) => dir.endsWith('AppData'))).toBe(true)
    expect(defaultMoveBlocked('darwin', '/Users/me')).toEqual(expect.arrayContaining(['/System', '/Applications', path.join('/Users/me', 'Library')]))
    expect(defaultMoveBlocked('linux', '/home/me')).toEqual(expect.arrayContaining(['/etc', '/usr']))
  })

  it('설정의 기본값은 허용 폴더 안에서만이다', () => {
    expect(parseConfig({}, home).security.moveAccess).toBe('allowed')
    expect(parseConfig({ security: { moveAccess: 'everywhere' } }, home).security.moveAccess).toBe('everywhere')
    expect(() => parseConfig({ security: { moveAccess: 'anywhere' } }, home)).toThrow()
  })
})

describe('여러 파일 옮기기 (move_files) — 가드가 정하는 계획', () => {
  const documents = (): string => path.join(home, 'Documents')

  it('한 폴더에서 종류나 이름으로 고른다: 파일만, 이름 순서로', () => {
    const byKind = plan(decide('move_files', { path: documents(), pattern: '사진', destination: photos }))
    expect(byKind.destination).toBe(photos)
    expect(byKind.from).toBe(documents())
    expect(byKind.moves).toEqual([
      { source: path.join(documents(), '바다.jpg'), destination: path.join(photos, '바다.jpg') },
      { source: path.join(documents(), '산.PNG'), destination: path.join(photos, '산.PNG') }
    ])
    expect(decide('move_files', { path: documents(), pattern: '사진', destination: photos }).action).toBe('ask')
    expect(names(plan(decide('move_files', { path: documents(), pattern: '*.pdf, 메모*', destination: photos })).moves)).toEqual(['메모.txt', '영수증.pdf'])
    expect(names(plan(decide('move_files', { path: documents(), pattern: '동영상 파일', destination: photos })).moves)).toEqual(['영상.mp4'])
    // 패턴이 없거나 "*" 면 그 폴더의 파일 전부 (하위 폴더와 desktop.ini 는 건드리지 않는다)
    const everything = ['메모.txt', '바다.jpg', '산.PNG', '영상.mp4', '영수증.pdf']
    for (const pattern of [undefined, '*', '전부', '모두']) {
      expect(names(plan(decide('move_files', { path: documents(), pattern, destination: photos })).moves).sort(), String(pattern)).toEqual([...everything].sort())
    }
    // 맞는 파일이 없으면 승인을 묻지 않는다 (아무 일도 일어나지 않는다)
    expect(decide('move_files', { path: documents(), pattern: '*.hwp', destination: photos })).toMatchObject({ action: 'allow', args: { moves: [] } })
  })

  it('경로들을 받아 옮긴다: 여러 폴더의 파일을 한 폴더로', () => {
    const one = path.join(documents(), '바다.jpg')
    const two = put(path.join(downloads, '강.jpg'))
    const gone = path.join(downloads, '없는 파일.jpg')
    const already = put(path.join(photos, '이미 있는 사진.jpg'))
    const result = plan(decide('move_files', { sources: [one, two, gone, already, one], destination: photos }))
    expect(result.moves).toEqual([
      { source: one, destination: path.join(photos, '바다.jpg') },
      { source: two, destination: path.join(photos, '강.jpg') }
    ])
    expect(result.missing).toEqual([gone])
    expect(result.from).toBeUndefined()
    // 모델이 목록을 글로 적어 줘도 받는다 (JSON · 줄바꿈)
    expect(plan(decide('move_files', { sources: JSON.stringify([one, two]), destination: photos })).moves).toHaveLength(2)
    expect(plan(decide('move_files', { sources: `${one}\n${two}`, destination: photos })).moves).toHaveLength(2)
    // 폴더도 옮길 수 있지만, 통째로 옮기면 안 되는 폴더는 받지 않는다
    expect(names(plan(decide('move_files', { sources: [path.join(documents(), '하위 폴더')], destination: photos })).moves)).toEqual(['하위 폴더'])
    expect(reason(decide('move_files', { sources: [one, downloads], destination: photos }))).toContain('통째로 옮길 수 없습니다')
  })

  it('옮길 것 · 옮겨 넣을 곳이 범위 밖이면 통째로 막는다', () => {
    const one = path.join(documents(), '바다.jpg')
    expect(reason(decide('move_files', { sources: [one, path.join(system, 'driver.sys')], destination: photos }))).toContain('운영체제나 프로그램')
    expect(reason(decide('move_files', { sources: [one], destination: path.join(system, '사진') }))).toContain('운영체제나 프로그램')
    expect(reason(decide('move_files', { path: path.join(home, '.ssh'), destination: photos }))).toContain('인증 정보')
    expect(reason(decide('move_files', { path: documents(), pattern: '../*.jpg', destination: photos }))).toContain('패턴에는 폴더 경로를 쓸 수 없습니다')
    expect(reason(decide('move_files', { sources: [one], destination: path.join(documents(), '메모.txt') }))).toContain('폴더가 아니라 파일')
    expect(reason(decide('move_files', { sources: [one] }))).toContain('옮겨 넣을 폴더(destination)가 없습니다')
    expect(reason(decide('move_files', { destination: photos }))).toContain('sources')
    // 어디서든 옮기기를 꺼 두면 허용 폴더 밖은 막힌다
    expect(decide('move_files', { path: documents(), destination: photos }, { moveEverywhere: false }).action).toBe('block')
  })

  it('한 번에 옮길 수 있는 수를 넘으면 나머지는 남겨 둔다', () => {
    const many = path.join(home, 'Documents', '많은 파일')
    fs.mkdirSync(many)
    for (let index = 0; index < ORGANIZE_LIMIT + 7; index++) fs.writeFileSync(path.join(many, `${String(index).padStart(4, '0')}.txt`), '')
    const result = plan(decide('move_files', { path: many, pattern: '*', destination: photos }))
    expect(result.moves).toHaveLength(ORGANIZE_LIMIT)
    expect(result.deferred).toBe(7)
  })
})

describe('승인 카드에서 옮길 파일 고르기', () => {
  const approve = async (name: string, args: Record<string, unknown>, edits?: unknown): Promise<Awaited<ReturnType<Guard['authorize']>>> => {
    const guard = new Guard(policy, home)
    return guard.authorize({ name, args }, WRITES, { onApprovalNeeded: (requestId) => void guard.respond(requestId, true, edits) })
  }
  const all = (): Record<string, unknown> => ({ path: path.join(home, 'Documents'), pattern: '*', destination: photos })

  it('사용자가 뺀 파일은 계획에서 덜어 내고, 남은 것만 실행 허가에 담긴다', async () => {
    const whole = await approve('move_files', all())
    expect(whole.status === 'allowed' && names((whole.ticket.args as unknown as MovePlan).moves)).toEqual(['메모.txt', '바다.jpg', '산.PNG', '영상.mp4', '영수증.pdf'])

    const picked = await approve('move_files', all(), { skip: '0,3' })
    if (picked.status !== 'allowed') throw new Error('승인되어야 한다')
    const ticket = picked.ticket.args as unknown as MovePlan
    expect(names(ticket.moves)).toEqual(['바다.jpg', '산.PNG', '영수증.pdf'])
    expect(ticket.excluded).toBe(2)
    expect(picked.ticket.approval).toBe('user')
  })

  it('카드에서 오는 것은 뺄 줄 번호뿐이다: 엉뚱한 값은 버리고, 새 경로는 끼어들 수 없다', async () => {
    const odd = await approve('move_files', all(), { skip: 'abc, -1, 999, 1.5, 4 ,4', moves: [{ source: path.join(system, 'driver.sys'), destination: 'x' }], destination: system })
    if (odd.status !== 'allowed') throw new Error('승인되어야 한다')
    const ticket = odd.ticket.args as unknown as MovePlan
    expect(names(ticket.moves)).toEqual(['메모.txt', '바다.jpg', '산.PNG', '영상.mp4'])
    expect(ticket.destination).toBe(photos)
    for (const edits of [undefined, null, 'skip', { skip: 7 }, { skip: '' }]) {
      const result = await approve('move_files', all(), edits)
      expect(result.status === 'allowed' && (result.ticket.args as unknown as MovePlan).moves).toHaveLength(5)
    }
  })

  it('하나도 고르지 않고 승인하면 옮기지 않는다', async () => {
    expect(await approve('move_files', all(), { skip: '0,1,2,3,4' })).toEqual({ status: 'blocked', reason: '옮길 파일을 하나도 고르지 않아서 옮기지 않았습니다' })
  })

  it('폴더 정리에서도 뺄 수 있다', async () => {
    const result = await approve('organize_files', { path: path.join(home, 'Documents') }, { skip: '1' })
    if (result.status !== 'allowed') throw new Error('승인되어야 한다')
    const moves = (result.ticket.args as unknown as { moves: { source: string }[]; excluded: number }).moves
    expect(names(moves)).toEqual(['메모.txt', '산.PNG', '영상.mp4', '영수증.pdf'])
    expect((result.ticket.args as { excluded?: number }).excluded).toBe(1)
  })

  it('카드에는 옮길 파일이 전부 보이고(자르지 않는다) 하나씩 뺄 수 있게 담긴다', () => {
    const many = path.join(home, 'Documents', '많은 파일')
    fs.mkdirSync(many)
    for (let index = 0; index < 60; index++) fs.writeFileSync(path.join(many, `사진 ${String(index).padStart(2, '0')}.jpg`), '')
    const decision = decide('move_files', { path: many, pattern: '사진', destination: photos })
    const request = buildApprovalRequest('r1', 'c1', 'move_files', plan(decision) as unknown as Record<string, unknown>, home)
    expect(request.title).toBe('여러 파일 옮기기')
    expect(request.summary).toBe('파일 60개를 여행 폴더로 옮겨요')
    const pick = request.details.find((detail) => detail.kind === 'pick')
    if (pick?.kind !== 'pick') throw new Error('고르는 목록이 있어야 한다')
    expect(pick.items).toHaveLength(60)
    expect(pick.items[0]).toEqual({ name: '사진 00.jpg', note: undefined })
    expect(request.details.some((detail) => detail.kind === 'warning' && detail.value.includes('새로 만들어서'))).toBe(true)

    // 여러 폴더에서 모은 파일이면 어느 폴더의 것인지 함께 보여 준다
    const mixed = plan(decide('move_files', { sources: [path.join(home, 'Documents', '바다.jpg'), put(path.join(downloads, '강.jpg'))], destination: photos }))
    const mixedPick = buildApprovalRequest('r2', 'c2', 'move_files', mixed as unknown as Record<string, unknown>, home).details.find((detail) => detail.kind === 'pick')
    expect(mixedPick?.kind === 'pick' && mixedPick.items).toEqual([
      // 폴더 이름은 사용자가 부르는 이름으로 보여 준다 (Documents → 문서)
      { name: '바다.jpg', note: '문서' },
      { name: '강.jpg', note: '다운로드' }
    ])

    // 폴더 정리 카드에도 같은 목록이 있다
    const organized = decide('organize_files', { path: path.join(home, 'Documents') })
    const organizePick = buildApprovalRequest('r3', 'c3', 'organize_files', (organized as { args: Record<string, unknown> }).args, home).details.find((detail) => detail.kind === 'pick')
    expect(organizePick?.kind === 'pick' && organizePick.items.map((item) => `${item.name} ${item.note}`)).toContain('바다.jpg → 사진')
  })
})

describe('옮기기 도구', () => {
  const signal = new AbortController().signal

  it('파일 하나를 옮기거나 이름을 바꾼다: 폴더는 만들고, 이미 있는 것은 덮어쓰지 않는다', async () => {
    const source = path.join(home, 'Documents', '메모.txt')
    const destination = path.join(home, 'Documents', '보관', '2026', '메모.txt')
    expect((await moveFile(source, destination)).isError).toBe(false)
    expect(fs.existsSync(source)).toBe(false)
    expect(fs.readFileSync(destination, 'utf8')).toBe('x')
    put(source, '새 메모')
    const again = await moveFile(source, destination)
    expect(again).toMatchObject({ isError: true })
    expect(again.text).toContain('같은 이름이 이미 있어서')
    expect(fs.readFileSync(destination, 'utf8')).toBe('x')
    expect((await moveFile(path.join(home, '없는 파일.txt'), path.join(home, 'a.txt'))).text).toContain('옮길 파일이 없습니다')
    expect((await createDirectory(path.join(home, 'Documents', '새', '폴더'))).isError).toBe(false)
    expect(fs.statSync(path.join(home, 'Documents', '새', '폴더')).isDirectory()).toBe(true)
  })

  it('계획에 적힌 파일만 한꺼번에 옮기고, 무엇을 옮기고 남겼는지 알려 준다', async () => {
    const documents = path.join(home, 'Documents')
    put(path.join(photos, '산.PNG'), '먼저 있던 사진')
    const moves = ['바다.jpg', '산.PNG', '영상.mp4'].map((name) => ({ source: path.join(documents, name), destination: path.join(photos, name) }))
    const result = await moveFiles({ destination: photos, moves, deferred: 2, missing: ['C:/없는/파일.jpg'], excluded: 3 }, signal)
    expect(result.isError).toBe(false)
    expect(result.text).toContain(`파일 2개를 ${photos} 폴더로 옮겼습니다.`)
    expect(result.text).toContain('사용자가 목록에서 빼서 옮기지 않고 그대로 둔 파일 3개 (전부 옮긴 것이 아닙니다)')
    expect(result.text).toContain('같은 이름의 파일이 이미 있어서 건너뜀 1개: 산.PNG')
    expect(result.text).toContain('찾을 수 없어서 뺀 경로 1개')
    expect(result.text).toContain('남겨 둔 파일 2개')
    expect(fs.readdirSync(photos).sort()).toEqual(['바다.jpg', '산.PNG', '영상.mp4'].sort())
    expect(fs.readFileSync(path.join(photos, '산.PNG'), 'utf8')).toBe('먼저 있던 사진')
    // 계획에 없는 파일은 그대로다
    expect(fs.existsSync(path.join(documents, '영수증.pdf'))).toBe(true)
    expect((await moveFiles({ destination: photos, moves: [], deferred: 0, missing: [] }, signal)).text).toContain('옮길 파일이 없습니다')
    // 한 폴더에서 골랐는데 맞는 것이 없으면, 다른 곳에 있을 수 있으니 찾아보라고 알려 준다
    const none = await moveFiles({ destination: photos, moves: [], from: home, deferred: 0, missing: [] }, signal)
    expect(none.text).toContain(`${home} 폴더 바로 아래에는 맞는 파일이 없습니다`)
    expect(none.text).toContain('search_files 로 찾은 다음')
  })

  it('내장 옮기기 도구가 파일 서버의 같은 이름 도구를 대신한다 (서버는 허용 폴더 밖을 열어 주지 않는다)', async () => {
    const called: string[] = []
    const mcp = {
      start: async () => undefined,
      listTools: () => [
        { server: 'filesystem', name: 'move_file', description: '', inputSchema: {}, traits: WRITES },
        { server: 'filesystem', name: 'create_directory', description: '', inputSchema: {}, traits: HARMLESS },
        { server: 'filesystem', name: 'write_file', description: '', inputSchema: {}, traits: WRITES }
      ],
      getTool: () => undefined,
      callTool: async (name: string) => {
        called.push(name)
        return { text: 'ok', isError: false }
      }
    } as unknown as McpManager
    const guard = new Guard(policy, home)
    const tools = new ToolRegistry(guard, mcp, createBuiltinTools({ platform: process.platform, allowedDirectories: policy.allowedDirectories, trash: async () => undefined }))
    const defined = tools.definitions()
    for (const name of ['move_file', 'move_files', 'create_directory']) {
      expect(defined.filter((tool) => tool.name === name).map((tool) => tool.source), name).toEqual(['builtin'])
    }
    const source = path.join(home, 'Documents', '메모.txt')
    const destination = path.join(home, 'Pictures', '메모.txt')
    const granted = await guard.authorize({ name: 'move_file', args: { source, destination } }, tools.traitsOf('move_file'), { onApprovalNeeded: (id) => void guard.respond(id, true) })
    if (granted.status !== 'allowed') throw new Error('승인되어야 한다')
    expect((await tools.execute(granted.ticket, signal)).isError).toBe(false)
    expect(fs.existsSync(destination)).toBe(true)
    expect(called).toEqual([])
  })
})

describe('종류로 고르기 · 찾기', () => {
  it('종류를 가리키는 말을 확장자로 푼다', () => {
    expect(extensionsOfKind('사진')).toContain('jpg')
    expect(extensionsOfKind('사진 파일')).toContain('png')
    expect(extensionsOfKind('이미지들')).toContain('webp')
    expect(extensionsOfKind('Videos')).toContain('mp4')
    expect(extensionsOfKind('문서')).toContain('hwp')
    expect(extensionsOfKind('보고서')).toBeNull()
    expect(extensionsOfKind('')).toBeNull()
  })

  it('"사진" 으로 찾으면 이름에 그 말이 없어도 사진 파일을 찾는다', () => {
    const photo = nameMatcher('사진')
    expect(photo('IMG_1234.JPG')).toBe(true)
    expect(photo('캡처.png')).toBe(true)
    expect(photo('가족 사진 목록.txt')).toBe(true)
    expect(photo('보고서.pdf')).toBe(false)
    expect(nameMatcher('사진 파일')('a.heic')).toBe(true)
    expect(nameMatcher('동영상')('여행.mp4')).toBe(true)
    // 종류가 아닌 낱말은 예전처럼 이름으로만 찾는다
    expect(nameMatcher('보고서')('a.jpg')).toBe(false)
  })
})

describe('모델에게 알려 주는 말', () => {
  const prompt = (moveEverywhere: boolean): string =>
    buildSystemPrompt({ allowedDirectories: ['C:\\Users\\me\\Downloads'], outputDirectories: ['C:\\Users\\me\\Desktop\\AI_Workspace'], readEverywhere: true, moveEverywhere, platform: 'win32', now: new Date(2026, 11, 28) })

  it('어디서든 옮길 수 있을 때와 아닐 때를 다르게 적고, 여러 파일은 한 번에 옮기라고 한다', () => {
    expect(prompt(true)).toContain('### 옮기기 · 이름 바꾸기 · 폴더 만들기 · 폴더 정리 — 이 PC 의 어느 폴더든')
    expect(prompt(true)).toContain('### 휴지통 — 아래 폴더 안의 파일만')
    expect(prompt(false)).toContain('### 정리(옮기기 · 폴더 만들기 · 휴지통) — 아래 폴더 안의 파일만')
    expect(prompt(false)).not.toContain('어느 폴더든\nmove_file')
    for (const text of [prompt(true), prompt(false)]) expect(text).toContain('move_files 를 한 번만 호출해')
  })
})
