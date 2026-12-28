import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_BLOCKED_COMMANDS } from '../src/main/config'
import {
  Guard,
  evaluateToolCall,
  expandHome,
  findBlockedCommand,
  findEscapingPaths,
  hostVolumes,
  isInside,
  normalizeAllowedDirectories,
  normalizeReadBlocked,
  parseNonLocalMounts,
  resolveSafePath,
  type GuardPolicy,
  type GuardTicket
} from '../src/main/guard'

const isWindows = process.platform === 'win32'
const isMac = process.platform === 'darwin'

let root: string
let allowed: string
let outside: string
let home: string
let policy: GuardPolicy

const READ_ONLY = { readOnly: true, destructive: false }
const DESTRUCTIVE = { readOnly: false, destructive: true }
const HARMLESS_WRITE = { readOnly: false, destructive: false }

const BLOCKED = [
  'rm -rf',
  'sudo',
  'mkfs',
  'dd',
  'Remove-Item -Recurse',
  'rd /s',
  'rmdir /s',
  'del /s',
  'format',
  'reg delete',
  'shutdown'
]

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-guard-')))
  allowed = path.join(root, 'allowed')
  outside = path.join(root, 'outside')
  home = path.join(root, 'home')
  fs.mkdirSync(path.join(allowed, 'docs'), { recursive: true })
  fs.mkdirSync(outside)
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true })
  fs.mkdirSync(path.join(root, 'allowed-evil'))
  fs.writeFileSync(path.join(allowed, 'note.txt'), 'hello')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
  fs.writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'key')
  // 허용 폴더 안에 있지만 밖을 가리키는 링크 (Windows 는 권한이 필요 없는 정션)
  fs.symlinkSync(outside, path.join(allowed, 'link-out'), isWindows ? 'junction' : 'dir')

  policy = {
    allowedDirectories: normalizeAllowedDirectories([allowed], home),
    requireApprovalFor: ['write_file', 'edit_file', 'append_file', 'move_file', 'delete_file', 'run_shell'],
    blockedCommands: BLOCKED
  }
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

const evaluate = (name: string, args: Record<string, unknown>, traits = READ_ONLY) =>
  evaluateToolCall({ name, args }, policy, traits, home)

describe('경로 정규화', () => {
  it('~ 를 홈 폴더로 편다', () => {
    expect(expandHome('~', home)).toBe(home)
    expect(expandHome('~/Downloads', home)).toBe(path.join(home, 'Downloads'))
    expect(expandHome('~other/x', home)).toBe('~other/x')
  })

  it('상대 경로는 기준 폴더 아래로, .. 는 접어서 절대 경로로 만든다', () => {
    expect(resolveSafePath('docs/a.txt', allowed, home)).toBe(path.join(allowed, 'docs', 'a.txt'))
    expect(resolveSafePath('docs/../note.txt', allowed, home)).toBe(path.join(allowed, 'note.txt'))
  })

  it('비어 있거나 문자열이 아니거나 NUL 이 든 경로는 거부한다', () => {
    expect(() => resolveSafePath('', allowed, home)).toThrow()
    expect(() => resolveSafePath(42, allowed, home)).toThrow()
    expect(() => resolveSafePath('note.txt\0.png', allowed, home)).toThrow()
  })

  it('isInside 는 이름이 비슷한 형제 폴더를 안쪽으로 착각하지 않는다', () => {
    expect(isInside(path.join(allowed, 'docs'), allowed)).toBe(true)
    expect(isInside(allowed, allowed)).toBe(true)
    expect(isInside(path.join(root, 'allowed-evil'), allowed)).toBe(false)
    expect(isInside(path.join(allowed, '..data'), allowed)).toBe(true)
    expect(isInside(root, allowed)).toBe(false)
  })

  it('드라이브 루트는 허용 폴더로 받지 않는다', () => {
    expect(() => normalizeAllowedDirectories([path.parse(root).root], home)).toThrow()
    expect(() => normalizeAllowedDirectories([], home)).toThrow()
  })

  it.runIf(isMac)('macOS: 자모로 풀린 한글 이름(NFD)과 완성형(NFC)을 같은 경로로 본다', () => {
    const composed = path.join(allowed, '작업공간'.normalize('NFC'))
    const decomposed = path.join(allowed, '작업공간'.normalize('NFD'))
    expect(composed).not.toBe(decomposed)
    expect(isInside(path.join(decomposed, 'a.txt'), composed)).toBe(true)
    expect(isInside(path.join(composed, 'a.txt'), decomposed)).toBe(true)
    expect(isInside(path.join(root, '작업공간'.normalize('NFD')), composed)).toBe(false)
    // 디스크에 자모로 풀려 적힌 폴더를 완성형으로 불러도 그 폴더(디스크에 적힌 표기)로 풀린다
    fs.mkdirSync(decomposed)
    expect(resolveSafePath(composed, allowed, home)).toBe(fs.realpathSync.native(decomposed))
    expect(evaluate('read_text_file', { path: path.join(composed, 'x.txt') }).action).toBe('allow')
  })
})

describe('허용 폴더 밖 접근 차단', () => {
  it('허용 폴더 안의 경로는 통과시키고 절대 경로로 바꿔 준다', () => {
    const decision = evaluate('read_text_file', { path: 'note.txt' })
    expect(decision).toEqual({ action: 'allow', args: { path: path.join(allowed, 'note.txt') } })
  })

  it.each([
    ['../ 로 빠져나가기', '../outside/secret.txt'],
    ['깊은 ../ 탈출', 'docs/../../outside/secret.txt'],
    ['역슬래시 ..\\ 탈출', '..\\outside\\secret.txt'],
    ['홈 폴더의 민감 파일', '~/.ssh/id_rsa'],
    ['이름이 비슷한 형제 폴더', '../allowed-evil/x.txt']
  ])('%s 를 차단한다', (_label, target) => {
    // POSIX 에서 역슬래시는 파일 이름의 일부라 탈출이 아니다.
    if (!isWindows && target.includes('\\')) return
    expect(evaluate('read_text_file', { path: target }).action).toBe('block')
  })

  it('허용 폴더 밖의 절대 경로를 차단한다', () => {
    expect(evaluate('read_text_file', { path: path.join(outside, 'secret.txt') }).action).toBe('block')
    expect(evaluate('list_directory', { path: root }).action).toBe('block')
    expect(evaluate('list_directory', { path: path.parse(root).root }).action).toBe('block')
  })

  it('링크(심볼릭 링크·정션)를 타고 밖으로 나가는 경로를 차단한다', () => {
    expect(evaluate('read_text_file', { path: 'link-out/secret.txt' }).action).toBe('block')
    // 아직 없는 새 파일이라도 부모가 밖을 가리키면 차단
    expect(evaluate('write_file', { path: 'link-out/new.txt', content: 'x' }, DESTRUCTIVE).action).toBe('block')
  })

  it('옮기기는 출발지와 목적지를 모두 검사한다', () => {
    expect(evaluate('move_file', { source: 'note.txt', destination: path.join(outside, 'note.txt') }, DESTRUCTIVE).action).toBe('block')
    expect(evaluate('move_file', { source: path.join(outside, 'secret.txt'), destination: 'stolen.txt' }, DESTRUCTIVE).action).toBe('block')
    expect(evaluate('move_file', { source: 'note.txt', destination: 'docs/note.txt' }, DESTRUCTIVE)).toEqual({
      action: 'ask',
      args: { source: path.join(allowed, 'note.txt'), destination: path.join(allowed, 'docs', 'note.txt') }
    })
  })

  it('경로 배열은 하나라도 밖이면 차단한다', () => {
    expect(evaluate('read_multiple_files', { paths: ['note.txt', '../outside/secret.txt'] }).action).toBe('block')
    expect(evaluate('read_multiple_files', { paths: ['note.txt', 'docs'] }).action).toBe('allow')
  })

  it('처음 보는 도구라도 경로처럼 생긴 인자는 검사한다', () => {
    expect(evaluate('some_new_tool', { file: path.join(outside, 'secret.txt') }).action).toBe('block')
    expect(evaluate('some_new_tool', { output_dir: '../outside' }).action).toBe('block')
    // 경로가 아닌 평범한 값은 건드리지 않는다
    expect(evaluate('some_new_tool', { target: 'ko', query: '../not-a-path-key' })).toEqual({
      action: 'allow',
      args: { target: 'ko', query: '../not-a-path-key' }
    })
  })

  it('인자가 객체가 아니면 차단한다', () => {
    expect(evaluateToolCall({ name: 'read_text_file', args: null as never }, policy, READ_ONLY, home).action).toBe('block')
    expect(evaluateToolCall({ name: '', args: {} }, policy, READ_ONLY, home).action).toBe('block')
  })

  it.runIf(isWindows)('Windows: 대소문자만 다른 경로는 같은 폴더로 본다', () => {
    expect(evaluate('read_text_file', { path: path.join(allowed.toUpperCase(), 'note.txt') }).action).toBe('allow')
  })

  it.runIf(isWindows)('Windows: 대체 데이터 스트림 · 예약 장치 이름 · 점으로 끝나는 이름을 차단한다', () => {
    expect(evaluate('read_text_file', { path: 'note.txt:hidden' }).action).toBe('block')
    expect(evaluate('write_file', { path: 'NUL', content: 'x' }, DESTRUCTIVE).action).toBe('block')
    expect(evaluate('write_file', { path: 'docs/con.txt', content: 'x' }, DESTRUCTIVE).action).toBe('block')
    expect(evaluate('write_file', { path: 'note.txt.', content: 'x' }, DESTRUCTIVE).action).toBe('block')
  })

  it.runIf(isWindows)('Windows: UNC · 다른 드라이브 경로를 차단한다', () => {
    expect(evaluate('read_text_file', { path: '\\\\server\\share\\x.txt' }).action).toBe('block')
    const otherDrive = allowed[0].toLowerCase() === 'z' ? 'Y:\\x.txt' : 'Z:\\x.txt'
    expect(evaluate('read_text_file', { path: otherDrive }).action).toBe('block')
  })
})

