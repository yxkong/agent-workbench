import { createContext, useLayoutEffect, type ReactNode, type RefObject } from 'react'
export const ChatTools = createContext<ReactNode>(null)

// Portals would lose the menu's ownership and theme. Position against its real trigger.
export function useMenus(root: RefObject<HTMLElement | null>, menu: string, close: () => void) {
  useLayoutEffect(() => {
    if (!menu) return
    const trigger = root.current?.querySelector<HTMLButtonElement>('.popup > button[aria-expanded=true]')
    const owner = trigger?.parentElement
    const panel = owner?.querySelector<HTMLElement>('.options-pop')
    if (!trigger || !owner || !panel) return
    function place() {
      if (!trigger || !panel) return
      const r = trigger.getBoundingClientRect()
      const below = window.innerHeight - r.bottom - 18
      const above = r.top - 18
      const down = below > above
      const alignEnd = r.left + r.width / 2 > window.innerWidth * 0.64
      const left = alignEnd ? r.right - panel.offsetWidth : r.left
      Object.assign(panel.style, {
        position: 'fixed',
        left: Math.max(10, Math.min(window.innerWidth - panel.offsetWidth - 10, left)) + 'px',
        right: 'auto',
        top: down ? r.bottom + 7 + 'px' : 'auto',
        bottom: down ? 'auto' : window.innerHeight - r.top + 7 + 'px',
        maxHeight: Math.min(430, Math.max(above, below)) + 'px',
      })
    }
    place()
    const resize = new ResizeObserver(place)
    resize.observe(root.current!)
    resize.observe(trigger)
    const search = panel.querySelector('input')
    function choices() {
      return [
        ...panel!.querySelectorAll<HTMLButtonElement>(
          ':scope > button:enabled, :scope > .route-menu-row > button:enabled',
        ),
      ]
    }
    const active = panel.querySelector<HTMLButtonElement>('button[aria-pressed=true]:not(:disabled)')
    if (search) search.focus()
    else (active ?? choices()[0])?.focus({ preventScroll: true })
    function outside(event: Event) {
      if (!owner?.contains(event.target as Node)) close()
    }
    function key(e: KeyboardEvent) {
      if (
        !owner?.contains(e.target as Node) ||
        e.isComposing ||
        e.keyCode === 229 ||
        e.target instanceof HTMLSelectElement
      )
        return
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
        trigger?.focus()
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const options = choices()
        const index = options.indexOf(document.activeElement as HTMLButtonElement)
        const next = e.key === 'ArrowDown' ? index + 1 : index <= 0 ? options.length - 1 : index - 1
        options[next % options.length]?.focus()
      } else if (e.key === 'Enter' && e.target === search) {
        e.preventDefault()
        choices()[0]?.click()
      }
    }
    window.addEventListener('resize', place)
    document.addEventListener('keydown', key)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      resize.disconnect()
      window.removeEventListener('resize', place)
      document.removeEventListener('keydown', key)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [menu, root])
}
