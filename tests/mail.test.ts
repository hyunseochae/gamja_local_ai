/** 메일 계정 보관과 보내기의 단위 테스트. 실제 메일 서버에는 접속하지 않는다 — 전송과 암호화는 가짜로 바꾼다. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isEmailAddress, isLoopbackHost, isMailHost, MAIL_PRESETS } from '../src/shared/mail'
import { describeMailError, MailAccountStore, smtpOptions, type MailMessage, type MailTransport, type SecretCodec, type SmtpOptions } from '../src/main/mail'

let dir: string
let file: string

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'potatodesk-mail-')))
  file = path.join(dir, 'data', 'mail-account.json')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** 글자를 뒤집어 "암호화"하는 가짜 보관소 */
const codec = (available = true): SecretCodec => ({
  available: () => available,
  encrypt: (plain) => Buffer.from([...plain].reverse().join(''), 'utf8'),
  decrypt: (data) => [...data.toString('utf8')].reverse().join('')
})

interface FakeServer {
  factory: (options: SmtpOptions) => MailTransport
  opened: SmtpOptions[]
  sent: MailMessage[]
  closed: number
}

function fakeServer(behavior: { verify?: () => Promise<unknown>; send?: (message: MailMessage) => Promise<{ accepted?: unknown[]; rejected?: unknown[] }> } = {}): FakeServer {
  const server: FakeServer = {
    opened: [],
    sent: [],
    closed: 0,
    factory: (options) => {
      server.opened.push(options)
      return {
        verify: behavior.verify ?? (async () => true),
        sendMail: async (message) => {
          server.sent.push(message)
          return behavior.send ? behavior.send(message) : { accepted: message.to, rejected: [] }
        },
        close: () => void server.closed++
      }
    }
  }
  return server
}

const ACCOUNT = { host: 'smtp.example.com', port: 465, address: 'me@example.com', password: 'app-pass-1234' }
const MESSAGE: MailMessage = { from: 'me@example.com', to: ['you@example.com'], subject: '제목', text: '본문' }
const never = new AbortController().signal

describe('메일 주소 · 서버 이름 판별', () => {
  it('"이름@도메인" 꼴의 영문 주소만 받는다', () => {
    for (const ok of ['a@b.co', 'first.last+tag@sub.example.com', 'USER_1@example.co.kr']) expect(isEmailAddress(ok), ok).toBe(true)
    for (const bad of ['', 'a', 'a@b', '@b.com', 'a@.com', 'a b@c.com', 'a@b..com', 'a..b@c.com', '홍길동 <a@b.com>', 'a@b.com>', 'a@한글.kr', 'a@b.com\n', `${'a'.repeat(65)}@b.com`, 42, null]) {
      expect(isEmailAddress(bad), String(bad)).toBe(false)
    }
  })

  it('서버 이름과 이 PC 안의 서버', () => {
    expect(isMailHost('smtp.gmail.com')).toBe(true)
    expect(isMailHost('127.0.0.1')).toBe(true)
    for (const bad of ['', 'smtp gmail.com', 'smtp.gmail.com/x', 'user@host', '-host', 'a..b', 'smtp.example.com:465']) expect(isMailHost(bad), bad).toBe(false)
    expect(isLoopbackHost('localhost')).toBe(true)
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('smtp.gmail.com')).toBe(false)
    expect(isLoopbackHost('localhost.evil.example')).toBe(false)
  })

  it('미리 넣어 둔 서비스는 모두 처음부터 암호화되는 포트를 쓴다', () => {
    for (const preset of MAIL_PRESETS) {
      expect(isMailHost(preset.host)).toBe(true)
      expect(preset.port).toBe(465)
    }
  })
})