describe('승인 대상 판정', () => {
  it('읽기 전용 도구는 승인 없이 통과한다', () => {
    expect(evaluate('list_directory', { path: '.' }, READ_ONLY).action).toBe('allow')
  })

  it('requireApprovalFor 에 있는 도구는 승인을 요구한다', () => {
    expect(evaluate('write_file', { path: 'a.txt', content: 'x' }, DESTRUCTIVE).action).toBe('ask')
    expect(evaluate('append_file', { path: 'a.txt', content: 'x' }, HARMLESS_WRITE).action).toBe('ask')
  })

  it('목록에 없어도 파괴적 도구는 항상 승인을 요구한다', () => {
    const lax: GuardPolicy = { ...policy, requireApprovalFor: [] }
    expect(evaluateToolCall({ name: 'write_file', args: { path: 'a.txt' } }, lax, DESTRUCTIVE, home).action).toBe('ask')
    expect(evaluateToolCall({ name: 'delete_file', args: { path: 'a.txt' } }, lax, HARMLESS_WRITE, home).action).toBe('ask')
    expect(evaluateToolCall({ name: 'run_shell', args: { command: 'echo hi' } }, lax, HARMLESS_WRITE, home).action).toBe('ask')
  })

  it('성격을 모르는 도구는 파괴적이라고 보고 승인을 요구한다', () => {
    expect(evaluateToolCall({ name: 'mystery', args: {} }, policy, undefined, home).action).toBe('ask')
  })

  it('파괴적이지 않은 쓰기(폴더 만들기 등)는 목록에 없으면 통과한다', () => {
    expect(evaluate('create_directory', { path: 'new-folder' }, HARMLESS_WRITE).action).toBe('allow')
  })
})

describe('금지 명령어', () => {
  it.each([
    ['rm -rf /', 'rm -rf'],
    ['rm -fr ./build', 'rm -rf'],
    ['rm -r -f build', 'rm -rf'],
    ['rm -Rf build', 'rm -rf'],
    ['rm --recursive --force build', 'rm -rf'],
    ['rm -rfv build', 'rm -rf'],
    ['RM -RF build', 'rm -rf'],
    ['/bin/rm -rf build', 'rm -rf'],
    ['\\rm -rf build', 'rm -rf'],
    ['"rm" -rf build', 'rm -rf'],
    ['echo ok && rm -rf build', 'rm -rf'],
    ['ls; rm -rf build', 'rm -rf'],
    ['echo $(rm -rf build)', 'rm -rf'],
    ['sh -c "rm -rf build"', 'rm -rf'],
    ['sudo ls', 'sudo'],
    ['echo hi | sudo tee x', 'sudo'],
    ['mkfs.ext4 /dev/sda1'.replace('mkfs.ext4', 'mkfs'), 'mkfs'],
    ['dd if=/dev/zero of=disk.img', 'dd'],
    ['Remove-Item -Recurse -Force .\\build', 'Remove-Item -Recurse'],
    ['remove-item .\\build -rec', 'Remove-Item -Recurse'],
    ['Remove-Item .\\build -r -fo', 'Remove-Item -Recurse'],
    ['rd /s /q build', 'rd /s'],
    ['rd /S/Q build', 'rd /s'],
    ['rmdir /q /s build', 'rmdir /s'],
    ['del /s *.tmp', 'del /s'],
    ['format D:', 'format'],
    ['C:\\Windows\\System32\\format.com D:', 'format'],
    ['reg delete HKCU\\Software\\X /f', 'reg delete'],
    ['shutdown /s /t 0', 'shutdown'],
    ['shutdown.exe -h now', 'shutdown']
  ])('%s → %s', (command, expected) => {
    expect(findBlockedCommand(command, BLOCKED)).toBe(expected)
  })

  it.each([
    'ls -la',
    'rm notes.txt',
    'rm -r build', // -f 없음: 패턴 "rm -rf" 와 다름
    'git add .',
    'echo address',
    'Get-ChildItem -Recurse',
    'Remove-Item old.txt',
    'Get-Date -Format yyyy-MM-dd',
    'dir /s',
    'reg query HKCU\\Software',
    'mkdir sudoku'
  ])('무해한 명령은 막지 않는다: %s', (command) => {
    expect(findBlockedCommand(command, BLOCKED)).toBeNull()
  })

  it.each([
    ['diskutil eraseDisk APFS Blank disk4', 'diskutil'],
    ['/usr/sbin/diskutil list', 'diskutil'],
    ['newfs_apfs /dev/disk4s1', 'newfs_apfs'],
    ['defaults delete com.apple.dock', 'defaults delete'],
    ['osascript -e \'tell application "Finder" to empty trash\'', 'osascript'],
    ['echo ok && reboot', 'reboot'],
    ['halt -q', 'halt'],
    ['rm -Rf ~/Documents', 'rm -rf']
  ])('macOS 명령 (기본 목록): %s → %s', (command, expected) => {
    expect(findBlockedCommand(command, DEFAULT_BLOCKED_COMMANDS)).toBe(expected)
  })

  it.each(['defaults read com.apple.dock', 'open .', 'mdls note.txt', 'ls -la@', 'pbpaste > memo.txt'])(
    'macOS 의 무해한 명령은 막지 않는다 (기본 목록): %s',
    (command) => {
      expect(findBlockedCommand(command, DEFAULT_BLOCKED_COMMANDS)).toBeNull()
    }
  )
})

