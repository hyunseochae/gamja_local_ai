import { useEffect } from 'react'
import type { CursorPoint } from '@shared/types'
import { interactiveElementAt, setElementUnderCursor } from '../utils/hitmap'

/**
 * 투명 창의 클릭 통과 제어 (SPEC §4).
 *
 * 창은 기본적으로 setIgnoreMouseEvents(true, { forward: true }) 상태라 클릭이 뒤쪽 앱으로 통과한다.
 * 커서가 [data-interactive] 요소(감자·채팅창·메뉴) 위에 있으면 통과를 끄고, 벗어나면 다시 켠다.
 *
 * 커서 위치는 두 곳에서 받는다.
 *  - Main 이 OS 에서 직접 읽어 보내 주는 위치 (onCursor) — "창을 벗어났다"의 유일한 근거
 *  - DOM mousemove — 마우스를 받고 있는 동안 더 촘촘하게 따라가기 위한 보조
 *
 * DOM 의 mouseleave 는 쓰지 않는다. Windows 에서 통과→수신으로 바꾸는 순간 실제로는 커서가 그대로인데도
 * mouseleave 가 끼어드는 일이 있어, 그것을 믿으면 감자 위에서도 클릭이 뒤로 새어 버린다.
 *
 * 요소별 enter/leave 대신 좌표로 판정하므로, 커서가 가만히 있는 채로 감자가 튀어 오르거나
 * 채팅창이 닫혀 커서 밑의 내용이 바뀌는 경우에도 상태가 어긋나지 않는다.
 */
export function useClickThrough(): void {
  useEffect(() => {
    let point: CursorPoint = null
    let ignoring = true

    const evaluate = (): void => {
      const element = point ? interactiveElementAt(point.x, point.y) : null
      setElementUnderCursor(element)
      const shouldIgnore = element === null
      if (shouldIgnore === ignoring) return
      ignoring = shouldIgnore
      window.potato.setIgnoreMouseEvents(shouldIgnore)
    }

    const offCursor = window.potato.onCursor((next) => {
      point = next
      evaluate()
    })
    const onMouse = (event: MouseEvent): void => {
      point = { x: event.clientX, y: event.clientY }
      evaluate()
    }
    window.addEventListener('mousemove', onMouse, { passive: true })
    window.addEventListener('mousedown', onMouse, { passive: true })
    // 애니메이션으로 커서 밑의 내용이 바뀌는 경우를 위해 주기적으로 다시 본다.
    const timer = window.setInterval(evaluate, 120)

    return () => {
      offCursor()
      window.removeEventListener('mousemove', onMouse)
      window.removeEventListener('mousedown', onMouse)
      window.clearInterval(timer)
      setElementUnderCursor(null)
      window.potato.setIgnoreMouseEvents(true)
    }
  }, [])
}
