/**
 * MCP 서버(stdio) 연결과 도구 호출.
 * 여기서는 "연결과 전달"만 한다. 실행 여부 판단은 guard.ts, 실행 진입점은 tools.ts 다.
 */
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
}

const CONNECT_TIMEOUT_MS = 45_000
const CALL_TIMEOUT_MS = 120_000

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
    const stderrTail: string[] = []
    try {
      const transport = new StdioClientTransport({
        command: server.command,
        args: this.expandArgs(server.args),
        env: { ...getDefaultEnvironment(), ...(server.env ?? {}) },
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
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const detail = stderrTail.length > 0 ? `${message}\n${stderrTail.join('\n')}` : message
      console.error(`[mcp:${name}] 연결 실패: ${detail}`)
      this.statuses.set(name, { name, ok: false, toolCount: 0, error: detail })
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
