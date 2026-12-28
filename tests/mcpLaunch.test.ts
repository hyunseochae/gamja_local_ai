/** MCP 서버를 npx 없이 바로 띄우는 길 (mcpManager.ts 의 directLaunch) */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { directLaunch } from '../src/main/mcpManager'

let cwd: string
const RUNTIME = path.join('C:', 'app', 'electron.exe')

/** cwd/node_modules 에 가짜 패키지를 설치한다 */
function install(name: string, manifest: Record<string, unknown>, files: string[] = ['dist/index.js']): string {
  const root = path.join(cwd, 'node_modules', ...name.split('/'))
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, ...manifest }))
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), '// server')
  }
  return root
}

beforeEach(() => {
  cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-mcp-')))
})
afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true })
})

describe('함께 설치된 MCP 서버는 npx 를 거치지 않고 띄운다', () => {
  it('같은 패키지의 실행 파일을 같은 인자로, Electron 을 Node 로 돌려 띄운다', () => {
    const root = install('@modelcontextprotocol/server-filesystem', { bin: { 'mcp-server-filesystem': 'dist/index.js' } })
    const launch = directLaunch({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', 'C:\\Users\\me\\Downloads', 'C:\\work'] }, cwd, RUNTIME)
    expect(launch).toEqual({
      command: RUNTIME,
      args: [path.join(root, 'dist', 'index.js'), 'C:\\Users\\me\\Downloads', 'C:\\work'],
      env: { ELECTRON_RUN_AS_NODE: '1' }
    })
    // npx.cmd · --yes · 버전 꼬리 · bin 을 글자로 적은 패키지
    expect(directLaunch({ command: 'npx.cmd', args: ['--yes', '@modelcontextprotocol/server-filesystem@2.5.0', 'x'] }, cwd, RUNTIME)?.args).toEqual([path.join(root, 'dist', 'index.js'), 'x'])
    const plain = install('simple-server', { bin: './cli.js' }, ['cli.js'])
    expect(directLaunch({ command: path.join('C:', 'nodejs', 'npx'), args: ['simple-server@latest'] }, cwd, RUNTIME)?.args).toEqual([path.join(plain, 'cli.js')])
  })

  it('그렇게 띄울 수 없으면 설정에 적힌 명령을 그대로 쓴다 (null)', () => {
    install('@modelcontextprotocol/server-filesystem', { bin: { 'mcp-server-filesystem': 'dist/index.js' } })
    const args = ['-y', '@modelcontextprotocol/server-filesystem', 'x']
    // npx 가 아닌 명령
    expect(directLaunch({ command: 'node', args: ['server.js'] }, cwd, RUNTIME)).toBeNull()
    expect(directLaunch({ command: 'uvx', args }, cwd, RUNTIME)).toBeNull()
    // 설치돼 있지 않은 패키지 · 패키지 이름이 없는 명령 · 다른 npx 옵션
    expect(directLaunch({ command: 'npx', args: ['-y', '@someone/not-installed'] }, cwd, RUNTIME)).toBeNull()
    expect(directLaunch({ command: 'npx', args: ['-y'] }, cwd, RUNTIME)).toBeNull()
    expect(directLaunch({ command: 'npx', args: ['-p', 'other', 'tool'] }, cwd, RUNTIME)).toBeNull()
    // 다른 폴더에서는 그 폴더의 node_modules 를 본다
    expect(directLaunch({ command: 'npx', args }, path.join(cwd, 'elsewhere'), RUNTIME)).toBeNull()
  })

  it('실행 파일이 하나로 정해지지 않거나 패키지 밖을 가리키면 띄우지 않는다', () => {
    install('two-bins', { bin: { a: 'a.js', b: 'b.js' } }, ['a.js', 'b.js'])
    install('no-bin', {})
    install('missing-file', { bin: 'nope.js' }, [])
    install('escaping', { bin: '../../outside.js' }, [])
    fs.writeFileSync(path.join(cwd, 'outside.js'), '// not part of the package')
    for (const name of ['two-bins', 'no-bin', 'missing-file', 'escaping']) expect(directLaunch({ command: 'npx', args: ['-y', name] }, cwd, RUNTIME), name).toBeNull()
    // 패키지 이름 자리에 경로를 넣어 다른 곳을 가리키게 할 수 없다
    for (const spec of ['../escaping', '..\\..\\x', 'a/b/c', './local']) expect(directLaunch({ command: 'npx', args: ['-y', spec] }, cwd, RUNTIME), spec).toBeNull()
  })
})