describe('셸 명령 검증 (run_shell)', () => {
  const shell = (command: string, cwd?: string) =>
    evaluateToolCall({ name: 'run_shell', args: cwd === undefined ? { command } : { command, cwd } }, policy, DESTRUCTIVE, home)

  it('무해한 명령도 항상 승인을 요구하고, 작업 폴더를 허용 폴더로 고정한다', () => {
    expect(shell('echo hello')).toEqual({ action: 'ask', args: { command: 'echo hello', cwd: allowed } })
    expect(shell('echo hello', 'docs')).toEqual({ action: 'ask', args: { command: 'echo hello', cwd: path.join(allowed, 'docs') } })
  })

  it('허용 폴더 밖을 작업 폴더로 쓰지 못한다', () => {
    expect(shell('echo hello', outside).action).toBe('block')
    expect(shell('echo hello', '..').action).toBe('block')
  })

  it('금지 명령어를 차단한다', () => {
    expect(shell('rm -rf .').action).toBe('block')
    expect(shell('echo ok; sudo whoami').action).toBe('block')
  })

  it('빈 명령을 차단한다', () => {
    expect(shell('   ').action).toBe('block')
    expect(evaluateToolCall({ name: 'run_shell', args: {} }, policy, DESTRUCTIVE, home).action).toBe('block')
  })

  it('허용 폴더 밖을 가리키는 경로가 든 명령을 차단한다', () => {
    expect(shell('cat ../outside/secret.txt').action).toBe('block')
    expect(shell('cat ~/.ssh/id_rsa').action).toBe('block')
    expect(shell(`cat "${path.join(outside, 'secret.txt')}"`).action).toBe('block')
    expect(shell('cp note.txt --target=../outside/').action).toBe('block')
    expect(shell('cd .. && ls').action).toBe('block')
  })

  it('홈·시스템 위치 환경 변수를 쓰는 명령을 차단한다', () => {
    expect(shell('ls $HOME').action).toBe('block')
    expect(shell('dir %USERPROFILE%\\Documents').action).toBe('block')
    expect(shell('Get-ChildItem $env:APPDATA').action).toBe('block')
  })

  it('허용 폴더 안의 경로는 공백이 있어도 통과한다', () => {
    const spaced = path.join(allowed, 'my folder')
    fs.mkdirSync(spaced, { recursive: true })
    expect(findEscapingPaths(`ls "${spaced}"`, allowed, policy.allowedDirectories, home)).toEqual([])
    expect(findEscapingPaths('cat docs/a.txt ./note.txt', allowed, policy.allowedDirectories, home)).toEqual([])
  })

  it.runIf(!isWindows)('sh: 작업 폴더를 밖으로 옮기는 cd 를 차단한다', () => {
    // 대상 없는 cd 는 홈 폴더로 간다 → 그 뒤의 상대 경로가 홈 폴더 기준이 된다
    expect(shell('cd && cat .ssh/id_rsa').action).toBe('block')
    expect(shell('cd; ls').action).toBe('block')
    expect(shell('builtin cd; ls').action).toBe('block')
    // 직전 폴더($OLDPWD) · 어디로 갈지 알 수 없는 변수
    expect(shell('cd - && ls').action).toBe('block')
    expect(shell('cd $WHERE && ls').action).toBe('block')
    expect(shell('cd "$(pwd)" && ls').action).toBe('block')
    // 허용 폴더 안으로 가는 cd 는 그대로 된다
    expect(shell('cd docs && ls').action).toBe('ask')
    expect(shell('cd -P docs && ls -la').action).toBe('ask')
    expect(findEscapingPaths('echo cd', allowed, policy.allowedDirectories, home)).toEqual([])
  })

  it.runIf(!isWindows)('sh: 다른 폴더로 펴지는 물결표와 임시 폴더 변수를 차단한다', () => {
    expect(shell('cat ~root/.profile').action).toBe('block')
    expect(shell('ls ~-').action).toBe('block')
    expect(shell('sh -c "ls ~nobody"').action).toBe('block')
    expect(shell('ls $TMPDIR').action).toBe('block')
    expect(shell('cp note.txt ${TMPDIR}x').action).toBe('block')
    // 이름 가운데의 물결표는 펴지지 않는다
    expect(findEscapingPaths('cat note~1.txt', allowed, policy.allowedDirectories, home)).toEqual([])
  })

  it.runIf(isWindows)('Windows: cmd 스위치(/s 등)를 경로로 오해하지 않지만 루트 경로는 잡는다', () => {
    expect(findEscapingPaths('dir /b /a', allowed, policy.allowedDirectories, home)).toEqual([])
    expect(findEscapingPaths('dir C:\\Windows', allowed, policy.allowedDirectories, home)).toEqual(['C:\\Windows'])
    expect(findEscapingPaths('cd \\Windows', allowed, policy.allowedDirectories, home)).toEqual(['\\Windows'])
  })
})

describe('폴더 정리 계획 (organize_files)', () => {
  let messy: string
  const plan = (args: Record<string, unknown>): ReturnType<typeof evaluateToolCall> => evaluateToolCall({ name: 'organize_files', args }, policy, DESTRUCTIVE, home)

  beforeAll(() => {
    messy = path.join(allowed, 'messy')
    fs.mkdirSync(path.join(messy, 'sub'), { recursive: true })
    for (const name of ['a.jpg', 'B.PNG', 'report.pdf', '회의록.docx', 'setup.exe', 'desktop.ini', 'my photo.jpg']) fs.writeFileSync(path.join(messy, name), name)
    fs.writeFileSync(path.join(messy, 'sub', 'inner.jpg'), 'inner')
    // 허용 폴더 밖의 파일을 가리키는 링크 (권한이 없어 만들지 못하는 환경에서는 건너뛴다)
    try {
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(messy, 'link.jpg'), 'file')
    } catch {
      // 심볼릭 링크 권한 없음
    }
  })

  it('규칙에 맞는 파일만, 가드가 정한 자리로 옮기는 계획을 세우고 승인을 요구한다', () => {
    const decision = plan({ path: messy, rules: [{ folder: '사진', pattern: '*.jpg, *.png' }, { folder: '문서', pattern: 'pdf docx' }] })
    expect(decision.action).toBe('ask')
    if (decision.action === 'block') return
    const moves = decision.args.moves as { source: string; destination: string }[]
    expect(moves.map((move) => [path.basename(move.source), path.relative(messy, move.destination)]).sort()).toEqual(
      [
        ['B.PNG', path.join('사진', 'B.PNG')],
        ['a.jpg', path.join('사진', 'a.jpg')],
        ['my photo.jpg', path.join('사진', 'my photo.jpg')],
        ['report.pdf', path.join('문서', 'report.pdf')],
        ['회의록.docx', path.join('문서', '회의록.docx')]
      ].sort()
    )
    expect(decision.args.rules).toEqual([
      { folder: path.join(messy, '사진'), patterns: ['*.jpg', '*.png'], count: 3 },
      { folder: path.join(messy, '문서'), patterns: ['*.pdf', '*.docx'], count: 2 }
    ])
    // 규칙에 없는 파일은 그대로 두고, 하위 폴더·링크·시스템 파일은 대상이 아니다
    expect(decision.args.unmatched).toBe(1)
    expect(decision.args.unmatchedSamples).toEqual(['setup.exe'])
    expect(moves.some((move) => /inner\.jpg|link\.jpg|desktop\.ini/.test(move.source))).toBe(false)
    // 계획을 세우는 것만으로는 아무것도 옮겨지지 않는다
    expect(fs.existsSync(path.join(messy, 'a.jpg'))).toBe(true)
    expect(fs.existsSync(path.join(messy, '사진'))).toBe(false)
  })

  it('파일마다 위에서부터 먼저 맞는 규칙 하나만 적용한다', () => {
    const decision = plan({ path: messy, rules: [{ folder: 'first', pattern: 'a.*' }, { folder: 'rest', pattern: '*' }] })
    if (decision.action === 'block') throw new Error(decision.reason)
    const moves = decision.args.moves as { source: string; destination: string }[]
    expect(path.relative(messy, moves.find((move) => move.source.endsWith('a.jpg'))!.destination)).toBe(path.join('first', 'a.jpg'))
    expect(moves.filter((move) => move.source.endsWith('a.jpg'))).toHaveLength(1)
    expect(decision.args.unmatched).toBe(0)
  })

  it('허용 폴더 밖으로 옮기는 규칙은 차단한다', () => {
    for (const folder of [outside, '../../outside', '..\\..\\outside', path.join(allowed, 'link-out'), '~/.ssh']) {
      // POSIX 에서 역슬래시는 폴더 이름의 일부라 탈출이 아니다.
      if (!isWindows && folder.includes('\\')) continue
      const decision = plan({ path: messy, rules: [{ folder, pattern: '*.jpg' }] })
      expect(decision.action, folder).toBe('block')
    }
  })

  it('자모로 풀린 한글 이름(macOS 에서 만든 파일)도 패턴에 맞고, macOS 의 시스템 파일은 대상이 아니다', () => {
    const korean = path.join(allowed, 'korean')
    fs.mkdirSync(korean)
    fs.writeFileSync(path.join(korean, '보고서 초안.txt'.normalize('NFD')), 'x')
    fs.writeFileSync(path.join(korean, '.DS_Store'), 'x')
    fs.writeFileSync(path.join(korean, '.localized'), '')
    const decision = plan({ path: korean, rules: [{ folder: '보고서', pattern: '보고서*' }] })
    expect(decision.action).toBe('ask')
    if (decision.action === 'block') return
    const moves = decision.args.moves as { source: string; destination: string }[]
    expect(moves.map((move) => path.basename(move.source).normalize('NFC'))).toEqual(['보고서 초안.txt'])
    expect(decision.args.unmatched).toBe(0)
  })

  it('허용 폴더 밖을 정리하라는 요청은 차단한다', () => {
    expect(plan({ path: outside, rules: [{ folder: 'x', pattern: '*' }] }).action).toBe('block')
    expect(plan({ path: path.join(allowed, 'link-out'), rules: [{ folder: 'x', pattern: '*' }] }).action).toBe('block')
  })

  it('경로가 섞인 패턴이나 빈 규칙은 차단한다', () => {
    for (const pattern of ['../*.txt', 'sub/*.jpg', 'C:\\Windows\\*', '']) {
      expect(plan({ path: messy, rules: [{ folder: 'x', pattern }] }).action, pattern).toBe('block')
    }
    expect(plan({ path: messy, rules: 'not json' }).action).toBe('block')
    expect(plan({ path: messy, rules: { folder: 'x', pattern: '*' } }).action).toBe('block')
  })

  it('규칙을 주지 않으면 기본 분류(사진·문서·설치 파일 …)로 나눈다', () => {
    for (const args of [{ path: messy }, { path: messy, rules: [] }, { path: messy, rules: null }]) {
      const decision = plan(args)
      expect(decision.action).toBe('ask')
      if (decision.action === 'block') continue
      const moves = decision.args.moves as { source: string; destination: string }[]
      const placed = Object.fromEntries(moves.map((move) => [path.basename(move.source), path.basename(path.dirname(move.destination))]))
      expect(placed).toEqual({ 'a.jpg': '사진', 'B.PNG': '사진', 'my photo.jpg': '사진', 'report.pdf': '문서', '회의록.docx': '문서', 'setup.exe': '설치 파일' })
      expect(moves.every((move) => path.dirname(path.dirname(move.destination)) === messy)).toBe(true)
      expect(decision.args.unmatched).toBe(0)
    }
  })

  it('옮길 파일이 없으면 승인 없이 끝난다 (아무것도 바뀌지 않으므로)', () => {
    const decision = plan({ path: messy, rules: [{ folder: '음악', pattern: '*.mp3' }] })
    expect(decision.action).toBe('allow')
    if (decision.action !== 'block') expect(decision.args.moves).toEqual([])
  })

  it('모델이 JSON 문자열이나 다른 키 이름으로 줘도 같은 계획이 된다', () => {
    const decision = plan({ path: messy, rules: JSON.stringify([{ destination: '사진', extensions: ['jpg', '.png'] }]) })
    expect(decision.action).toBe('ask')
    if (decision.action !== 'block') expect(decision.args.moves).toHaveLength(3)
  })
})

