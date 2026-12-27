import { memo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/**
 * 감자의 답변(마크다운) 렌더링.
 *
 * 링크: 이 창은 어디로도 이동하지 않는다. 누르면 주소를 Main 으로 넘기고, Main 이 가려서 기본 브라우저로 연다
 * (src/main/links.ts). 검색 결과에 있던 주소와 사용자가 적은 주소는 바로 열리고, 그 밖의 주소 — 모델이 지어냈거나
 * 읽은 내용을 실었을 수 있는 주소 — 는 전체 주소를 보여 주고 한 번 더 확인을 받는다.
 * 이미지는 불러오지 않는다 (불러오는 것만으로 주소에 실린 정보가 밖으로 나간다).
 */
export const Markdown = memo(function Markdown({ text }: { text: string }): React.JSX.Element {
  /** 확인을 기다리는 주소 (검색 결과에도, 사용자의 말에도 없던 주소) */
  const [asking, setAsking] = useState<{ url: string; host: string } | null>(null)
  const [error, setError] = useState('')

  const open = (href: string | undefined, confirmed = false): void => {
    if (!href) return
    setError('')
    void window.potato.openLink(href, confirmed).then(
      (result) => {
        if (result.ok) setAsking(null)
        else if ('confirm' in result) setAsking(result.confirm)
        else {
          setAsking(null)
          setError(result.error)
        }
      },
      () => setError('링크를 열지 못했어요.')
    )
  }

  return (
    <div className="md selectable break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children, href }) => (
            <a
              href={href}
              title={href}
              draggable={false}
              onClick={(event) => {
                event.preventDefault()
                open(href)
              }}
              className="cursor-pointer text-accent underline decoration-accent/60 underline-offset-2 hover:decoration-accent"
            >
              {children}
            </a>
          ),
          img: ({ alt }) => <span className="text-ink-3">[이미지{alt ? `: ${alt}` : ''}]</span>
        }}
      >
        {text}
      </ReactMarkdown>
      {asking && (
        <div role="group" aria-label="링크 열기 확인" className="mt-2 rounded-[12px] border border-warn/30 bg-warn/[0.08] px-2.5 py-2 text-[12px] leading-[1.5] text-ink">
          <p className="m-0 text-warn">검색 결과에 없던 주소예요. 열기 전에 주소를 확인해 주세요.</p>
          <code className="mt-1 block break-all rounded-[7px] bg-paper-2 px-1.5 py-1 font-mono text-[11px] leading-[1.45]">{asking.url}</code>
          <div className="mt-2 flex gap-1.5">
            <button
              type="button"
              onClick={() => open(asking.url, true)}
              className="rounded-[9px] bg-accent px-2.5 py-1 text-[12px] font-medium text-white transition-opacity hover:opacity-90"
            >
              브라우저로 열기
            </button>
            <button
              type="button"
              onClick={() => setAsking(null)}
              className="rounded-[9px] border border-line bg-white px-2.5 py-1 text-[12px] text-ink-2 transition-colors hover:bg-paper-2"
            >
              닫기
            </button>
          </div>
        </div>
      )}
      {error !== '' && (
        <p role="alert" className="m-0 mt-1.5 text-[12px] leading-snug text-danger">
          {error}
        </p>
      )}
    </div>
  )
})
