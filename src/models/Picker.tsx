import type { Project } from '../chat/state'
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Search, Check, ChevronDown, Settings2 } from 'lucide-react'
import { useModels } from './context'
import { activeServices, type Service, hasKey, lastProbe, modelGroups, modelKey } from './services'
import { ProtocolChoice } from './Routes'

function selectedRoute(routes: Service[], value: string, preferred?: string | null) {
  return routes.find((r) => r.id === value) ?? routes.find((r) => r.id === preferred) ?? routes[0]
}

// Every selector stores stable references. An unavailable reference stays unavailable.
// Searchable combobox rendered inline (not portaled to body) so it also works above native <dialog> top layers.
export function ModelSelect({
  value,
  onChange,
  inherited,
  disabled,
  label,
  serviceFilter,
}: {
  value: string
  onChange: (ref: string) => void
  inherited?: string | null
  disabled?: boolean
  label?: string
  serviceFilter?: (service: Service) => boolean
}) {
  const { manager, book, manage } = useModels()
  const primary = manager.resolve(inherited ?? 'default')
  const primaryAllowed = !serviceFilter || Boolean(primary && serviceFilter(primary))
  const follow = inherited !== undefined ? '' : 'default'
  const caption = label ?? (inherited !== undefined ? '本次模型' : '默认模型')
  const followName = inherited && inherited !== 'default' ? '智能体指定' : '跟随默认'
  const followDetail = !primaryAllowed ? '需配置可用默认模型' : primary ? `${primary.name} · ${primary.model}` : inherited !== undefined ? '未配置' : '待配置'
  const followText = primaryAllowed ? `${followName} · ${primary?.model ?? '待配置'}` : `${followName} · 待配置`
  const groups = modelGroups(activeServices(book))
  const allRoutes = groups.flat()
  const selectedService = value !== follow ? allRoutes.find((s) => s.id === value) ?? manager.resolve(value) : undefined
  const removed = value !== follow && !manager.resolve(value)
  const triggerText = value === follow ? followText : removed ? '指定服务已移除' : selectedService ? `${selectedService.name} · ${selectedService.model}` : value

  const [open, setOpen] = useState(false)
  const [q, filter] = useState('')
  const [active, setActive] = useState(0)
  const [pos, setPos] = useState<CSSProperties>({})
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const triggerId = useId()

  const query = q.trim().toLowerCase()
  const sorted = [...activeServices(book)].filter((s) => !serviceFilter || serviceFilter(s)).sort(
    (a, b) => Number(!!b.favorite) - Number(!!a.favorite) || a.name.localeCompare(b.name),
  )
  const tokens = query.split(/\s+/).filter(Boolean)
  const filteredGroups = tokens.length
    ? modelGroups(sorted).filter((group) => group.some((s) => {
        const hay = `${s.name} ${s.model} ${s.baseUrl}`.toLowerCase()
        return tokens.every((token) => hay.includes(token))
      }))
    : modelGroups(sorted)
  type Choice = { key: string; value: string; title: string; subtitle?: string; detail?: string; disabled?: boolean; selected?: boolean }
  const choices: Choice[] = []
  if (!query || `${followName} ${followDetail} ${followText}`.toLowerCase().includes(query)) {
    choices.push({ key: '__follow__', value: follow, title: followName, subtitle: followDetail, selected: value === follow })
  }
  if (removed) {
    choices.push({ key: '__removed__', value, title: '指定服务已移除', disabled: true, selected: true })
  }
  filteredGroups.forEach((group) => {
    const s = selectedRoute(group, value, primary?.id)
    const status = !s.managed && s.needsKey && !hasKey(s) ? ' · 待补密钥' : ''
    choices.push({
      key: modelKey(s),
      value: s.id,
      title: `${s.favorite ? '★ ' : ''}${s.model}${s.id === book.defaultId ? ' · 默认' : ''}`,
      subtitle: `${s.name}${status}`,
      detail: s.baseUrl,
      selected: s.id === value,
    })
  })
  const enabledIndexes = choices.map((c, i) => (c.disabled ? -1 : i)).filter((i) => i >= 0)
  const activeChoiceIndex = enabledIndexes.length ? enabledIndexes[Math.min(active, enabledIndexes.length - 1)] : -1

  const closeMenu = (restoreFocus: boolean) => {
    setOpen(false)
    filter('')
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
  }

  useEffect(() => { if (disabled) setOpen(false) }, [disabled])

  useLayoutEffect(() => {
    if (!open) return
    const align = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(Math.max(rect.width, 300), window.innerWidth - 24)
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
      const below = window.innerHeight - rect.bottom - 12
      const above = rect.top - 12
      const up = below < 250 && above > below
      const maxHeight = Math.max(160, Math.min(360, (up ? above : below) - 8))
      setPos(up
        ? { width, left, bottom: window.innerHeight - rect.top + 6, maxHeight }
        : { width, left, top: rect.bottom + 6, maxHeight })
    }
    align()
    inputRef.current?.focus({ preventScroll: true })
    window.addEventListener('resize', align)
    window.addEventListener('scroll', align, true)
    return () => {
      window.removeEventListener('resize', align)
      window.removeEventListener('scroll', align, true)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) closeMenu(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [open])

  const choose = (next: string) => {
    if (disabled) return
    closeMenu(true)
    onChange(next)
  }

  const onPopKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
      return
    }
    if (event.key === 'Tab') {
      closeMenu(false)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!enabledIndexes.length) return
      const current = enabledIndexes.indexOf(activeChoiceIndex)
      const nextPos = (current + (event.key === 'ArrowDown' ? 1 : -1) + enabledIndexes.length) % enabledIndexes.length
      setActive(nextPos)
      const targetId = document.getElementById(`${listId}-${enabledIndexes[nextPos]}`)
      targetId?.scrollIntoView?.({ block: 'nearest' })
      return
    }
    if (event.key === 'Enter' && activeChoiceIndex >= 0) {
      event.preventDefault()
      choose(choices[activeChoiceIndex].value)
    }
  }

  const routes = groups.find((group) => group.some((r) => r.id === value))
  return (
    <>
      <div className="model-select" ref={rootRef}>
        <label className="model-select-label" htmlFor={triggerId}>{caption}</label>
        <button
          ref={triggerRef}
          id={triggerId}
          type="button"
          className="model-select-trigger"
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-haspopup="listbox"
          aria-label={caption}
          title={triggerText}
          disabled={disabled}
          onClick={() => (open ? closeMenu(false) : (setActive(0), setOpen(true)))}
          onKeyDown={(event) => {
            if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault()
              setActive(0)
              setOpen(true)
            }
          }}
        >
          <span className="model-select-value">{triggerText}</span>
          <ChevronDown size={15} aria-hidden="true" />
        </button>
        {open && (
          <div className="model-select-pop" style={pos} onKeyDown={onPopKeyDown}>
            <div className="model-select-find">
              <Search size={14} aria-hidden="true" />
              <input
                ref={inputRef}
                type="search"
                aria-label="搜索模型"
                placeholder="搜索模型、服务或地址"
                aria-controls={listId}
                aria-activedescendant={activeChoiceIndex >= 0 ? `${listId}-${activeChoiceIndex}` : undefined}
                value={q}
                onChange={(e) => { filter(e.target.value); setActive(0) }}
              />
            </div>
            <div className="model-select-list" role="listbox" id={listId} aria-label={caption}>
              {choices.map((item, index) => (
                <button
                  key={item.key}
                  id={`${listId}-${index}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  className={`model-select-option${activeChoiceIndex === index ? ' active' : ''}`}
                  aria-selected={Boolean(item.selected)}
                  aria-disabled={item.disabled || undefined}
                  disabled={item.disabled}
                  title={item.detail || item.subtitle || item.title}
                  data-active={activeChoiceIndex === index ? 'true' : undefined}
                  onMouseMove={() => { if (!item.disabled) { const posInEnabled = enabledIndexes.indexOf(index); if (posInEnabled >= 0) setActive(posInEnabled) } }}
                  onClick={() => choose(item.value)}
                >
                  <span>
                    <strong>{item.title}</strong>
                    {item.subtitle ? <small>{item.subtitle}</small> : null}
                  </span>
                  {item.selected ? <Check size={14} aria-hidden="true" /> : null}
                </button>
              ))}
            </div>
            {!choices.length && <p className="model-select-empty">没有匹配的模型或服务</p>}
            <button type="button" className="model-select-manage" onClick={() => { setOpen(false); filter(''); manage(value || undefined) }}>
              <Settings2 size={13} aria-hidden="true" />
              管理模型服务
            </button>
          </div>
        )}
      </div>
      {routes && routes.length > 1 && (
        <details>
          <summary>高级设置</summary>
          <label>
            调用协议
            <ProtocolChoice
              current={selectedRoute(routes, value)}
              routes={routes}
              choose={onChange}
              disabled={disabled}
            />
          </label>
        </details>
      )}
    </>
  )
}

export type ChoiceOption = { value: string; label: string; hint?: string; disabled?: boolean }

export function ChoiceSelect({ value, onChange, options, label, disabled }: {
  value: string
  onChange: (value: string) => void
  options: ChoiceOption[]
  label: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [pos, setPos] = useState<CSSProperties>({})
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const triggerId = useId()
  const selected = options.find((o) => o.value === value)
  const enabledIndexes = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0)
  const activeIndex = enabledIndexes.includes(active) ? active : (enabledIndexes[0] ?? -1)

  const closeMenu = (restoreFocus: boolean) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
  }
  const choose = (next: string) => {
    if (disabled || options.find((o) => o.value === next)?.disabled) return
    onChange(next)
    closeMenu(true)
  }
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])

  useLayoutEffect(() => {
    if (!open) return
    const align = () => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.max(rect.width, 160)
      const below = window.innerHeight - rect.bottom - 12
      const above = rect.top - 12
      const upwards = below < 180 && above > below
      setPos({
        width,
        left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
        ...(upwards
          ? { bottom: window.innerHeight - rect.top + 4, top: 'auto' as const, maxHeight: Math.min(300, Math.max(120, above - 4)) }
          : { top: rect.bottom + 4, bottom: 'auto' as const, maxHeight: Math.min(300, Math.max(120, below - 4)) }),
      })
    }
    align()
    popRef.current?.focus({ preventScroll: true })
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) closeMenu(false)
    }
    window.addEventListener('resize', align)
    window.addEventListener('scroll', align, true)
    document.addEventListener('pointerdown', onDown)
    return () => {
      window.removeEventListener('resize', align)
      window.removeEventListener('scroll', align, true)
      document.removeEventListener('pointerdown', onDown)
    }
  }, [open])

  const onPopKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
      return
    }
    if (event.key === 'Tab') { closeMenu(false); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!enabledIndexes.length) return
      const nextPos = (enabledIndexes.indexOf(activeIndex) + (event.key === 'ArrowDown' ? 1 : -1) + enabledIndexes.length) % enabledIndexes.length
      setActive(enabledIndexes[nextPos])
      return
    }
    if (event.key === 'Enter' && activeIndex >= 0) {
      event.preventDefault()
      choose(options[activeIndex].value)
    }
  }

  return (
    <div className="model-select choice-select" ref={rootRef}>
      <label className="model-select-label" htmlFor={triggerId}>{label}</label>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className="model-select-trigger"
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-haspopup="listbox"
        aria-label={label}
        title={selected?.label}
        disabled={disabled}
        onClick={() => {
          if (open) closeMenu(false)
          else {
            const current = enabledIndexes.indexOf(options.findIndex((o) => o.value === value))
            setActive(enabledIndexes[current >= 0 ? current : 0] ?? 0)
            setOpen(true)
          }
        }}
        onKeyDown={(event) => {
          if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault()
            const current = options.findIndex((o) => o.value === value)
            setActive(current >= 0 ? current : (enabledIndexes[0] ?? 0))
            setOpen(true)
          }
        }}
      >
        <span className="model-select-value">{selected?.label ?? value}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {open && (
        <div ref={popRef} tabIndex={-1} className="model-select-pop" style={pos} onKeyDown={onPopKeyDown}>
          <div className="model-select-list" role="listbox" id={listId} aria-label={label}>
            {options.map((item, index) => (
              <button
                key={item.value}
                type="button"
                role="option"
                tabIndex={-1}
                className={`model-select-option${activeIndex === index ? ' active' : ''}`}
                aria-selected={item.value === value}
                aria-disabled={item.disabled || undefined}
                disabled={item.disabled}
                data-active={activeIndex === index ? 'true' : undefined}
                onMouseMove={() => { if (!item.disabled) setActive(index) }}
                onClick={() => choose(item.value)}
              >
                <span>
                  <strong>{item.label}</strong>
                  {item.hint ? <small>{item.hint}</small> : null}
                </span>
                {item.value === value ? <Check size={14} aria-hidden="true" /> : null}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

export function ModelMenu({
  value,
  choose,
  manage,
  project,
  remember,
}: {
  project?: Project
  remember: (model?: string) => void
  value: string
  choose: (ref: string) => void
  manage: () => void
}) {
  const { book, manager } = useModels()
  const [q, filter] = useState('')
  const current = manager.resolve(value)
  const [routesVisible, showRoutes] = useState(false)
  const query = q.trim().toLowerCase()
  const items = modelGroups(
    activeServices(book).sort(
      (a, b) => Number(!!b.favorite) - Number(!!a.favorite) || a.name.localeCompare(b.name),
    ),
    query,
  )
  return (
    <div className="options-pop">
      {(!current || (current.needsKey && !hasKey(current))) && (
        <p className="model-note">
          {current
            ? '当前连接没有可用凭据，可选择其他模型或管理此连接。'
            : '选好模型后再发送。浏览、编辑和本机制作不需要连接。'}
        </p>
      )}
      <div className="find">
        <Search />
        <input
          autoFocus
          aria-label="搜索模型"
          placeholder="搜索模型或服务"
          value={q}
          onChange={(e) => filter(e.target.value)}
        />
      </div>
      <div className="model-follow">
        <button
          className="link"
          disabled={!book.defaultId}
          aria-pressed={value === 'default'}
          onClick={() => choose('default')}
        >
          {value === 'default' && <Check />}跟随默认{manager.resolve('default') ? ' · ' + manager.resolve('default')!.model : ''}
        </button>
        {items.some((group) => group.length > 1) && (
          <button
            className="link"
            aria-expanded={routesVisible}
            onClick={() => showRoutes(!routesVisible)}
          >
            {routesVisible ? '隐藏协议' : '选择协议'}
          </button>
        )}
        <button className="link" onClick={manage}>
          <Settings2 />
          管理模型
        </button>
      </div>
      {items.map((routes) => {
        const s = selectedRoute(routes, value, book.defaultId)
        return (
          <div className="route-menu-row" key={modelKey(s)}>
            <button
              type="button"
              title={s.baseUrl}
              aria-pressed={s.id === value}
              onClick={() => choose(s.id)}
            >
              <span>
                {s.favorite ? '★ ' : ''}
                {s.model} {s.id === book.defaultId && <small>默认</small>}
                <em>
                  {s.name}
                  {s.managed
                    ? ''
                    : s.needsKey && !hasKey(s)
                      ? ' · 待补密钥'
                      : lastProbe(s)
                        ? ' · 测试' + lastProbe(s)
                        : ' · 未测试'}
                </em>
              </span>
              {s.id === value && <Check />}
            </button>
            {routesVisible && routes.length > 1 && (
              <ProtocolChoice routes={routes} current={s} choose={choose} />
            )}
          </div>
        )
      })}
      {!items.length && <p>没有匹配的模型</p>}
      {project && !query && (
        <div className="project-default">
          <span>
            项目新聊天 ·{' '}
            {project.preferred ? (manager.resolve(project.preferred)?.model ?? '已失效') : '跟随全局'}
          </span>
          {manager.resolve(value) && manager.resolve(value)?.id !== project.preferred && (
            <button className="link" onClick={() => remember(manager.resolve(value)?.id)}>
              固定当前模型
            </button>
          )}
          {project.preferred && (
            <button className="link" onClick={() => remember()}>
              取消固定
            </button>
          )}
        </div>
      )}
    </div>
  )
}