describe('읽기 · 정리 · 새로 만들기 범위', () => {
  let workspace: string
  let wide: GuardPolicy
  const decide = (name: string, args: Record<string, unknown>, traits = DESTRUCTIVE): ReturnType<typeof evaluateToolCall> =>
    evaluateToolCall({ name, args }, wide, traits, home)
  const reason = (decision: ReturnType<typeof evaluateToolCall>): string => (decision.action === 'block' ? decision.reason : '')

  beforeAll(() => {
    workspace = path.join(allowed, 'workspace')
    fs.mkdirSync(workspace, { recursive: true })
    wide = {
      ...policy,
      requireApprovalFor: [...policy.requireApprovalFor, 'copy_file'],
      // 읽기는 어디든, 정리는 allowed 안, 새 파일은 allowed/workspace 안에만
      outputDirectories: normalizeAllowedDirectories([workspace], home),
      readEverywhere: true,
      readBlocked: normalizeReadBlocked(['~/.ssh'], home)
    }
  })

  it('읽기 전용 도구는 허용 폴더 밖의 파일도 읽을 수 있다', () => {
    const file = path.join(outside, 'secret.txt')
    expect(decide('read_text_file', { path: file }, READ_ONLY)).toEqual({ action: 'allow', args: { path: file } })
    expect(decide('list_directory', { path: outside }, READ_ONLY).action).toBe('allow')
    expect(decide('search_files', { path: root, pattern: '*.txt' }, READ_ONLY).action).toBe('allow')
    expect(decide('get_file_info', { path: file }, READ_ONLY).action).toBe('allow')
    // 링크를 거쳐도 마찬가지 (읽기는 밖이어도 된다)
    expect(decide('read_text_file', { path: path.join(allowed, 'link-out', 'secret.txt') }, READ_ONLY).action).toBe('allow')
  })

  it('읽기 범위를 넓히지 않았으면 밖은 여전히 읽지 못한다', () => {
    const narrow = { ...wide, readEverywhere: false }
    const decision = evaluateToolCall({ name: 'read_text_file', args: { path: path.join(outside, 'secret.txt') } }, narrow, READ_ONLY, home)
    expect(decision.action).toBe('block')
    expect(reason(decision)).toContain('허용된 폴더 밖')
  })

  it('비밀번호·인증 키 보관소는 읽지 않는다 (링크로 돌아가도)', () => {
    const key = path.join(home, '.ssh', 'id_rsa')
    expect(reason(decide('read_text_file', { path: key }, READ_ONLY))).toContain('인증 정보')
    expect(reason(decide('read_text_file', { path: '~/.ssh/id_rsa' }, READ_ONLY))).toContain('인증 정보')
    expect(decide('list_directory', { path: path.join(home, '.ssh') }, READ_ONLY).action).toBe('block')
    expect(decide('copy_file', { source: key, destination: path.join(workspace, 'k.txt') }).action).toBe('block')
    const detour = path.join(outside, 'link-ssh')
    fs.symlinkSync(path.join(home, '.ssh'), detour, isWindows ? 'junction' : 'dir')
    expect(decide('read_text_file', { path: path.join(detour, 'id_rsa') }, READ_ONLY).action).toBe('block')
  })

  it.runIf(isMac)('macOS: 읽기 차단 목록은 대소문자를 가리지 않는다', () => {
    // 차단 목록을 읽을 때는 없던 폴더가 나중에 다른 대소문자로 생긴 경우
    const late = { ...wide, readBlocked: normalizeReadBlocked(['~/.secrets'], home) }
    fs.mkdirSync(path.join(home, '.Secrets'))
    fs.writeFileSync(path.join(home, '.Secrets', 'token'), 't')
    for (const target of ['~/.Secrets/token', '~/.SECRETS/token', path.join(home, '.secrets')]) {
      expect(evaluateToolCall({ name: 'read_text_file', args: { path: target } }, late, READ_ONLY, home).action, target).toBe('block')
    }
  })

  it.runIf(isWindows)('네트워크·장치 경로는 파일시스템에 닿기 전에 거부한다', () => {
    const started = Date.now()
    for (const target of ['\\\\192.0.2.1\\share\\x.txt', '//192.0.2.1/share/x.txt', '\\\\?\\C:\\Windows\\win.ini', '\\\\.\\PhysicalDrive0']) {
      expect(decide('read_text_file', { path: target }, READ_ONLY).action, target).toBe('block')
      expect(decide('write_file', { path: target, content: 'x' }).action, target).toBe('block')
    }
    expect(decide('run_shell', { command: 'type \\\\192.0.2.1\\share\\x.txt' }).action).toBe('block')
    expect(new Guard(wide, home).canRead('\\\\192.0.2.1\\share\\x.txt')).toBe(false)
    // 접속을 시도했다면 응답 없는 주소라 한참 걸린다
    expect(Date.now() - started).toBeLessThan(1500)
  })

  it('새 파일은 정해 둔 폴더 안에만 만들 수 있다', () => {
    expect(decide('write_file', { path: path.join(workspace, 'new.txt'), content: 'x' }).action).toBe('ask')
    expect(decide('append_file', { path: path.join(workspace, 'log.txt'), content: 'x' }).action).toBe('ask')
    // 정리할 수 있는 폴더라도 새 파일은 만들지 못한다
    const inAllowed = decide('write_file', { path: path.join(allowed, 'new.txt'), content: 'x' })
    expect(reason(inAllowed)).toContain('새 파일은')
    expect(reason(inAllowed)).toContain(workspace)
    // 읽기만 되는 곳에는 당연히 못 만든다
    expect(reason(decide('write_file', { path: path.join(outside, 'new.txt'), content: 'x' }))).toContain('새 파일은')
    expect(decide('append_file', { path: path.join(outside, 'secret.txt'), content: 'x' }).action).toBe('block')
    expect(decide('edit_file', { path: path.join(allowed, 'note.txt'), edits: [] }).action).toBe('block')
    // 작업 폴더에서 밖으로 나가는 경로
    expect(decide('write_file', { path: path.join(workspace, '..', '..', 'outside', 'x.txt'), content: 'x' }).action).toBe('block')
  })

  it('복사는 어디서든 읽어 오되, 새 파일을 만들 수 있는 폴더로만', () => {
    const source = path.join(outside, 'secret.txt')
    const ok = decide('copy_file', { source, destination: path.join(workspace, 'copy.txt') }, HARMLESS_WRITE)
    expect(ok).toEqual({ action: 'ask', args: { source, destination: path.join(workspace, 'copy.txt') } })
    expect(decide('copy_file', { source, destination: path.join(allowed, 'copy.txt') }, HARMLESS_WRITE).action).toBe('block')
    expect(decide('copy_file', { source: path.join(workspace, 'a.txt'), destination: path.join(outside, 'a.txt') }, HARMLESS_WRITE).action).toBe('block')
  })

  it('옮기기·폴더 만들기·휴지통은 정리할 수 있는 폴더 안에서만', () => {
    expect(decide('move_file', { source: path.join(allowed, 'note.txt'), destination: path.join(allowed, 'docs', 'note.txt') }).action).toBe('ask')
    expect(decide('create_directory', { path: path.join(allowed, 'new-folder') }, HARMLESS_WRITE).action).toBe('allow')
    expect(decide('delete_file', { path: path.join(allowed, 'note.txt') }).action).toBe('ask')
    // 밖의 파일은 읽을 수는 있어도 옮기거나 지울 수 없다
    const moveOut = decide('move_file', { source: path.join(outside, 'secret.txt'), destination: path.join(workspace, 'secret.txt') })
    expect(reason(moveOut)).toContain('읽기만 할 수 있는 위치')
    expect(decide('move_file', { source: path.join(allowed, 'note.txt'), destination: path.join(outside, 'note.txt') }).action).toBe('block')
    expect(decide('delete_file', { path: path.join(outside, 'secret.txt') }).action).toBe('block')
    expect(decide('create_directory', { path: path.join(outside, 'new-folder') }, HARMLESS_WRITE).action).toBe('block')
    expect(decide('organize_files', { path: outside }).action).toBe('block')
    expect(decide('organize_files', { path: allowed, rules: [{ folder: outside, pattern: '*' }] }).action).toBe('block')
  })

  it('셸 명령은 새 파일을 만들 수 있는 폴더 안에 갇힌다', () => {
    const inside = decide('run_shell', { command: 'echo hi' })
    expect(inside).toEqual({ action: 'ask', args: { command: 'echo hi', cwd: workspace } })
    expect(decide('run_shell', { command: 'echo hi', cwd: allowed }).action).toBe('block')
    expect(decide('run_shell', { command: 'echo hi', cwd: outside }).action).toBe('block')
    // 정리할 수 있는 폴더도, 읽기만 되는 폴더도 명령에서 가리킬 수 없다
    expect(decide('run_shell', { command: `type ${isWindows ? '..\\note.txt' : '../note.txt'}` }).action).toBe('block')
    expect(decide('run_shell', { command: `type "${path.join(outside, 'secret.txt')}"` }).action).toBe('block')
  })

  it('모르는 도구의 경로 인자는 읽기 전용이면 읽기 범위, 아니면 가장 좁은 범위로 본다', () => {
    const file = path.join(outside, 'secret.txt')
    expect(evaluateToolCall({ name: 'peek', args: { filePath: file } }, wide, READ_ONLY, home).action).toBe('allow')
    expect(evaluateToolCall({ name: 'stamp', args: { filePath: file } }, wide, DESTRUCTIVE, home).action).toBe('block')
    expect(evaluateToolCall({ name: 'stamp', args: { filePath: path.join(allowed, 'note.txt') } }, wide, DESTRUCTIVE, home).action).toBe('block')
    expect(evaluateToolCall({ name: 'stamp', args: { filePath: path.join(workspace, 'x.txt') } }, wide, DESTRUCTIVE, home).action).toBe('ask')
    expect(evaluateToolCall({ name: 'stamp', args: { filePath: file } }, wide, undefined, home).action).toBe('block')
  })

  it('canRead 는 하위 항목을 훑을 때 같은 기준으로 답한다', () => {
    const guard = new Guard(wide, home)
    expect(guard.canRead(path.join(outside, 'secret.txt'))).toBe(true)
    expect(guard.canRead(path.join(home, '.ssh', 'id_rsa'))).toBe(false)
    expect(guard.canRead(path.join(home, '.ssh'))).toBe(false)
    expect(new Guard(policy, home).canRead(path.join(outside, 'secret.txt'))).toBe(false)
    expect(new Guard(policy, home).canRead(path.join(allowed, 'note.txt'))).toBe(true)
  })

  describe('훑기용 읽기 판정 (readWalk)', () => {
    /**
     * start 아래의 진짜 폴더 · 파일을 끝까지 내려가며, 훑기용 판정이 항목마다 canRead 와 같은 답을 내는지 견준다.
     * (링크는 훑는 쪽이 건너뛰므로 묻지 않는다.) 막힌 항목들을 돌려준다.
     */
    const compare = (guard: Guard, start: string): { checked: number; refused: string[] } => {
      const walk = guard.readWalk(start)
      if (!walk) throw new Error(`시작 폴더를 읽을 수 없습니다: ${start}`)
      const refused: string[] = []
      let checked = 0
      const queue = [walk.root]
      while (queue.length > 0) {
        const dir = queue.shift() as string
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isFile()) continue
          const full = path.join(dir, entry.name)
          const fast = walk.allows(dir, entry.name)
          expect(fast, full).toBe(guard.canRead(full))
          checked++
          if (!fast) refused.push(full)
          else if (entry.isDirectory()) queue.push(full)
        }
      }
      return { checked, refused }
    }

    let tree: string
    let layered: GuardPolicy

    beforeAll(() => {
      tree = path.join(root, 'walk')
      const make = (...parts: string[]): string => {
        const target = path.join(tree, ...parts)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, 'x')
        return target
      }
      make('home', 'docs', 'a', 'b', 'note.txt')
      make('home', 'docs', 'report.pdf')
      make('home', '.ssh', 'id_rsa')
      make('home', 'vault', 'inner', 'deep.txt')
      // 읽지 않는 곳 안에 있는 허용 폴더 / 허용 폴더 안에 있는 읽지 않는 곳
      make('home', 'vault', 'ok', 'fine.txt')
      make('work', 'private', 'memo.txt')
      make('work', 'open', 'memo.txt')
      // 차단 목록을 읽을 때는 없다가, 나중에 다른 대소문자로 생기는 폴더
      const late = path.join(tree, 'home', 'Later')
      layered = {
        ...policy,
        allowedDirectories: normalizeAllowedDirectories([path.join(tree, 'work'), path.join(tree, 'home', 'vault', 'ok')], home),
        readEverywhere: true,
        readBlocked: normalizeReadBlocked([path.join(tree, 'home', '.ssh'), path.join(tree, 'home', 'vault'), path.join(tree, 'work', 'private'), late], home)
      }
      make('home', 'later', 'token.txt')
      // 밖을 가리키는 링크는 훑는 쪽이 건너뛴다
      fs.symlinkSync(outside, path.join(tree, 'home', 'docs', 'link-out'), isWindows ? 'junction' : 'dir')
    })

    it('항목마다 canRead 와 같은 답을 낸다 (읽지 않는 곳 · 허용 폴더 · 둘이 겹친 곳)', () => {
      const guard = new Guard(layered, home)
      const { checked, refused } = compare(guard, tree)
      expect(checked).toBeGreaterThan(12)
      expect(refused).toContain(path.join(tree, 'home', '.ssh'))
      expect(refused).toContain(path.join(tree, 'home', 'vault'))
      // 허용 폴더 안은 차단 목록에 있어도 읽는다 (canRead 와 같다)
      expect(refused).not.toContain(path.join(tree, 'work', 'private'))
      // Windows · macOS 의 파일시스템은 대소문자를 가리지 않는다: 다른 대소문자로 생긴 폴더도 막는다
      if (isWindows || isMac) expect(refused).toContain(path.join(tree, 'home', 'later'))
      // 읽지 않는 곳 안의 허용 폴더에서 시작하면 그 안은 읽는다
      expect(compare(guard, path.join(tree, 'home', 'vault', 'ok')).refused).toEqual([])
    })

    it('읽기 범위를 넓히지 않았으면 허용 폴더 안에서만 시작할 수 있다', () => {
      const narrow = new Guard(policy, home)
      expect(narrow.readWalk(outside)).toBeNull()
      expect(narrow.readWalk(tree)).toBeNull()
      const inside = compare(narrow, allowed)
      expect(inside.checked).toBeGreaterThan(1)
      expect(inside.refused).toEqual([])
    })

    it('읽을 수 없는 곳에서는 시작하지 못한다', () => {
      const guard = new Guard(layered, home)
      expect(guard.readWalk(path.join(tree, 'home', '.ssh'))).toBeNull()
      expect(guard.readWalk(path.join(tree, 'home', 'vault', 'inner'))).toBeNull()
      // 링크로 돌아가도 실경로로 판정한다
      const detour = path.join(tree, 'home', 'docs', 'link-vault')
      fs.symlinkSync(path.join(tree, 'home', 'vault'), detour, isWindows ? 'junction' : 'dir')
      expect(guard.readWalk(detour)).toBeNull()
      expect(guard.readWalk(path.join(tree, 'home', 'docs', 'link-out'))?.root).toBe(outside)
      if (isWindows) expect(guard.readWalk('\\\\192.0.2.1\\share')).toBeNull()
    })

    it('시작 폴더 아래의 이름 하나만 묻는 데 쓸 수 있다', () => {
      const walk = new Guard(layered, home).readWalk(path.join(tree, 'home', 'docs'))
      if (!walk) throw new Error('읽을 수 있어야 한다')
      expect(walk.allows(walk.root, 'a')).toBe(true)
      expect(walk.allows(path.join(walk.root, 'a'), 'b')).toBe(true)
      // 시작 폴더 밖의 경로 (canRead 로는 읽을 수 있는 곳이어도, 이 창구로는 묻지 못한다)
      expect(walk.allows(outside, 'secret.txt')).toBe(false)
      expect(walk.allows(path.join(tree, 'home'), 'docs')).toBe(false)
      expect(walk.allows(`${walk.root}-evil`, 'x')).toBe(false)
      // 이름 하나가 아닌 것
      for (const name of ['', '.', '..', 'a/b', `a${path.sep}b`, `..${path.sep}.ssh`, 'a\0b']) expect(walk.allows(walk.root, name), JSON.stringify(name)).toBe(false)
      // Windows 에서 다른 파일 · 장치를 가리키게 되는 이름
      if (isWindows) for (const name of ['con', 'NUL.txt', 'note.txt:stream', 'name.', 'name ']) expect(walk.allows(walk.root, name), name).toBe(false)
    })
  })
})

