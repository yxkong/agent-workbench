import { useState } from 'react'
import { Check } from 'lucide-react'
import { modelGroups, modelKey, protocols, type Service } from './services'

export function ProtocolChoice({
  routes,
  current,
  choose,
  disabled,
}: {
  disabled?: boolean
  routes: Service[]
  current: Service
  choose: (id: string) => void
}) {
  if (routes.length === 1) return <span className="route-only">{protocols[current.protocol].label}</span>
  return (
    <select
      className="route-choice"
      disabled={disabled}
      aria-label={current.model + ' 调用协议'}
      value={current.id}
      onChange={(e) => choose(e.target.value)}
    >
      {routes.map((s) => (
        <option key={s.id} value={s.id}>
          {protocols[s.protocol].label}
        </option>
      ))}
    </select>
  )
}

function PreferredRow({
  routes,
  preferred,
  prefer,
}: {
  routes: Service[]
  preferred: string | null
  prefer: (id: string) => void
}) {
  const [selection, select] = useState('')
  const current =
    routes.find((s) => s.id === selection) ?? routes.find((s) => s.id === preferred) ?? routes[0]
  const active = current.id === preferred
  return (
    <div className="route-row" data-active={active}>
      <b title={current.model}>{current.model}</b>
      <ProtocolChoice routes={routes} current={current} choose={select} />
      <button
        type="button"
        className="link"
        aria-pressed={active}
        aria-label={
          current.model +
          ' · ' +
          protocols[current.protocol].label +
          (active ? ' 已是默认' : ' 设为默认')
        }
        disabled={active}
        onClick={() => prefer(current.id)}
      >
        {active ? (
          <>
            <Check />
            默认
          </>
        ) : (
          '设为默认'
        )}
      </button>
    </div>
  )
}

export function PreferredModels({ items, prefer, defaultId }: { items: Service[]; prefer: (id: string) => void; defaultId?: string | null }) {
  const [query, search] = useState('')
  const groups = modelGroups(items, query)
  return (
    <>
      <input
        type="search"
        value={query}
        onChange={(e) => search(e.target.value)}
        aria-label="搜索模型或协议"
        placeholder="搜索模型或协议"
      />
      <div className="route-list">
        {!groups.length && <p>未找到匹配的模型或协议。</p>}
        {groups.map((routes) => (
          <PreferredRow
            key={modelKey(routes[0])}
            routes={routes}
            preferred={defaultId ?? null}
            prefer={prefer}
          />
        ))}
      </div>
    </>
  )
}
