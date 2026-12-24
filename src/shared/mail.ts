/** 메일 계정 연결에 Main · Renderer 가 함께 쓰는 것들. 런타임 의존성이 없어야 한다. */

/** 한 통에 넣을 수 있는 받는 사람 수 */
export const MAIL_MAX_RECIPIENTS = 5
export const MAIL_SUBJECT_MAX = 200
export const MAIL_BODY_MAX = 10_000

/**
 * 메일 주소: `이름@도메인` 꼴의 영문 주소만 받는다.
 * "홍길동 <a@b.com>" 같은 표시 이름이나 한글 도메인은 받지 않는다 — 승인 카드에 보이는 글자와
 * 실제로 메일이 가는 주소가 달라 보일 여지를 없애기 위해서다.
 */
const EMAIL_PATTERN =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

export function isEmailAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && EMAIL_PATTERN.test(value) && !value.includes('..')
}

/** 메일 서버 이름으로 쓸 수 있는 글자인가 (영문 호스트 이름 또는 IPv4) */
export function isMailHost(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 253 && /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value) && !value.includes('..')
}

/** 이 PC 안의 메일 서버인가 (암호화 없이 접속해도 되는 유일한 경우) */
export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || /^127(\.\d{1,3}){3}$/.test(host)
}

export interface MailPreset {
  id: string
  label: string
  host: string
  port: number
  /** 그 서비스에서 미리 해 둘 일 */
  hint: string
}

/**
 * 자주 쓰는 메일 서비스의 보내는 서버(SMTP). 모두 처음부터 암호화되는 465 포트다.
 * 서버 주소를 확인한 서비스만 넣는다 (다른 서비스는 "직접 입력"으로 연결한다).
 */
export const MAIL_PRESETS: readonly MailPreset[] = [
  { id: 'gmail', label: 'Gmail', host: 'smtp.gmail.com', port: 465, hint: 'Google 계정의 2단계 인증을 켜고 "앱 비밀번호"를 만들어 적어 주세요.' },
  { id: 'naver', label: '네이버', host: 'smtp.naver.com', port: 465, hint: '네이버 메일 환경설정의 "POP3/IMAP 설정"에서 SMTP 사용을 켜고, 2단계 인증을 켠 뒤 만든 "애플리케이션 비밀번호"를 적어 주세요.' }
]

/** 화면에 보여 주는 메일 계정 상태. 비밀번호는 Main 밖으로 나가지 않는다 */
export interface MailAccountView {
  connected: boolean
  /** 보내는 주소. 연결되지 않았으면 빈 문자열 */
  address: string
  host: string
  port: number
  /** 비밀번호를 디스크에 저장했는가 (false 면 감자를 끌 때까지만 기억한다) */
  persisted: boolean
}

export const NO_MAIL_ACCOUNT: MailAccountView = { connected: false, address: '', host: '', port: 465, persisted: false }

export interface MailConnectRequest {
  host: string
  port: number
  /** 로그인 계정 = 보내는 주소 */
  address: string
  password: string
}

export type MailConnectResult = { ok: true; account: MailAccountView } | { ok: false; error: string }
