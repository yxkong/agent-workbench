import { createContext, useContext, useState } from 'react'
import { ChartNoAxesColumn } from 'lucide-react'
import { Dialog } from '../Dialog'
import type { Controller } from './useDesk'
import type { Turn } from './state'
import {
  measureNames as names,
  measures,
  dailyRows,
  budgets,
  currencies,
  symbols,
  byCurrency,
  type Currency,
  total,
  usage,
  today,
  type Sample,
} from './usage'

export const ChargeContext = createContext<{
  scope: string
  owner: string
  check: (id: string, origin: string) => Promise<string>
} | null>(null)
const number = (n: number | null) => (n === null ? '未知' : n.toLocaleString('zh-CN'))
function amounts(rows: Sample[]) {
  return (
    currencies
      .map((c) => {
        const value = total(byCurrency(rows, c), 'estimate')
        return value === null ? '' : money(value, c)
      })
      .filter(Boolean)
      .join(' · ') || '费用未知'
  )
}
const money = (n: number | null, currency: Currency = 'CNY') =>
  n === null
    ? '费用未知'
    : '估算 ' +
      symbols[currency] +
      n.toLocaleString('zh-CN', { maximumFractionDigits: 10, minimumFractionDigits: 2 })
function Summary({ rows }: { rows: Sample[] }) {
  return (
    <div className="meter-grid">
      {measures.map((k) => (
        <span key={k}>
          {names[k]}
          <b>{number(total(rows, k))}</b>
        </span>
      ))}
    </div>
  )
}
function Check({ id, origin }: { id: string; origin: string }) {
  const site = useContext(ChargeContext)
  const [mark, set] = useState('')
  if (!site) return null
  return (
    <button
      type="button"
      className="link"
      disabled={mark === '核对中…'}
      onClick={async () => {
        set('核对中…')
        try {
          set(await site.check(id, origin))
        } catch {
          set('未匹配授权站点记录 · 重试')
        }
      }}
    >
      {mark || '核对站点消费'}
    </button>
  )
}
export function TurnUsage({ turn }: { turn: Turn }) {
  const site = useContext(ChargeContext)
  if (!turn.usage?.length) return null
  const rows = turn.usage
  let origin = ''
  try {
    const [, base, , , owner] = JSON.parse(turn.target)
    if (!owner || site?.owner === owner) origin = new URL(base).origin
  } catch {
    /* old target */
  }
  const input = total(rows, 'input'),
    output = total(rows, 'output')
  return (
    <details className="meter-turn">
      <summary>
        {rows.length} 次调用 ·{' '}
        {input === null || output === null ? 'Token 未知' : number(input + output) + ' Tokens'} ·{' '}
        {amounts(rows)}
      </summary>
      <Summary rows={rows} />
      {rows.map((row, i) => (
        <div className="meter-call" key={i}>
          <span>
            #{i + 1}　输入 {number(row.input)} · 输出 {number(row.output)} ·{' '}
            {money(row.estimate, row.currency)}
          </span>
          {row.requestId && <code>{row.requestId}</code>}
          {row.requestId && origin && row.site && (
            <Check key={site?.scope} id={row.requestId} origin={origin} />
          )}
        </div>
      ))}
      {site && <small>核对结果仅在本窗口展示。站点消费以记录为准，不与估算相加。</small>}
    </details>
  )
}
function UsageSection({ title, rows }: { title: string; rows: Sample[] }) {
  const priced = rows.filter((v) => v.estimate !== null)
  const missing = rows.length - priced.length
  return (
    <section>
      <div className="meter-heading">
        <strong>{title}</strong>
        <span>{rows.length} 次调用</span>
        {rows.length > 0 && <b>{amounts(priced)}</b>}
      </div>
      {rows.length > 0 && <Summary rows={rows} />}
      {missing > 0 && <p>{missing} 次缺少单价或统计，未计入估算。</p>}
    </section>
  )
}
export function Meter({ c }: { c: Controller }) {
  const [open, show] = useState(false)
  const { thread, data } = c
  const all = usage(data.threads.flatMap((t) => t.turns))
  const limits = budgets()
  const over = currencies
    .filter((c) => limits[c] && today(all, new Date(), c).sum >= limits[c]!)
    .join(' / ')
  return (
    <>
      <button
        type="button"
        className={'mini meter-button' + (over ? ' exceeded' : '')}
        title="用量与费用"
        aria-label="用量与费用"
        onClick={() => show(true)}
      >
        <ChartNoAxesColumn />
      </button>
      {over && (
        <span className="meter-warning" role="status">
          {over} 已达每日提醒金额
        </span>
      )}
      {open && (
        <Dialog title="用量与费用" close={() => show(false)}>
          <div className="meter-form modal-body">
            <UsageSection title="本次聊天" rows={usage(thread.turns)} />
            <UsageSection title="今日使用" rows={dailyRows(all)} />
            <p>输入包含缓存。今日统计本机保留的聊天，费用按请求时的单价估算。</p>
          </div>
        </Dialog>
      )}
    </>
  )
}