describe('메일 서버 접속 설정', () => {
  it('암호화된 연결만 쓴다: 465 는 처음부터, 그 밖의 포트는 STARTTLS 필수', () => {
    expect(smtpOptions(ACCOUNT)).toMatchObject({ host: 'smtp.example.com', port: 465, secure: true, requireTLS: false, auth: { user: 'me@example.com', pass: 'app-pass-1234' } })
    expect(smtpOptions({ ...ACCOUNT, port: 587 })).toMatchObject({ secure: false, requireTLS: true })
    expect(smtpOptions({ ...ACCOUNT, port: 25 })).toMatchObject({ secure: false, requireTLS: true })
  })

  it('이 PC 안의 서버(localhost)만 암호화 없이 접속할 수 있다', () => {
    expect(smtpOptions({ ...ACCOUNT, host: 'localhost', port: 1025 })).toMatchObject({ secure: false, requireTLS: false })
    expect(smtpOptions({ ...ACCOUNT, host: '127.0.0.1', port: 2525 })).toMatchObject({ secure: false, requireTLS: false })
  })

  it('메일 내용이 이 PC 의 파일이나 웹 주소를 끌어다 붙이지 못하게 한다', () => {
    expect(smtpOptions(ACCOUNT)).toMatchObject({ disableFileAccess: true, disableUrlAccess: true })
  })
})

describe('메일 계정 연결', () => {
  it('실제로 로그인해 보고, 되면 비밀번호를 암호화해서 저장한다', async () => {
    const server = fakeServer()
    const store = new MailAccountStore(file, codec(), server.factory)
    expect(store.view()).toMatchObject({ connected: false, address: '' })
    expect(store.sender()).toBeNull()

    const result = await store.connect({ ...ACCOUNT, host: ' SMTP.Example.com ' })
    expect(result).toEqual({ ok: true, account: { connected: true, address: 'me@example.com', host: 'smtp.example.com', port: 465, persisted: true } })
    expect(server.opened).toHaveLength(1)
    expect(server.closed).toBe(1)
    expect(store.sender()).toBe('me@example.com')

    // 디스크에는 비밀번호가 그대로 남지 않는다
    const onDisk = fs.readFileSync(file, 'utf8')
    expect(onDisk).not.toContain('app-pass-1234')
    expect(onDisk).toContain('me@example.com')

    // 다시 켜도 이어진다
    const reopened = new MailAccountStore(file, codec(), server.factory)
    expect(reopened.current()).toEqual(ACCOUNT)
    // 화면으로 가는 값에는 비밀번호가 없다
    expect(JSON.stringify(reopened.view())).not.toContain('app-pass')
  })

  it('로그인이 안 되면 저장하지 않고, 서버의 응답 원문 대신 고칠 수 있는 말을 돌려준다', async () => {
    const server = fakeServer({ verify: async () => Promise.reject(Object.assign(new Error('535 5.7.8 Username and Password not accepted for me@example.com'), { code: 'EAUTH' })) })
    const store = new MailAccountStore(file, codec(), server.factory)
    const result = await store.connect(ACCOUNT)
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.error).toContain('비밀번호를 확인')
    expect(result.ok === false && result.error).not.toContain('535')
    expect(fs.existsSync(file)).toBe(false)
    expect(store.view().connected).toBe(false)
    expect(server.closed).toBe(1)
  })

  it('입력이 이상하면 서버에 접속하지도 않는다', async () => {
    const server = fakeServer()
    const store = new MailAccountStore(file, codec(), server.factory)
    for (const bad of [
      null,
      'smtp.example.com',
      { ...ACCOUNT, address: 'not-an-address' },
      { ...ACCOUNT, host: 'smtp.example.com/evil' },
      { ...ACCOUNT, host: '' },
      { ...ACCOUNT, port: 0 },
      { ...ACCOUNT, port: 70000 },
      { ...ACCOUNT, port: '465' },
      { ...ACCOUNT, password: '' },
      { ...ACCOUNT, password: 'x'.repeat(257) }
    ]) {
      expect((await store.connect(bad)).ok, JSON.stringify(bad)).toBe(false)
    }
    expect(server.opened).toEqual([])
  })

  it('암호화할 수 없는 환경이면 디스크에 쓰지 않고 이번 실행 동안만 기억한다', async () => {
    const store = new MailAccountStore(file, codec(false), fakeServer().factory)
    const result = await store.connect(ACCOUNT)
    expect(result).toMatchObject({ ok: true, account: { connected: true, persisted: false } })
    expect(fs.existsSync(file)).toBe(false)
    expect(store.sender()).toBe('me@example.com')
  })

  it('풀 수 없거나 망가진 저장 파일은 연결되지 않은 것으로 본다', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{ not json')
    expect(new MailAccountStore(file, codec(), fakeServer().factory).view().connected).toBe(false)

    fs.writeFileSync(file, JSON.stringify({ host: 'smtp.example.com', port: 465, address: 'me@example.com', secret: 'AAAA' }))
    const failing: SecretCodec = { available: () => true, encrypt: () => Buffer.alloc(0), decrypt: () => { throw new Error('다른 PC 에서 암호화한 값') } }
    expect(new MailAccountStore(file, failing, fakeServer().factory).view().connected).toBe(false)

    fs.writeFileSync(file, JSON.stringify({ host: 'evil.example/x', port: 465, address: 'me@example.com', secret: Buffer.from('ssap').toString('base64') }))
    expect(new MailAccountStore(file, codec(), fakeServer().factory).view().connected).toBe(false)
  })

  it('연결을 끊으면 저장해 둔 것도 지운다', async () => {
    const store = new MailAccountStore(file, codec(), fakeServer().factory)
    await store.connect(ACCOUNT)
    expect(fs.existsSync(file)).toBe(true)
    expect(store.disconnect()).toMatchObject({ connected: false, address: '' })
    expect(fs.existsSync(file)).toBe(false)
    expect(store.sender()).toBeNull()
  })
})

