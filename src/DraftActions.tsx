import { useLayoutEffect, useRef, type ReactNode } from 'react'

/** Shared interaction for abandoning unsaved edits; the owning editor controls persistence. */
export function DraftActions({
  message = '当前修改尚未保存。',
  discardLabel = '放弃更改',
  keepEditing,
  discard,
  children,
}: {
  message?: string
  discardLabel?: string
  keepEditing: () => void
  discard: () => void
  children?: ReactNode
}) {
  const safeAction = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    safeAction.current?.focus({ preventScroll: true })
  }, [])
  return (
    <>
      <span className="draft-warning" role="alert">{message}</span>
      <button type="button" className="sub" ref={safeAction} onClick={keepEditing}>
        继续编辑
      </button>
      <button type="button" className="sub danger" onClick={discard}>
        {discardLabel}
      </button>
      {children}
    </>
  )
}
