import { LoaderCircle, LockKeyhole, Mail, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { MAIL_MAX_ACCOUNTS, MAIL_PRESETS, type MailAccountView } from '@shared/mail'

const FIELD =
  'selectable h-[32px] w-full min-w-0 rounded-[10px] border border-line bg-white px-2.5 text-[12.5px] text-ink outline-none placeholder:text-ink-3 focus:border-accent/55 focus:shadow-[0_0_0_3px_var(--accent-soft)]'
const LABEL = 'mb-1 block text-[11px] font-medium text-ink-3'
const CUSTOM = 'custom'

interface MailSetupProps {
  /** 지금 연결된 계정들 */
  accounts: MailAccountView[]
  /** 연결하거나 끊었다. message 는 대화에 남길 한 줄. keepOpen 이면 이 칸을 닫지 않는다 (계정을 끊은 뒤에는 이어서 더 고칠 수 있게) */
  onDone: (accounts: MailAccountView[], message: string, keepOpen?: boolean) => void
  onCancel: () => void
}

/**
 * 메일 계정 연결 — 감자가 메일을 보낼 때 쓸 계정을 넣는다. 여러 개를 연결할 수 있고,
 * 둘 이상이면 보낼 때마다 승인 카드에서 어느 계정으로 보낼지 고른다.
 * 여기에 적은 비밀번호는 채팅(모델)으로 가지 않고 Main 으로만 건너가, 로그인이 되는지 확인한 뒤 암호화해 저장된다.
 */
export function MailSetup({ accounts, onDone, onCancel }: MailSetupProps): React.JSX.Element {
  const [service, setService] = useState<string>(MAIL_PRESETS[0].id)
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('465')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const addressRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => addressRef.current?.focus(), 200)
    return () => window.clearTimeout(timer)
  }, [])

  const preset = MAIL_PRESETS.find((item) => item.id === service)
  const ready = address.trim() !== '' && password !== '' && (preset !== undefined || (host.trim() !== '' && port.trim() !== ''))

  const connect = async (): Promise<void> => {
    if (!ready || busy) return
    setBusy(true)
    setError('')
    try {
      const result = await window.potato.connectMail({
        host: preset ? preset.host : host.trim(),
        port: preset ? preset.port : Number(port),
        address: address.trim(),
        password
      })
      if (!result.ok) {
        setError(result.error)
        return
      }
      setPassword('')
      const several = result.accounts.length > 1 ? ` 이제 계정이 ${result.accounts.length}개라서, 메일을 보낼 때마다 어느 계정으로 보낼지 여쭤볼게요.` : ''
      onDone(
        result.accounts,
        (result.account.persisted
          ? `메일 계정을 연결했어요: ${result.account.address}`
          : `메일 계정을 연결했어요: ${result.account.address} (비밀번호를 안전하게 저장할 수 없어서, 감자를 끌 때까지만 기억해요)`) + several
      )
    } catch {
      setError('메일 계정을 확인하지 못했어요. 한 번만 더 해 주세요.')
    } finally {
      setBusy(false)
    }
  }

  const disconnect = async (target: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      onDone(await window.potato.disconnectMail(target), `메일 계정 연결을 끊었어요: ${target}`, true)
    } catch {
      setError('연결을 끊지 못했어요.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      aria-label="메일 계정 연결"
      className="overflow-hidden rounded-[18px] border border-accent-tint bg-white shadow-card"
      onSubmit={(event) => {
        event.preventDefault()
        void connect()
      }}
    >
      <div className="flex items-center gap-1.5 bg-accent-soft px-3 py-[7px]">
        <Mail size={15} className="text-accent" strokeWidth={2.2} />
        <span className="text-[12.5px] font-semibold text-accent-deep">메일 계정 연결</span>
      </div>

      <div className="space-y-2.5 px-3 pb-3 pt-2.5">
        <p className="m-0 break-keep text-[12px] leading-snug text-ink-2">
          감자가 여기에 연결한 계정으로 메일을 보내요. 보낼 때마다 받는 사람과 내용을 먼저 보여 드리고 허락을 받아요.
          {accounts.length > 1 && ' 계정이 둘 이상이라, 보낼 때마다 어느 계정으로 보낼지도 여쭤봐요.'}
        </p>

        {accounts.length > 0 && (
          <ul aria-label="연결된 메일 계정" className="m-0 list-none space-y-1 p-0">
            {accounts.map((account) => (
              <li key={account.address} className="flex items-center gap-1.5 rounded-[9px] bg-paper-2 py-[3px] pl-2 pr-1">
                <Mail size={12} className="shrink-0 text-ink-3" />
                <code className="selectable min-w-0 flex-1 break-all font-mono text-[11px] leading-[1.45] text-ink">{account.address}</code>
                <button
                  type="button"
                  aria-label={`${account.address} 연결 끊기`}
                  title="이 계정의 연결을 끊고 저장해 둔 비밀번호를 지워요"
                  onClick={() => void disconnect(account.address)}
                  disabled={busy}
                  className="flex h-[22px] shrink-0 items-center gap-0.5 rounded-[7px] border-0 bg-transparent px-1.5 text-[11px] font-medium text-danger transition-colors hover:bg-danger/[0.08] disabled:opacity-60"
                >
                  <X size={11} strokeWidth={2.4} />
                  끊기
                </button>
              </li>
            ))}
          </ul>
        )}

        {accounts.length > 0 && (
          <p className="m-0 text-[11px] font-medium text-ink-3">
            {accounts.length >= MAIL_MAX_ACCOUNTS ? `계정은 ${MAIL_MAX_ACCOUNTS}개까지 연결할 수 있어요. 더 넣으려면 하나를 먼저 끊어 주세요.` : '다른 계정 더 연결하기'}
          </p>
        )}

        <div role="radiogroup" aria-label="메일 서비스" className="flex gap-1">
          {[...MAIL_PRESETS.map((item) => ({ id: item.id, label: item.label })), { id: CUSTOM, label: '직접 입력' }].map((item) => (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={service === item.id}
              onClick={() => setService(item.id)}
              className={`h-[28px] flex-1 rounded-[9px] border text-[11.5px] font-medium transition-colors ${
                service === item.id ? 'border-accent-tint bg-accent-soft text-accent-deep' : 'border-line bg-white text-ink-2 hover:bg-paper-2'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
        <p className="m-0 break-keep text-[11px] leading-snug text-ink-3">
          {preset ? preset.hint : '쓰는 메일 서비스의 "보내는 메일 서버(SMTP)" 주소와 포트를 적어 주세요. 암호화된 연결(보통 465)만 쓸 수 있어요.'}
        </p>

        {!preset && (
          <div className="flex gap-1.5">
            <label className="min-w-0 flex-1">
              <span className={LABEL}>보내는 메일 서버</span>
              <input value={host} onChange={(event) => setHost(event.target.value)} placeholder="smtp.example.com" spellCheck={false} className={FIELD} />
            </label>
            <label className="w-[72px] shrink-0">
              <span className={LABEL}>포트</span>
              <input value={port} onChange={(event) => setPort(event.target.value.replace(/\D/g, '').slice(0, 5))} inputMode="numeric" className={FIELD} />
            </label>
          </div>
        )}

        <label className="block">
          <span className={LABEL}>메일 주소</span>
          <input
            ref={addressRef}
            type="email"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="name@example.com"
            autoComplete="off"
            spellCheck={false}
            className={FIELD}
          />
        </label>
        <label className="block">
          <span className={LABEL}>(앱) 비밀번호</span>
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            className={FIELD}
          />
        </label>

        {error !== '' && (
          <p role="alert" className="m-0 break-keep text-[12px] leading-snug text-danger">
            {error}
          </p>
        )}

        <div className="flex gap-2 pt-0.5">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="h-[34px] flex-1 rounded-[11px] border border-line bg-white text-[13px] font-medium text-ink-2 transition-colors hover:bg-paper-2 disabled:opacity-60"
          >
            닫기
          </button>
          <button
            type="submit"
            disabled={!ready || busy}
            className="flex h-[34px] flex-[1.4] items-center justify-center gap-1 rounded-[11px] border-0 bg-accent text-[13px] font-semibold text-white transition-colors hover:bg-accent-deep disabled:bg-paper-3 disabled:text-ink-3"
          >
            {busy && <LoaderCircle size={14} className="spin" />}
            {busy ? '확인하는 중' : '연결'}
          </button>
        </div>

        <p className="m-0 flex items-start gap-1 break-keep text-[10.5px] leading-snug text-ink-3">
          <LockKeyhole size={10.5} className="mt-[2px] shrink-0" />
          비밀번호는 이 컴퓨터에만 암호화해서 저장하고, 감자(모델)와 기록에는 남기지 않아요.
        </p>
      </div>
    </form>
  )
}