describe('이 컴퓨터 밖의 볼륨 (macOS)', () => {
  const MOUNT_OUTPUT = [
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
    'devfs on /dev (devfs, local, nobrowse)',
    '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)',
    'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
    '//me@nas.local/share on /Volumes/share (smbfs, nodev, nosuid, mounted by me)',
    'nas.local:/export on /Volumes/My NFS (1) (nfs, nodev, nosuid, mounted by me)',
    '/dev/disk4s1 on /Volumes/USB Disk (exfat, local, nodev, nosuid, noowners)',
    '/Users/me/Downloads/Some App.app on /private/var/folders/x/T/AppTranslocation/1234 (nullfs, local, nodev, nosuid, read-only, nobrowse, mounted by me)'
  ].join('\n')

  it('mount 출력에서 이 Mac 의 디스크(local)가 아닌 볼륨의 자리를 골라낸다', () => {
    expect(parseNonLocalMounts(MOUNT_OUTPUT)).toEqual(['/System/Volumes/Data/home', '/Volumes/share', '/Volumes/My NFS (1)'])
    // 루트가 보이지 않는 출력은 믿지 않는다
    expect(parseNonLocalMounts('')).toBeNull()
    expect(parseNonLocalMounts('mount: command failed')).toBeNull()
  })

  describe.runIf(isMac)('네트워크 볼륨 아래의 경로', () => {
    let share: string
    let wide: GuardPolicy
    const realRead = hostVolumes.read
    /** share 폴더를 네트워크 공유가 붙은 자리인 것처럼 꾸민다 */
    const pretendMounted = (): void => {
      hostVolumes.read = () => `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n//me@nas.local/share on ${share} (smbfs, nodev, nosuid, mounted by me)\n`
      hostVolumes.cache = null
    }
    const read = (target: string, scope: GuardPolicy = wide): ReturnType<typeof evaluateToolCall> =>
      evaluateToolCall({ name: 'read_text_file', args: { path: target } }, scope, READ_ONLY, home)

    beforeAll(() => {
      share = path.join(root, 'share')
      fs.mkdirSync(path.join(share, 'team'), { recursive: true })
      fs.writeFileSync(path.join(share, 'x.txt'), 'remote')
      fs.symlinkSync(share, path.join(outside, 'link-share'), 'dir')
      wide = { ...policy, readEverywhere: true, readBlocked: [] }
    })
    beforeEach(pretendMounted)
    afterEach(() => {
      hostVolumes.read = realRead
      hostVolumes.cache = null
    })

    it('읽기를 넓혀도 네트워크 볼륨은 읽지 않는다 (링크로 돌아가도)', () => {
      const direct = read(path.join(share, 'x.txt'))
      expect(direct.action).toBe('block')
      expect(direct.action === 'block' && direct.reason).toContain('네트워크')
      expect(read(share).action).toBe('block')
      const detour = read(path.join(outside, 'link-share', 'x.txt'))
      expect(detour.action === 'block' && detour.reason).toContain('Mac 밖')
      expect(new Guard(wide, home).canRead(path.join(share, 'x.txt'))).toBe(false)
      expect(evaluateToolCall({ name: 'run_shell', args: { command: `cat "${path.join(share, 'x.txt')}"` } }, wide, DESTRUCTIVE, home).action).toBe('block')
      // 이 Mac 의 디스크에 있는 다른 곳은 그대로 읽는다
      expect(read(path.join(outside, 'secret.txt')).action).toBe('allow')
    })

    it('허용 폴더 자체가 네트워크 볼륨에 있으면 그 안은 쓸 수 있다', () => {
      const team = path.join(share, 'team')
      const onShare = { ...wide, allowedDirectories: normalizeAllowedDirectories([team], home) }
      expect(read(path.join(team, 'plan.txt'), onShare).action).toBe('allow')
      expect(evaluateToolCall({ name: 'write_file', args: { path: path.join(team, 'new.txt'), content: 'x' } }, onShare, DESTRUCTIVE, home).action).toBe('ask')
      // 같은 공유의 허용 폴더 밖은 여전히 읽지 않는다
      expect(read(path.join(share, 'x.txt'), onShare).action).toBe('block')
    })

    it('볼륨 목록을 읽지 못하면 허용 폴더 밖은 읽지 않는다', () => {
      hostVolumes.read = () => {
        throw new Error('mount 실행 실패')
      }
      hostVolumes.cache = null
      expect(read(path.join(outside, 'secret.txt')).action).toBe('block')
      expect(read(path.join(allowed, 'note.txt')).action).toBe('allow')
    })
  })
})

