/**
 * 메일 보내기 (send_email) — 사용자가 연결한 메일 계정의 보내는 서버(SMTP)로 글로 된 메일을 보낸다.
 *
 *  - 계정은 config.yaml 이 아니라 사용자 데이터 폴더의 mail-account.json 에 둔다. (config.yaml 은 저장소에 올라가는 파일이다)
 *  - 비밀번호는 운영체제의 보관소로 암호화해서만 디스크에 쓴다(Electron safeStorage: Windows DPAPI · macOS 키체인).
 *    암호화할 수 없는 환경이면 디스크에 쓰지 않고 감자를 끌 때까지만 기억한다.
 *  - 비밀번호는 모델에게도, 감사 로그에도, Renderer 에도 가지 않는다. 채팅이 아니라 전용 입력 칸으로만 받는다.
 *  - 서버와는 암호화된 연결로만 말한다(465 는 처음부터, 그 밖의 포트는 STARTTLS 필수). 이 PC 안의 서버(localhost)만 예외다.
 *
 * 누구에게 무엇을 보낼지의 검증과 승인은 가드가 맡는다(guard.ts 의 evaluateEmail). 여기는 승인된 그대로 보내기만 한다.
 * Electron 에 의존하지 않는다 (테스트 가능) — 암호화와 전송은 바깥에서 끼워 넣는다.
 */
import fs from 'node:fs'
import path from 'node:path'
import { isEmailAddress, isLoopbackHost, isMailHost, NO_MAIL_ACCOUNT, type MailAccountView, type MailConnectRequest, type MailConnectResult } from '@shared/mail'
import type { ToolResult } from './mcpManager'

export interface MailAccount {
  host: string
  port: number
  /** 로그인 계정이자 보내는 주소 */
  address: string
  password: string
}

/** 비밀번호를 운영체제의 보관소로 암호화한다 (Electron safeStorage) */
export interface SecretCodec {
  available(): boolean
  encrypt(plain: string): Buffer
  decrypt(data: Buffer): string
}

export interface SmtpOptions {
  host: string
  port: number
  secure: boolean
  requireTLS: boolean
  auth: { user: string; pass: string }
  connectionTimeout: number
  greetingTimeout: number
  socketTimeout: number
  /** 메일 내용이 이 PC 의 파일이나 웹 주소를 끌어다 붙이지 못하게 한다 */
  disableFileAccess: true
  disableUrlAccess: true
}

export interface MailMessage {
  from: string
  to: string[]
  subject: string
  text: string
}

export interface MailTransport {
  verify(): Promise<unknown>
  sendMail(message: MailMessage): Promise<{ accepted?: unknown[]; rejected?: unknown[] }>
  close(): void
}

export type MailTransportFactory = (options: SmtpOptions) => MailTransport

/** 계정 → 접속 설정. 암호화되지 않은 연결은 이 PC 안의 서버일 때만 허용한다 */
export function smtpOptions(account: MailAccount): SmtpOptions {
  const secure = account.port === 465
  return {
    host: account.host,
    port: account.port,
    secure,
    requireTLS: !secure && !isLoopbackHost(account.host),
    auth: { user: account.address, pass: account.password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true
  }
}

/** 메일 서버가 돌려준 오류를 사용자가 고칠 수 있는 말로 바꾼다. 서버의 응답 원문은 넣지 않는다(계정 이름이 들어 있을 수 있다) */
export function describeMailError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  const responseCode = (error as { responseCode?: unknown } | null)?.responseCode
  if (code === 'EAUTH' || responseCode === 535 || responseCode === 534) {
    return '메일 서버가 로그인을 받아 주지 않았어요. 주소와 (앱) 비밀번호를 확인해 주세요.'
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKET' || code === 'ECONNECTION' || code === 'ECONNREFUSED' || code === 'EDNS' || code === 'ENOTFOUND') {
    return '메일 서버에 접속하지 못했어요. 서버 주소·포트와 인터넷 연결을 확인해 주세요.'
  }
  if (code === 'ETLS') return '메일 서버와 암호화된 연결을 맺지 못했어요. 포트를 확인해 주세요 (보통 465).'
  if (code === 'EENVELOPE' || responseCode === 550 || responseCode === 553) return '메일 서버가 받는 사람 주소를 거절했어요.'
  return '메일 서버가 요청을 처리하지 못했어요.'
}

function validate(request: unknown): MailAccount | string {
  const input = (request !== null && typeof request === 'object' ? request : {}) as Partial<Record<keyof MailConnectRequest, unknown>>
  const host = typeof input.host === 'string' ? input.host.trim().toLowerCase() : ''
  const address = typeof input.address === 'string' ? input.address.trim() : ''
  const password = typeof input.password === 'string' ? input.password : ''
  const port = typeof input.port === 'number' ? input.port : Number.NaN
  if (!isEmailAddress(address)) return '메일 주소를 "이름@도메인" 꼴로 적어 주세요.'
  if (!isMailHost(host)) return '보내는 메일 서버 주소를 확인해 주세요. (예: smtp.gmail.com)'
  if (!Number.isInteger(port) || port < 1 || port > 65535) return '포트 번호를 확인해 주세요. (보통 465)'
  if (password === '' || password.length > 256) return '비밀번호를 적어 주세요.'
  return { host, port, address, password }
}

