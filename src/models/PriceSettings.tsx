import { useLayoutEffect, useRef, useState } from 'react'
import { DraftActions } from '../DraftActions'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { ArrowLeft } from 'lucide-react'
import { Dialog } from '../Dialog'
import {
  measureNames as names,
  measures,
  currencies,
  currencyNames,
  symbols,
  type Currency,
  saveRates,
  settings,
  type Rates,
  type PriceReference,
} from '../chat/usage'
import { modelKey, modelGroups, type Service } from './services'
import { PriceSources, failure } from './PriceSources'
import { PriceLookup, formatRates } from './PriceLookup'
import type { Sources, Source, Market } from './priceCatalog'
import './prices.css'

type Draft = Record<keyof Rates, string>
function draft(r: Rates): Draft {
  return {
    input: r.input?.toString() ?? '',
    output: r.output?.toString() ?? '',
    read: r.read?.toString() ?? '',
    write: r.write?.toString() ?? '',
  }
}
type Props = { items: Service[]; initial: string | null; back: () => void; close: () => void }
export function PriceSettings({ items, initial, back, close }: Props) {
  const [id, select] = useState(initial)
  const [filter, search] = useState('')
  const [sources, load] = useState<Sources>()
  const [error, fail] = useState('')
  useLayoutEffect(() => {
    if (!isTauri()) return
    let mounted = true
    invoke<Sources>('model_prices', { request: { kind: 'sources' } })
      .then((data) => {
        if (mounted) load(data)
      })
      .catch((e) => {
        if (mounted) fail(failure(e))
      })
    return () => {
      mounted = false
    }
  }, [])
  function update(market: Market, source: Source) {
    load((previous) => previous && { ...previous, [market]: source })
  }
  const [dirty, mark] = useState(false)
  const [pending, ask] = useState<() => void>()
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    list.current
      ?.querySelector('[aria-pressed="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [id, filter])
  const current = items.find((s) => s.id === id) ?? items[0]
  const currentKey = current && modelKey(current)
  useLayoutEffect(() => {
    mark(false)
    ask(undefined)
  }, [currentKey])
  const models = modelGroups(items, filter).map((routes) => routes[0])
  function guard(action: () => void) {
    if (dirty) ask(() => action)
    else action()
  }
  return (
    <Dialog title="模型价格" close={() => (pending ? ask(undefined) : guard(close))}>
      <div className="service-settings price-settings">
        <div className="service-list" inert={!!pending}>
          <button className="sub" onClick={() => guard(back)}>
            <ArrowLeft />
            模型服务
          </button>
          <input
            type="search"
            value={filter}
            onChange={(e) => search(e.target.value)}
            aria-label="搜索接入模型"
            placeholder="搜索服务、模型"
          />
          <div className="price-results" ref={list}>
            {!models.length && <p>没有匹配的模型</p>}
            {models.map((s) => (
              <button
                key={modelKey(s)}
                aria-pressed={modelKey(s) === currentKey}
                title={s.name + ' / ' + s.model}
                onClick={() => {
                  if (modelKey(s) !== currentKey) guard(() => select(s.id))
                }}
              >
                <span>
                  <b>{s.model}</b>
                </span>
                <span>{s.name}</span>
              </button>
            ))}
          </div>
        </div>
        {current ? (
          <PriceEditor
            key={currentKey}
            service={current}
            sources={sources}
            update={update}
            error={error}
            mark={mark}
            dirty={dirty}
            pending={!!pending}
            cancel={() => ask(undefined)}
            leave={() => {
              mark(false)
              ask(undefined)
              pending?.()
            }}
          />
        ) : (
          <div className="service-detail price-editor">
            <div className="service-fields">
              <h3>还没有接入模型</h3>
              <p>请先返回模型服务并添加连接。</p>
              {sources && <PriceSources sources={sources} initial="cn" onUpdate={update} close={back} />}
              {error && <p role="alert">{error}</p>}
            </div>
          </div>
        )}
      </div>
    </Dialog>
  )
}

function PriceEditor({
  service,
  sources,
  update,
  error,
  mark,
  dirty,
  pending,
  cancel,
  leave,
}: {
  service: Service
  sources?: Sources
  update: (market: Market, source: Source) => void
  error: string
  mark: (v: boolean) => void
  dirty: boolean
  pending: boolean
  cancel: () => void
  leave: () => void
}) {
  const [saved, save] = useState(() => settings(service))
  const [currency, pick] = useState(saved.currency)
  const [values, set] = useState(() => draft(saved.rates))
  const [ref, setRef] = useState(saved.reference)
  const previous = useRef<{ values: Draft; ref?: PriceReference } | undefined>(undefined)
  const [reset, refresh] = useState(0)
  const [receipt, note] = useState('')
  const [issue, warn] = useState('')
  function edit(next: Draft, unit: Currency, reference?: PriceReference) {
    set(next)
    setRef(reference)
    const original = draft(saved.rates)
    const changed = (fields: Draft, originalUnit: boolean) =>
      measures.some((k) => fields[k] !== (originalUnit ? original[k] : ''))
    mark(
      changed(next, unit === saved.currency) ||
        reference !== (unit === saved.currency ? saved.reference : undefined) ||
        (!!previous.current &&
          (changed(previous.current.values, unit !== saved.currency) ||
            previous.current.ref !== (unit !== saved.currency ? saved.reference : undefined))),
    )
    warn('')
    note('')
  }
  function switchCurrency(unit: Currency) {
    if (unit === currency) return
    const otherDraft = previous.current
    previous.current = { values, ref }
    pick(unit)
    edit(otherDraft?.values ?? draft({}), unit, otherDraft?.ref)
    if (!otherDraft && measures.some((k) => values[k] !== '')) {
      note(
        '请填写' +
          currencyNames[unit] +
          '单价或使用参考价。切回' +
          currencyNames[currency] +
          '可查看原值。',
      )
    }
  }
  function fill(rates: Rates, reference: PriceReference) {
    edit(draft(rates), currency, reference)
    note('已填入 ' + reference.provider + ' 参考价，可调整后保存。')
  }
  return (
    <form
      className="service-detail price-editor"
      onInvalid={cancel}
      onSubmit={(event) => {
        event.preventDefault()
        try {
          const rates: Rates = {}
          for (const k of measures) if (values[k] !== '') rates[k] = Number(values[k])
          saveRates(service, rates, currency, ref)
          save({ rates, currency, reference: ref })
          previous.current = undefined
          set(draft(rates))
          mark(false)
          note('价格已保存，将用于新请求。')
          warn('')
          if (pending) leave()
        } catch {
          cancel()
          warn('无法保存，请检查单价和本机存储。')
        }
      }}
    >
      <div className="service-fields" inert={pending}>
        <h3>{service.model}</h3>
        <p>
          {service.name} · {service.baseUrl}
        </p>
        <div className="price-title">
          <div className="currency-picker" role="group" aria-label="计价币种">
            {currencies.map((c) => (
              <button
                type="button"
                key={c}
                aria-pressed={c === currency}
                onClick={() => switchCurrency(c)}
              >
                {currencyNames[c]} {symbols[c]}
              </button>
            ))}
          </div>
        </div>
        {error && <p role="alert">{error}</p>}
        {sources && (
          <PriceLookup
            key={currency + reset}
            currency={currency}
            model={service.model}
            sources={sources}
            update={update}
            fill={fill}
          />
        )}
        {ref && (
          <details className="price-reference">
            <summary>
              {ref.adjusted ? '已调整' : '参考价'} · {ref.source} · {ref.provider} / {ref.model}
            </summary>
            <p>
              {ref.currency} / 百万 Token · {formatRates(ref.original, ref.currency)}
            </p>
            <p>
              获取于 {new Date(ref.fetched).toLocaleString()} · 核查日期 {ref.checked || '未知'} ·{' '}
              {ref.conditions || '基础价'}
              {ref.fx && ' · 1 USD = ' + ref.fx.rate + ' CNY · ' + ref.fx.date}
            </p>
            <button type="button" className="link" onClick={() => edit(values, currency, undefined)}>
              移除出处，改为手动填写
            </button>
          </details>
        )}
        <div className="price-title">
          <strong>每百万 Token 单价（{currency}）</strong>
        </div>
        <div className="price-pair">
          {measures.map((k) => {
            const required = k === 'input' || k === 'output'
            return (
              <label key={k}>
                {names[k]}
                <input
                  type="number"
                  min="0"
                  max="1000000000"
                  step="any"
                  required={required}
                  aria-label={names[k]}
                  value={values[k]}
                  placeholder={required ? '未设置' : '同输入'}
                  onChange={(e) => {
                    const next = { ...values, [k]: e.target.value }
                    edit(
                      next,
                      currency,
                      ref && (next.input || next.output) ? { ...ref, adjusted: true } : undefined,
                    )
                  }}
                />
              </label>
            )
          })}
        </div>
        <p>缓存价留空时按输入价计算。同一连接下各协议共用单价，仅影响新请求。</p>
      </div>
      <footer>
        {pending ? (
          <DraftActions
            message={values.input && values.output ? '价格尚未保存' : '有未保存的单价，请补全或切回原币种'}
            keepEditing={cancel}
            discard={leave}
          >
            <button type="submit" className="primary" disabled={!values.input || !values.output}>
              保存并继续
            </button>
          </DraftActions>
        ) : (
          <>
            <span role={issue ? 'alert' : 'status'}>{issue || receipt}</span>
            {dirty && (
              <button
                type="button"
                className="sub"
                onClick={() => {
                  set(draft(saved.rates))
                  setRef(saved.reference)
                  refresh((r) => r + 1)
                  pick(saved.currency)
                  previous.current = undefined
                  note('')
                  warn('')
                  mark(false)
                }}
              >
                还原
              </button>
            )}
            <button className="primary" disabled={!dirty || !values.input || !values.output}>
              保存价格
            </button>
          </>
        )}
      </footer>
    </form>
  )
}