describe('메일 보내기', () => {
  it('승인된 내용 그대로 한 통을 보낸다', async () => {
    const server = fakeServer()
    const store = new MailAccountStore(file, codec(), server.factory)
    await store.connect(ACCOUNT)
    const result = await store.send(MESSAGE, never)
    expect(result).toEqual({ text: '메일을 보냈습니다. 받는 사람: you@example.com · 제목: 제목', isError: false })
    expect(server.sent).toEqual([MESSAGE])
    expect(server.opened[1]).toMatchObject({ secure: true, auth: { user: 'me@example.com' } })
    expect(server.closed).toBe(2)
  })

  it('계정이 없거나, 승인한 뒤에 계정이 바뀌었으면 보내지 않는다', async () => {
    const server = fakeServer()
    const store = new MailAccountStore(file, codec(), server.factory)
    expect(await store.send(MESSAGE, never)).toMatchObject({ isError: true })
    await store.connect(ACCOUNT)
    expect(await store.send({ ...MESSAGE, from: 'old@example.com' }, never)).toMatchObject({ isError: true })
    expect(server.sent).toEqual([])
  })

  it('서버가 받지 않은 주소를 알려 준다', async () => {
    const server = fakeServer({ send: async () => ({ accepted: ['you@example.com'], rejected: ['gone@example.com'] }) })
    const store = new MailAccountStore(file, codec(), server.factory)
    await store.connect(ACCOUNT)
    const result = await store.send({ ...MESSAGE, to: ['you@example.com', 'gone@example.com'] }, never)
    expect(result.isError).toBe(false)
    expect(result.text).toContain('받는 사람: you@example.com ·')
    expect(result.text).toContain('받지 않은 주소: gone@example.com')
  })

  it('보내다 실패하면 실패로 알리고, 이미 멈춘 작업이면 접속하지 않는다', async () => {
    const server = fakeServer({ send: async () => Promise.reject(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })) })
    const store = new MailAccountStore(file, codec(), server.factory)
    await store.connect(ACCOUNT)
    const failed = await store.send(MESSAGE, never)
    expect(failed).toMatchObject({ isError: true })
    expect(failed.text).toContain('접속하지 못했어요')

    const stopped = new AbortController()
    stopped.abort()
    const opened = server.opened.length
    expect(await store.send(MESSAGE, stopped.signal)).toMatchObject({ isError: true })
    expect(server.opened).toHaveLength(opened)
  })

  it('오류를 사용자가 고칠 수 있는 말로 바꾼다', () => {
    expect(describeMailError({ code: 'EAUTH' })).toContain('로그인')
    expect(describeMailError({ responseCode: 535 })).toContain('로그인')
    expect(describeMailError({ code: 'ETLS' })).toContain('암호화')
    expect(describeMailError({ responseCode: 550 })).toContain('받는 사람')
    expect(describeMailError(new Error('??'))).toContain('처리하지 못했어요')
    expect(describeMailError(null)).toContain('처리하지 못했어요')
  })
})
