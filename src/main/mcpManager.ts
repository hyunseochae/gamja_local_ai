/**
 * MCP 서버(stdio) 연결과 도구 호출.
 * 여기서는 "연결과 전달"만 한다. 실행 여부 판단은 guard.ts, 실행 진입점은 tools.ts 다.
 */
import fs from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ALLOWED_DIRECTORIES_TOKEN, type McpServerConfig } from './config'
import { expandHome, type ToolTraits } from './guard'

export interface McpTool {
  server: string
  name: string
  description: string
  inputSchema: Record<string, unknown>
  traits: ToolTraits
}

export interface McpServerStatus {
  name: string
  ok: boolean
  toolCount: number
  error?: string
}

export interface ToolResult {
  text: string
  isError: boolean
}

export interface McpManagerOptions {
  allowedDirectories: string[]
  /** 서버 프로세스의 작업 폴더. 로컬 node_modules 의 서버를 쓰도록 앱 루트를 준다 (오프라인 동작). */
  cwd: string
  home: string
  clientVersion: string
  /**
   * 함께 설치된 서버를 npx 없이 바로 띄울 때 쓸 실행 파일 (Electron 자신 — ELECTRON_RUN_AS_NODE 로 Node 처럼 돈다).
   * 주지 않으면 언제나 설정에 적힌 명령 그대로 띄운다.
   */
  runtime?: string
}

const CONNECT_TIMEOUT_MS = 45_000
const CALL_TIMEOUT_MS = 120_000

export interface ServerLaunch {
  command: string
  args: string[]
  env?: Record<string, string>
}

/**
 * `npx -y <패키지> …` 로 적힌 서버가 이 앱과 함께 설치돼 있으면(cwd 의 node_modules), npx 를 거치지 않고 바로 띄울 명령을 돌려준다.
 * 같은 패키지의 같은 실행 파일을 같은 인자로 띄우는 것이고, npx(npm) 가 뜨는 시간과 그 프로세스들만 빠진다.
 * 실측(Windows): 앱을 켜고 도구가 준비되기까지 5.0초 → npx 를 거치지 않으면 약 2초 줄어든다 (npx 는 cmd → node(npm) → node(서버) 로 뜬다).
 *
 * runtime 은 스크립트를 돌릴 실행 파일이다. Electron 자신을 ELECTRON_RUN_AS_NODE=1 로 띄우면 Node 로 동작하므로,
 * PATH 에 node 가 보이지 않는 환경(Finder 에서 띄운 macOS 앱)에서도 된다.
 * 그렇게 띄울 수 없는 것(다른 명령 · 설치돼 있지 않은 패키지 · 실행 파일을 알 수 없는 패키지)은 null — 적힌 명령 그대로 띄운다.
 */
export function directLaunch(server: { command: string; args: readonly string[] }, cwd: string, runtime: string): ServerLaunch | null {
  if (!/^npx(\.cmd|\.exe)?$/i.test(path.basename(server.command))) return null
  const args = [...server.args]
  while (args.length > 0 && (args[0] === '-y' || args[0] === '--yes')) args.shift()
  const spec = args.shift()
  // 다른 npx 옵션(-p, --package=… 등)이 있으면 무엇을 띄우려는지 여기서 판단하지 않는다
  if (!spec || spec.startsWith('-')) return null
  // "@scope/name@1.2.3" · "name@latest" 의 버전 꼬리를 뗀다
  const name = spec.replace(/(?!^)@[^/@]*$/, '')
  if (!/^(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name)) return null
  try {
    const root = path.join(cwd, 'node_modules', ...name.split('/'))
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { bin?: string | Record<string, string> }
    const bins = typeof manifest.bin === 'string' ? [manifest.bin] : Object.values(manifest.bin ?? {})
    // 실행 파일이 하나일 때만: 여럿이면 npx 가 어느 것을 고를지 여기서 흉내 내지 않는다
    if (bins.length !== 1 || typeof bins[0] !== 'string') return null
    const script = path.resolve(root, bins[0])
    // 패키지 폴더 안의 파일이어야 한다
    if (path.relative(root, script).startsWith('..') || !fs.statSync(script).isFile()) return null
    return { command: runtime, args: [script, ...args], env: { ELECTRON_RUN_AS_NODE: '1' } }
  } catch {
    return null
  }
}

function contentToText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((item) => {
      const block = (item ?? {}) as Record<string, unknown>
      if (block.type === 'text' && typeof block.text === 'string') return block.text
      if (block.type === 'resource') {
        const resource = (block.resource ?? {}) as Record<string, unknown>
        return typeof resource.text === 'string' ? resource.text : `[리소스 ${String(resource.uri ?? '')}]`
      }
      return `[${String(block.type ?? '알 수 없는')} 콘텐츠]`
    })
    .join('\n')
}

/** MCP 어노테이션 → 성격. 명세의 기본값(readOnlyHint=false, destructiveHint=true)을 따른다. */
function traitsFromAnnotations(annotations: unknown): ToolTraits {
  const hints = (annotations ?? {}) as Record<string, unknown>
  const readOnly = hints.readOnlyHint === true
  return { readOnly, destructive: readOnly ? false : hints.destructiveHint !== false }
}