interface StoredAccount {
  host: string
  port: number
  address: string
  /** 암호화된 비밀번호 (base64) */
  secret: string
}

/** 연결된 메일 계정 하나를 보관한다 */
export class MailAccountStore {
  private account: MailAccount | null = null
  private persisted = false
  private loaded = false

  constructor(
    private readonly filePath: string,
    private readonly codec: SecretCodec,
    private readonly createTransport: MailTransportFactory
  ) {}

  /** 연결된 계정. 없으면 null */
  current(): MailAccount | null {
    if (!this.loaded) {
      this.loaded = true
      this.account = this.read()
      this.persisted = this.account !== null
    }
    return this.account
  }

  /** 보내는 주소. 연결되지 않았으면 null (가드가 묻는다) */
  sender(): string | null {
    return this.current()?.address ?? null
  }

  view(): MailAccountView {
    const account = this.current()
    return account ? { connected: true, address: account.address, host: account.host, port: account.port, persisted: this.persisted } : NO_MAIL_ACCOUNT
  }

  private read(): MailAccount | null {
    try {
      const stored = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoredAccount>
      if (!this.codec.available() || typeof stored.secret !== 'string') return null
      const candidate = validate({
        host: stored.host,
        port: stored.port,
        address: stored.address,
        password: this.codec.decrypt(Buffer.from(stored.secret, 'base64'))
      })
      return typeof candidate === 'string' ? null : candidate
    } catch {
      // 파일이 없거나, 다른 PC·다른 사용자가 암호화한 것이라 풀 수 없다 → 연결되지 않은 것으로 본다
      return null
    }
  }

  /** 입력한 계정으로 실제로 로그인해 보고, 되면 저장한다 */
  async connect(request: unknown): Promise<MailConnectResult> {
    const account = validate(request)
    if (typeof account === 'string') return { ok: false, error: account }

    const transport = this.createTransport(smtpOptions(account))
    try {
      await transport.verify()
    } catch (error) {
      return { ok: false, error: describeMailError(error) }
    } finally {
      transport.close()
    }

    this.loaded = true
    this.account = account
    this.persisted = this.write(account)
    return { ok: true, account: this.view() }
  }

  private write(account: MailAccount): boolean {
    if (!this.codec.available()) return false
    try {
      const stored: StoredAccount = {
        host: account.host,
        port: account.port,
        address: account.address,
        secret: this.codec.encrypt(account.password).toString('base64')
      }
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      fs.writeFileSync(this.filePath, JSON.stringify(stored, null, 2), { encoding: 'utf8', mode: 0o600 })
      return true
    } catch {
      return false
    }
  }

  /** 연결을 끊고 저장해 둔 계정을 지운다 */
  disconnect(): MailAccountView {
    this.loaded = true
    this.account = null
    this.persisted = false
    try {
      fs.rmSync(this.filePath, { force: true })
    } catch {
      // 지우지 못해도 이번 실행에서는 쓰지 않는다
    }
    return this.view()
  }

  /**
   * 승인된 메일 한 통을 보낸다. from 은 승인 카드에 보였던 보내는 주소다:
   * 승인한 뒤에 계정이 바뀌었다면 보내지 않는다(승인한 내용과 달라지므로).
   */
  async send(message: MailMessage, signal: AbortSignal): Promise<ToolResult> {
    const account = this.current()
    if (!account) return { text: '메일 계정이 연결되어 있지 않습니다.', isError: true }
    if (account.address !== message.from) return { text: '승인한 뒤에 메일 계정이 바뀌어서 보내지 않았습니다. 다시 요청해 주세요.', isError: true }
    if (signal.aborted) return { text: '사용자가 중단했습니다.', isError: true }

    const transport = this.createTransport(smtpOptions(account))
    const onAbort = (): void => transport.close()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      const info = await transport.sendMail(message)
      const rejected = (info.rejected ?? []).map(String)
      const lines = [`메일을 보냈습니다. 받는 사람: ${message.to.filter((to) => !rejected.includes(to)).join(', ')} · 제목: ${message.subject}`]
      if (rejected.length > 0) lines.push(`메일 서버가 받지 않은 주소: ${rejected.join(', ')}`)
      return { text: lines.join('\n'), isError: false }
    } catch (error) {
      if (signal.aborted) return { text: '사용자가 중단했습니다. 메일이 나갔는지는 보낸편지함에서 확인해 주세요.', isError: true }
      return { text: `메일을 보내지 못했습니다: ${describeMailError(error)}`, isError: true }
    } finally {
      signal.removeEventListener('abort', onAbort)
      transport.close()
    }
  }
}