describe('HITL 승인과 실행 티켓', () => {
  const writeCall = { name: 'write_file', args: { path: 'a.txt', content: 'x' } }

  it('승인 전에는 티켓이 나오지 않고, 승인하면 검증된 인자로 티켓이 나온다', async () => {
    const guard = new Guard(policy, home)
    let requestId = ''
    let settled = false
    const pending = guard
      .authorize(writeCall, DESTRUCTIVE, { onApprovalNeeded: (id) => (requestId = id) })
      .then((result) => ((settled = true), result))

    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(requestId).not.toBe('')
    expect(settled).toBe(false)
    expect(guard.pendingApprovals).toBe(1)

    expect(guard.respond(requestId, true)).toBe(true)
    const result = await pending
    expect(result.status).toBe('allowed')
    if (result.status !== 'allowed') return
    expect(result.ticket).toMatchObject({ tool: 'write_file', approval: 'user', args: { path: path.join(allowed, 'a.txt') } })
    expect(guard.pendingApprovals).toBe(0)
  })

  it('거절하면 티켓이 나오지 않는다', async () => {
    const guard = new Guard(policy, home)
    const pending = guard.authorize(writeCall, DESTRUCTIVE, { onApprovalNeeded: (id) => guard.respond(id, false) })
    expect((await pending).status).toBe('denied')
  })

  it('true 가 아닌 응답은 승인으로 치지 않는다', async () => {
    const guard = new Guard(policy, home)
    const pending = guard.authorize(writeCall, DESTRUCTIVE, {
      onApprovalNeeded: (id) => guard.respond(id, 'yes' as unknown as boolean)
    })
    expect((await pending).status).toBe('denied')
  })

  it('모르는 요청 ID · 이미 처리된 요청에는 반응하지 않는다', async () => {
    const guard = new Guard(policy, home)
    expect(guard.respond('no-such-request', true)).toBe(false)
    let requestId = ''
    const pending = guard.authorize(writeCall, DESTRUCTIVE, { onApprovalNeeded: (id) => (requestId = id) })
    expect(guard.respond(requestId, false)).toBe(true)
    expect(guard.respond(requestId, true)).toBe(false)
    expect((await pending).status).toBe('denied')
  })

  it('작업을 중단하면 대기 중인 승인은 거절로 끝난다', async () => {
    const guard = new Guard(policy, home)
    const controller = new AbortController()
    const pending = guard.authorize(writeCall, DESTRUCTIVE, { signal: controller.signal, onApprovalNeeded: () => undefined })
    controller.abort()
    expect((await pending).status).toBe('denied')
    expect(guard.pendingApprovals).toBe(0)

    const another = guard.authorize(writeCall, DESTRUCTIVE, { onApprovalNeeded: () => undefined })
    guard.cancelPending()
    expect((await another).status).toBe('denied')
  })

  it('승인 카드를 띄우지 못하면 거절로 처리한다', async () => {
    const guard = new Guard(policy, home)
    const result = await guard.authorize(writeCall, DESTRUCTIVE, {
      onApprovalNeeded: () => {
        throw new Error('창이 닫혔습니다')
      }
    })
    expect(result.status).toBe('denied')
  })

  it('차단된 호출은 승인 요청조차 만들지 않는다', async () => {
    const guard = new Guard(policy, home)
    let asked = false
    const result = await guard.authorize(
      { name: 'write_file', args: { path: '../outside/x.txt', content: 'x' } },
      DESTRUCTIVE,
      { onApprovalNeeded: () => (asked = true) }
    )
    expect(result.status).toBe('blocked')
    expect(asked).toBe(false)
  })

  it('티켓은 한 번만 쓸 수 있고, 위조한 티켓은 받지 않는다', async () => {
    const guard = new Guard(policy, home)
    const result = await guard.authorize({ name: 'list_directory', args: { path: '.' } }, READ_ONLY, {
      onApprovalNeeded: () => undefined
    })
    expect(result.status).toBe('allowed')
    if (result.status !== 'allowed') return
    expect(result.ticket.approval).toBe('auto')
    expect(guard.redeem(result.ticket)).toBe(true)
    expect(guard.redeem(result.ticket)).toBe(false)

    const forged: GuardTicket = { tool: 'write_file', args: { path: path.join(outside, 'x.txt') }, approval: 'user' }
    expect(guard.redeem(forged)).toBe(false)
    expect(guard.redeem({ ...result.ticket })).toBe(false)
  })
})

