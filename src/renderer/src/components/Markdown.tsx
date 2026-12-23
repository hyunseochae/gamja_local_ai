import { memo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/**
 * 감자의 답변(마크다운) 렌더링.
 * 로컬 전용 원칙: 링크는 눌러도 어디로도 가지 않고, 이미지는 불러오지 않는다.
 * (모델 출력에 섞인 외부 주소로 정보가 새는 일을 막기 위함)
 */
export const Markdown = memo(function Markdown({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="md selectable break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children, href }) => (
            <span className="underline decoration-accent/50 decoration-dotted underline-offset-2" title={href}>
              {children}
            </span>
          ),
          img: ({ alt }) => <span className="text-ink-3">[이미지{alt ? `: ${alt}` : ''}]</span>
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})
