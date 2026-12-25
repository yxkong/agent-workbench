import { useLayoutEffect, useRef, type PointerEvent } from 'react'
import { X } from 'lucide-react'
export function Dialog({
  title,
  close,
  returnFocusTo,
  children,
}: {
  title: string
  close: () => void
  returnFocusTo?: HTMLElement
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const returnFocus = useRef<HTMLElement | undefined>(undefined)
  const backdropStart = useRef<{ pointer: number; x: number; y: number } | undefined>(undefined)
  const backdropTap = useRef(false)
  if (returnFocus.current === undefined) {
    returnFocus.current =
      returnFocusTo ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : undefined)
  }
  function onBackdrop(event: PointerEvent<HTMLDialogElement>) {
    // The backdrop targets the dialog element itself. Its border/padding and
    // captured pointer events need the coordinate check as well.
    if (event.target !== event.currentTarget) return false
    const r = event.currentTarget.getBoundingClientRect()
    return (
      event.clientX < r.left ||
      event.clientX >= r.right ||
      event.clientY < r.top ||
      event.clientY >= r.bottom
    )
  }
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => {
      dialog.close()
      if (returnFocus.current?.isConnected)
        returnFocus.current.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.stopPropagation()
        e.preventDefault()
        close()
      }}
      onPointerDown={(e) => {
        backdropTap.current = false
        backdropStart.current =
          e.isPrimary && e.button === 0 && onBackdrop(e)
            ? { pointer: e.pointerId, x: e.clientX, y: e.clientY }
            : undefined
      }}
      onPointerUp={(e) => {
        const start = backdropStart.current
        backdropStart.current = undefined
        backdropTap.current =
          !!start &&
          start.pointer === e.pointerId &&
          onBackdrop(e) &&
          Math.hypot(start.x - e.clientX, start.y - e.clientY) <= 12
      }}
      onPointerCancel={() => {
        backdropStart.current = undefined
        backdropTap.current = false
      }}
      onClick={(e) => {
        const dismiss = backdropTap.current && e.target === e.currentTarget
        backdropTap.current = false
        if (dismiss) close()
      }}
    >
      <div className="compose">
        <header>
          <h2>{title}</h2>
          <button className="icon" aria-label="关闭" onClick={close}>
            <X />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  )
}