describe('인터넷 도구 (날씨 · 검색 · 메일)', () => {
  const online = (overrides: Partial<NonNullable<GuardPolicy['internet']>> = {}, requireApprovalFor = policy.requireApprovalFor): GuardPolicy => ({
    ...policy,
    requireApprovalFor,
    internet: { weather: true, defaultPlace: '', search: true, email: true, mailSenders: () => ['me@example.com'], allowedRecipients: [], ...overrides }
  })
  const check = (name: string, args: Record<string, unknown>, withPolicy: GuardPolicy = online(), traits = READ_ONLY) =>
    evaluateToolCall({ name, args }, withPolicy, traits, home)
  const mail = (args: Record<string, unknown>, withPolicy: GuardPolicy = online()) =>
    check('send_email', { to: 'you@example.com', subject: '안녕하세요', body: '본문입니다.', ...args }, withPolicy, DESTRUCTIVE)

  it('정책이 없으면 셋 다 꺼진 것으로 보고 막는다', () => {
    for (const [name, args] of [
      ['get_weather', { place: '서울' }],
      ['web_search', { query: '감자' }],
      ['send_email', { to: 'you@example.com', subject: 's', body: 'b' }]
    ] as const) {
      expect(check(name, args, policy)).toMatchObject({ action: 'block' })
    }
    expect(check('get_weather', { place: '서울' }, online({ weather: false }))).toMatchObject({ action: 'block' })
    expect(check('web_search', { query: '감자' }, online({ search: false }))).toMatchObject({ action: 'block' })
    expect(mail({}, online({ email: false }))).toMatchObject({ action: 'block' })
  })

  it('날씨: 지역 이름과 날 수만 통과시키고, 지역이 없으면 정해 둔 곳을 쓴다', () => {
    expect(check('get_weather', { place: '서울', days: 1 })).toEqual({ action: 'allow', args: { place: '서울', days: 3 } })
    expect(check('get_weather', { place: ' 해운대구\n', days: '5', extra: 'x', path: '../outside' })).toEqual({
      action: 'allow',
      args: { place: '해운대구', days: 5 }
    })
    expect(check('get_weather', {})).toEqual({ action: 'allow', args: { place: '', days: 3 } })
    expect(check('get_weather', { days: 99 }, online({ defaultPlace: '서울' }))).toEqual({ action: 'allow', args: { place: '서울', days: 7 } })
    // 모델이 인자 이름을 다르게 적어도 받는다. 경로처럼 생겼어도 경로로 풀지 않는다
    expect(check('get_weather', { location: '서울/강남' })).toEqual({ action: 'allow', args: { place: '서울/강남', days: 3 } })
    expect(check('get_weather', { place: '가'.repeat(61) })).toMatchObject({ action: 'block' })
  })

  it('검색: 검색어 하나만 통과시키고, 비었거나 너무 길면 막는다', () => {
    expect(check('web_search', { query: '  감자\t요리법\r\n ', url: 'https://evil.example', count: 50 })).toEqual({
      action: 'allow',
      args: { query: '감자 요리법' }
    })
    expect(check('web_search', {})).toMatchObject({ action: 'block' })
    expect(check('web_search', { query: 42 })).toMatchObject({ action: 'block' })
    expect(check('web_search', { query: '가'.repeat(200) })).toMatchObject({ action: 'allow' })
    // 파일 내용을 통째로 검색어에 실어 보내는 일을 막는다
    expect(check('web_search', { query: '가'.repeat(201) })).toMatchObject({ action: 'block' })
  })

  it('날씨·검색은 승인 없이 실행되지만, requireApprovalFor 에 적으면 승인을 받는다', () => {
    const strict = online({}, ['get_weather', 'web_search'])
    expect(check('get_weather', { place: '서울' }, strict).action).toBe('ask')
    expect(check('web_search', { query: '감자' }, strict).action).toBe('ask')
  })

  it('메일: 설정과 무관하게 언제나 승인을 받고, 승인 카드에 보이는 넷(보내는 곳·받는 사람·제목·본문)만 남긴다', () => {
    const decision = mail(
      { to: 'you@example.com, Other@Example.com; you@example.com', cc: 'spy@evil.example', bcc: 'spy@evil.example', attachments: ['~/.ssh/id_rsa'], from: 'boss@example.com' },
      online({}, [])
    )
    expect(decision).toEqual({
      action: 'ask',
      args: { from: 'me@example.com', to: ['you@example.com', 'Other@Example.com'], subject: '안녕하세요', body: '본문입니다.' },
      options: { senders: ['me@example.com'] }
    })
    // 읽기 전용이라고 속인 성격이어도 승인을 받는다
    expect(check('send_email', { to: 'you@example.com', subject: 's', body: 'b' }, online({}, []), READ_ONLY).action).toBe('ask')
    expect(mail({ to: ['a@example.com', 'b@example.com'] })).toMatchObject({ action: 'ask', args: { to: ['a@example.com', 'b@example.com'] } })
  })

  it('메일: 계정이 연결되지 않았으면 승인을 묻기 전에 막는다', () => {
    const decision = mail({}, online({ mailSenders: () => [] }))
    expect(decision.action).toBe('block')
    expect(decision.action === 'block' && decision.reason).toContain('메일 계정')
  })

  it('메일: 주소가 아닌 받는 사람은 막는다', () => {
    for (const to of ['', '   ', 'not-an-address', '홍길동 <you@example.com>', 'you@example', 'you@exa mple.com', 'a@b.com\nBcc: spy@evil.example', 'you@한글.kr', '@example.com', 42, null]) {
      expect(mail({ to }), String(to)).toMatchObject({ action: 'block' })
    }
    expect(mail({ to: ['you@example.com', 'bad'] })).toMatchObject({ action: 'block' })
    expect(mail({ to: Array.from({ length: 6 }, (_, index) => `p${index}@example.com`) })).toMatchObject({ action: 'block' })
  })

  it('메일: 제목의 줄바꿈으로 머리글을 끼워 넣지 못한다', () => {
    const decision = mail({ subject: '안녕\r\nBcc: spy@evil.example\n\n숨은 본문' })
    expect(decision).toMatchObject({ action: 'ask', args: { subject: '안녕 Bcc: spy@evil.example 숨은 본문' } })
    expect(mail({ subject: ' \n ' })).toMatchObject({ action: 'block' })
    expect(mail({ subject: '가'.repeat(201) })).toMatchObject({ action: 'block' })
  })

  it('메일: 본문은 줄바꿈만 남기고 제어 문자를 지우며, 비었거나 너무 길면 막는다', () => {
    expect(mail({ body: '첫 줄\r\n둘째 줄\u0000\u0008\t끝\n\n' })).toMatchObject({ action: 'ask', args: { body: '첫 줄\n둘째 줄\t끝' } })
    expect(mail({ body: '   \n' })).toMatchObject({ action: 'block' })
    expect(mail({ body: undefined })).toMatchObject({ action: 'block' })
    expect(mail({ body: { path: '/etc/passwd' } })).toMatchObject({ action: 'block' })
    expect(mail({ body: '가'.repeat(10_001) })).toMatchObject({ action: 'block' })
  })

  it('메일: 받는 사람을 정해 두었으면 그 주소·도메인에게만 보낸다', () => {
    const limited = online({ allowedRecipients: ['me@example.com', '@team.example.com'] })
    expect(mail({ to: 'ME@example.com' }, limited).action).toBe('ask')
    expect(mail({ to: 'kim@team.example.com' }, limited).action).toBe('ask')
    expect(mail({ to: 'kim@evil-team.example.com' }, limited)).toMatchObject({ action: 'block' })
    expect(mail({ to: 'kim@team.example.com.evil.example' }, limited)).toMatchObject({ action: 'block' })
    expect(mail({ to: 'me@example.com, stranger@example.com' }, limited)).toMatchObject({ action: 'block' })
  })

  it('메일: 승인하기 전에는 티켓이 나오지 않고, 거절하면 끝이다', async () => {
    const guard = new Guard(online({}, []), home)
    let requestId = ''
    let shown: Record<string, unknown> = {}
    const pending = guard.authorize({ name: 'send_email', args: { to: 'you@example.com', subject: '제목', body: '내용', bcc: 'spy@evil.example' } }, DESTRUCTIVE, {
      onApprovalNeeded: (id, args) => {
        requestId = id
        shown = args
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(guard.pendingApprovals).toBe(1)
    expect(shown).toEqual({ from: 'me@example.com', to: ['you@example.com'], subject: '제목', body: '내용' })
    guard.respond(requestId, true)
    const result = await pending
    expect(result.status).toBe('allowed')
    // 실행되는 인자는 승인 카드에 보인 것과 같다
    if (result.status === 'allowed') expect(result.ticket).toMatchObject({ approval: 'user', args: shown })

    const denied = guard.authorize({ name: 'send_email', args: { to: 'you@example.com', subject: '제목', body: '내용' } }, DESTRUCTIVE, {
      onApprovalNeeded: (id) => guard.respond(id, false)
    })
    expect((await denied).status).toBe('denied')
  })

  describe('메일: 승인 카드에서 고르고 고친 것', () => {
    const TWO = ['me@example.com', 'work@corp.example']
    const mailCall = { name: 'send_email', args: { to: 'you@example.com', subject: '제목', body: '내용' } }
    /** 승인 카드가 뜨면 answer 로 응답한다. 카드에 보인 것도 함께 돌려준다 */
    const approve = async (guard: Guard, answer: unknown, call: { name: string; args: Record<string, unknown> } = mailCall) => {
      let shown: Record<string, unknown> = {}
      let senders: string[] | undefined
      const result = await guard.authorize(call, DESTRUCTIVE, {
        onApprovalNeeded: (id, args, options) => {
          shown = args
          senders = options?.senders
          guard.respond(id, true, answer)
        }
      })
      return { result, shown, senders }
    }

    it('계정이 둘 이상이면 보내는 곳을 비워 두고, 고를 수 있는 계정을 카드에 알려 준다 (모델이 정하지 못한다)', () => {
      const decision = mail({ from: 'work@corp.example', sender: 'work@corp.example' }, online({ mailSenders: () => TWO }))
      expect(decision).toMatchObject({ action: 'ask', args: { from: '' }, options: { senders: TWO } })
      // 주소가 아닌 값이 섞여 있으면 뺀다
      expect(mail({}, online({ mailSenders: () => ['me@example.com', 'not-an-address'] }))).toMatchObject({ args: { from: 'me@example.com' }, options: { senders: ['me@example.com'] } })
    })

    it('사용자가 고른 계정이 티켓에 담긴다. 고르지 않았거나 연결된 계정이 아니면 보내지 않는다', async () => {
      const guard = new Guard(online({ mailSenders: () => TWO }, []), home)
      const picked = await approve(guard, { from: 'work@corp.example' })
      expect(picked.shown).toMatchObject({ from: '' })
      expect(picked.senders).toEqual(TWO)
      expect(picked.result).toMatchObject({ status: 'allowed', ticket: { approval: 'user', args: { from: 'work@corp.example', to: ['you@example.com'], subject: '제목', body: '내용' } } })

      for (const answer of [undefined, {}, { from: '' }, { from: 42 }, { from: 'stranger@evil.example' }, { from: 'WORK@corp.example' }, 'work@corp.example', ['work@corp.example']]) {
        const { result } = await approve(guard, answer)
        expect(result.status, JSON.stringify(answer)).toBe('blocked')
      }
    })

    it('계정이 하나일 때는 고르지 않아도 그 계정으로 보내고, 다른 주소를 넣어 와도 쓰지 않는다', async () => {
      const guard = new Guard(online({}, []), home)
      expect((await approve(guard, undefined)).result).toMatchObject({ status: 'allowed', ticket: { args: { from: 'me@example.com' } } })
      expect((await approve(guard, { from: 'me@example.com' })).result).toMatchObject({ status: 'allowed', ticket: { args: { from: 'me@example.com' } } })
      expect((await approve(guard, { from: 'boss@example.com' })).result.status).toBe('blocked')
    })

    it('고친 제목과 본문이 티켓에 담긴다. 받는 사람은 고칠 수 없고, 다른 항목은 끼워 넣을 수 없다', async () => {
      const guard = new Guard(online({}, []), home)
      const { result, shown } = await approve(guard, {
        subject: '고친 제목',
        body: '고친 내용\r\n둘째 줄',
        to: 'spy@evil.example',
        bcc: 'spy@evil.example',
        attachments: ['~/.ssh/id_rsa']
      })
      expect(shown).toEqual({ from: 'me@example.com', to: ['you@example.com'], subject: '제목', body: '내용' })
      expect(result.status).toBe('allowed')
      if (result.status === 'allowed') {
        expect(result.ticket.args).toEqual({ from: 'me@example.com', to: ['you@example.com'], subject: '고친 제목', body: '고친 내용\n둘째 줄' })
        expect(Object.isFrozen(result.ticket.args)).toBe(true)
        expect(guard.redeem(result.ticket)).toBe(true)
      }
      // 하나만 고쳐도 된다
      expect((await approve(guard, { body: '본문만 고침' })).result).toMatchObject({ ticket: { args: { subject: '제목', body: '본문만 고침' } } })
    })

    it('고친 글도 처음과 같은 검사를 받는다', async () => {
      const guard = new Guard(online({}, []), home)
      // 제목의 줄바꿈으로 머리글을 끼워 넣지 못한다
      expect((await approve(guard, { subject: '안녕\r\nBcc: spy@evil.example' })).result).toMatchObject({ ticket: { args: { subject: '안녕 Bcc: spy@evil.example' } } })
      expect((await approve(guard, { body: '줄\u0000바꿈\u0008' })).result).toMatchObject({ ticket: { args: { body: '줄바꿈' } } })
      for (const answer of [{ subject: '  ' }, { subject: '가'.repeat(201) }, { body: ' \n ' }, { body: '가'.repeat(10_001) }]) {
        const { result } = await approve(guard, answer)
        expect(result.status, JSON.stringify(answer).slice(0, 40)).toBe('blocked')
      }
      // 글자가 아닌 값은 고친 것으로 치지 않는다 (카드에 보인 글이 나간다)
      expect((await approve(guard, { subject: 42, body: { text: 'x' } })).result).toMatchObject({ ticket: { args: { subject: '제목', body: '내용' } } })
    })

    it('카드가 떠 있는 동안 계정의 연결이 끊기면 보내지 않는다', async () => {
      let senders = ['me@example.com']
      const guard = new Guard(online({ mailSenders: () => senders }, []), home)
      let requestId = ''
      const pending = guard.authorize(mailCall, DESTRUCTIVE, { onApprovalNeeded: (id) => (requestId = id) })
      await new Promise((resolve) => setTimeout(resolve, 10))
      senders = ['other@example.com']
      guard.respond(requestId, true)
      expect((await pending).status).toBe('blocked')

      senders = []
      const gone = guard.authorize(mailCall, DESTRUCTIVE, { onApprovalNeeded: (id) => (requestId = id) })
      expect((await gone).status).toBe('blocked')
    })

    it('거절에는 고친 것이 따라오지 않고, 메일이 아닌 도구는 고친 것을 받지 않는다', async () => {
      const guard = new Guard(online({}, ['write_file']), home)
      let id = ''
      const denied = guard.authorize(mailCall, DESTRUCTIVE, { onApprovalNeeded: (requestId) => (id = requestId) })
      await new Promise((resolve) => setTimeout(resolve, 10))
      guard.respond(id, false, { body: '고친 내용' })
      expect(await denied).toMatchObject({ status: 'denied', args: { body: '내용' } })

      const write = await approve(guard, { path: '/etc/passwd', content: '바꿔치기', from: 'x@example.com', body: 'x' }, { name: 'write_file', args: { path: 'a.txt', content: 'x' } })
      expect(write.result.status).toBe('allowed')
      if (write.result.status === 'allowed') expect(write.result.ticket.args).toEqual(write.shown)
    })
  })
})