export class McpManager {
  private readonly clients = new Map<string, Client>()
  private readonly tools = new Map<string, McpTool>()
  private readonly statuses = new Map<string, McpServerStatus>()
  private starting: Promise<void> | null = null

  constructor(
    private readonly servers: Record<string, McpServerConfig>,
    private readonly options: McpManagerOptions
  ) {}

  /** 모든 서버에 연결한다. 일부가 실패해도 앱은 계속 동작한다. 여러 번 불러도 한 번만 실행된다. */
  start(): Promise<void> {
    this.starting ??= Promise.all(
      Object.entries(this.servers).map(([name, server]) => this.connect(name, server))
    ).then(() => undefined)
    return this.starting
  }

  private expandArgs(args: string[]): string[] {
    return args.flatMap((arg) => {
      if (arg === ALLOWED_DIRECTORIES_TOKEN) return this.options.allowedDirectories
      return [expandHome(arg, this.options.home)]
    })
  }

  private async connect(name: string, server: McpServerConfig): Promise<void> {
    const configured: ServerLaunch = { command: server.command, args: this.expandArgs(server.args) }
    const direct = this.options.runtime ? directLaunch(configured, this.options.cwd, this.options.runtime) : null
    // 바로 띄우는 길이 있으면 먼저 써 보고, 그렇게 연결하지 못하면 설정에 적힌 명령으로 다시 띄운다
    if (direct && (await this.connectWith(name, server, direct, true))) return
    await this.connectWith(name, server, configured, false)
  }

  /** 서버를 띄워 연결한다. 연결했으면 참. quiet 면 실패를 기록하지 않는다 (다른 방법으로 다시 해 볼 것이므로) */
  private async connectWith(name: string, server: McpServerConfig, launch: ServerLaunch, quiet: boolean): Promise<boolean> {
    const stderrTail: string[] = []
    let transport: StdioClientTransport | undefined
    try {
      transport = new StdioClientTransport({
        command: launch.command,
        args: launch.args,
        env: { ...getDefaultEnvironment(), ...(server.env ?? {}), ...(launch.env ?? {}) },
        cwd: this.options.cwd,
        stderr: 'pipe'
      })
      transport.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim()
        if (text === '') return
        console.error(`[mcp:${name}] ${text}`)
        stderrTail.push(text)
        if (stderrTail.length > 6) stderrTail.shift()
      })

      // roots · elicitation 을 선언하지 않는다 → 서버는 명령줄로 받은 허용 폴더만 쓴다.
      const client = new Client({ name: 'potatodesk', version: this.options.clientVersion }, { capabilities: {} })
      client.onclose = () => {
        this.clients.delete(name)
        const status = this.statuses.get(name)
        if (status?.ok) this.statuses.set(name, { ...status, ok: false, error: '서버와의 연결이 끊어졌습니다' })
      }

      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS })
      const listed = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS })

      let count = 0
      for (const tool of listed.tools) {
        if (server.disabledTools.includes(tool.name)) continue
        if (this.tools.has(tool.name)) {
          console.warn(`[mcp:${name}] 같은 이름의 도구가 이미 있어 건너뜁니다: ${tool.name}`)
          continue
        }
        this.tools.set(tool.name, {
          server: name,
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
          traits: traitsFromAnnotations(tool.annotations)
        })
        count++
      }
      this.clients.set(name, client)
      this.statuses.set(name, { name, ok: true, toolCount: count })
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const detail = stderrTail.length > 0 ? `${message}\n${stderrTail.join('\n')}` : message
      // 띄우다 만 서버가 남지 않게 닫는다
      await transport?.close().catch(() => undefined)
      if (quiet) {
        console.warn(`[mcp:${name}] 바로 띄우지 못해 설정에 적힌 명령으로 다시 띄웁니다: ${detail}`)
        // 일부만 등록된 도구가 다음 시도와 겹치지 않게 지운다
        for (const [toolName, tool] of this.tools) if (tool.server === name) this.tools.delete(toolName)
        return false
      }
      console.error(`[mcp:${name}] 연결 실패: ${detail}`)
      this.statuses.set(name, { name, ok: false, toolCount: 0, error: detail })
      return false
    }
  }

  listTools(): McpTool[] {
    return [...this.tools.values()].filter((tool) => this.clients.has(tool.server))
  }

  getTool(name: string): McpTool | undefined {
    return this.tools.get(name)
  }

  status(): McpServerStatus[] {
    return Object.keys(this.servers).map(
      (name) => this.statuses.get(name) ?? { name, ok: false, toolCount: 0, error: '연결하는 중입니다' }
    )
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const tool = this.tools.get(name)
    const client = tool ? this.clients.get(tool.server) : undefined
    if (!tool || !client) return { text: `사용할 수 없는 도구입니다: ${name}`, isError: true }

    const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: CALL_TIMEOUT_MS })
    const text = contentToText(result.content)
    return { text: text === '' ? '(출력 없음)' : text, isError: result.isError === true }
  }

  async stop(): Promise<void> {
    const clients = [...this.clients.values()]
    this.clients.clear()
    await Promise.allSettled(clients.map((client) => client.close()))
  }
}
