import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Download, SlidersHorizontal } from 'lucide-react'
import {
  measures,
  measureNames,
  symbols,
  type PriceReference,
  type Rates,
  type Currency,
} from '../chat/usage'
import { PriceSources, failure } from './PriceSources'
import {
  convert,
  label,
  markets,
  matches,
  reference,
  type Market,
  type Source,
  type Sources,
  type Directory,
  type Quote,
  type Exchange,
} from './priceCatalog'

export function formatRates(values: Partial<Record<keyof Rates, number | null>>, currency: Currency) {
  return measures
    .filter((k) => values[k] != null)
    .map((k) => measureNames[k] + ' ' + symbols[currency] + values[k])
    .join(' · ')
}

type Props = {
  model: string
  currency: Currency
  sources: Sources
  update: (market: Market, source: Source) => void
  fill: (values: Rates, ref: PriceReference) => void
}
export function PriceLookup({ sources, update, ...props }: Props) {
  const [market, pick] = useState<Market>(props.currency === 'CNY' ? 'cn' : 'global')
  const [managing, manage] = useState(false)
  const source = sources[market]
  return (
    <div
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault()
      }}
    >
      {managing ? (
        <PriceSources initial={market} sources={sources} onUpdate={update} close={() => manage(false)} />
      ) : (
        <Lookup key={market + source.revision} {...props} market={market} source={source}>
          <select
            aria-label="选择价格目录"
            value={market}
            onChange={(e) => pick(e.target.value as Market)}
          >
            {(['cn', 'global'] as const).map((m) => (
              <option key={m} value={m}>
                {markets[m]} · {label(sources[m])} · {sources[m].currency}
                {!sources[m].enabled ? '（停用）' : ''}
              </option>
            ))}
          </select>
          <button className="link" type="button" onClick={() => manage(true)}>
            <SlidersHorizontal />
            价格来源
          </button>
        </Lookup>
      )}
    </div>
  )
}

// Parent keys bind the lifetime of results to modelKey, target currency, market and source revision.
function Lookup({
  market,
  source,
  model,
  currency,
  fill,
  children,
}: Omit<Props, 'sources' | 'update'> & {
  market: Market
  source: Source
  children: React.ReactNode
}) {
  const [dir, setDir] = useState<Directory>()
  const [busy, loading] = useState(false)
  const [error, fail] = useState('')
  const [expanded, expand] = useState(true)
  const [query, find] = useState(model)
  const [limit, show] = useState(100)
  const [chosen, choose] = useState('')
  const seq = useRef(0)
  useLayoutEffect(
    () => () => {
      seq.current++
    },
    [],
  )
  async function lookup() {
    const id = ++seq.current
    loading(true)
    fail('')
    choose('')
    setDir(undefined)
    expand(true)
    show(100)
    try {
      const result = await invoke<Directory>('model_prices', {
        request: { kind: 'lookup', market, revision: source.revision },
      })
      if (seq.current !== id) return
      if (
        result.market !== market ||
        result.revision !== source.revision ||
        result.currency !== source.currency
      )
        throw '价格来源已变更，请重新查价。'
      setDir(result)
    } catch (e) {
      if (seq.current === id) fail(failure(e))
    } finally {
      if (seq.current === id) loading(false)
    }
  }
  const results = useMemo(() => (dir ? matches(dir.quotes, query) : []), [dir, query])
  const visible = Math.max(limit, results.filter((q) => q.model === query.trim()).length)
  const selected = chosen === '' ? undefined : results[Number(chosen)]
  return (
    <>
      <div className="price-title price-directory">
        {children}
        <button
          className="sub"
          type="button"
          disabled={busy || !source.enabled}
          onClick={() => (dir ? expand(!expanded) : lookup())}
        >
          <Download />
          {busy ? '正在获取…' : dir ? (expanded ? '收起参考价' : '查看参考价') : '获取参考价'}
        </button>
      </div>
      {(!source.enabled || error) && (
        <p role="alert">
          {error || (source.broken ? '来源配置损坏，请恢复预设。' : '该来源已停用。')}{' '}
          可切换来源或手动填写。
        </p>
      )}
      {dir && expanded && (
        <div className="price-lookup">
          <div className="price-title">
            <strong>
              {label(source)} · {dir.quotes.length} 条报价
            </strong>
            <button className="link" type="button" onClick={lookup}>
              刷新报价
            </button>
          </div>
          <p>
            获取于 {new Date(dir.fetched).toLocaleString()} · 跳过 {dir.skipped} 条 · 仅供本机估算
          </p>
          <div className="price-source">
            <input
              type="search"
              aria-label="搜索参考模型"
              value={query}
              placeholder="搜索模型或供应商"
              onChange={(e) => {
                show(100)
                find(e.target.value)
                choose('')
              }}
            />
            <select aria-label="参考来源" value={chosen} onChange={(e) => choose(e.target.value)}>
              <option value="" disabled>
                {results.length ? '选择供应商和模型' : '未找到报价'}
              </option>
              {results.slice(0, visible).map((q, i) => (
                <option value={i} key={i}>
                  {q.provider} ({q.slug}) · {q.model} · {q.input} / {q.output} {q.conditions}
                </option>
              ))}
            </select>
          </div>
          {!dir.quotes.some((q) => q.model === model) && (
            <p>没有与当前模型 ID 完全相同的报价。请核对型号、切换来源或手动填写。</p>
          )}
          {results.length > visible && (
            <button className="link" type="button" onClick={() => show(visible + 100)}>
              显示更多报价（{visible} / {results.length}）
            </button>
          )}
          {selected && (
            <Offer
              key={chosen}
              quote={selected}
              dir={dir}
              currency={currency}
              source={source}
              fill={(values, ref) => {
                fill(values, ref)
                expand(false)
              }}
            />
          )}
        </div>
      )}
    </>
  )
}

function Offer({
  quote: q,
  dir,
  source,
  currency,
  fill,
}: {
  quote: Quote
  dir: Directory
  source: Source
  currency: Currency
  fill: Props['fill']
}) {
  const [fx, setFX] = useState<Exchange>()
  const [manual, edit] = useState('')
  const [error, fail] = useState('')
  const [busy, loading] = useState(false)
  const seq = useRef(0)
  useLayoutEffect(
    () => () => {
      seq.current++
    },
    [],
  )
  async function fetchRate() {
    const id = ++seq.current
    loading(true)
    fail('')
    try {
      const result = await invoke<Exchange>('model_prices', { request: { kind: 'exchange' } })
      if (seq.current === id) setFX(result)
    } catch (e) {
      if (seq.current === id) fail(failure(e))
    } finally {
      if (seq.current === id) loading(false)
    }
  }
  const different = dir.currency !== currency
  const rate = fx?.rate ?? (/^(?:\d+\.?\d*|\.\d+)$/.test(manual.trim()) ? Number(manual) : NaN)
  const converted = convert(q, dir.currency, currency, rate)
  return (
    <>
      <strong>
        {q.provider} ({q.slug}) · {q.model}
      </strong>
      <p className="price-original">
        {dir.currency} / 百万 Token · {formatRates(q, dir.currency)}
      </p>
      <p>
        核查日期 {q.checked || '未知'} · {q.conditions || '基础价'}
        {q.sourceLevel && ' · 来源等级 ' + q.sourceLevel}
      </p>
      {q.sourceUrl && <p>报价依据 · {q.sourceUrl}</p>}
      {different && (
        <>
          <div className="price-title">
            <label>
              1 USD ={' '}
              <input
                type="text"
                inputMode="decimal"
                aria-label="美元兑人民币"
                value={fx?.rate ?? manual}
                placeholder="填写汇率"
                onChange={(e) => {
                  seq.current++
                  loading(false)
                  fail('')
                  setFX(undefined)
                  edit(e.target.value)
                }}
              />{' '}
              CNY
            </label>
            <button type="button" className="link" disabled={busy} onClick={fetchRate}>
              {busy ? '获取中…' : '获取汇率'}
            </button>
          </div>
          {error && <p role="alert">{error} 可手动填写汇率。</p>}
          <p>
            {fx ? 'Frankfurter · ' + fx.date : manual ? '用户设置' : '请获取或填写正汇率'} ·{' '}
            {dir.currency === 'USD' ? '美元乘汇率' : '人民币除以汇率'}
          </p>
          {converted ? (
            <p className="price-preview">
              {currency} / 百万 Token · {formatRates(converted, currency)}
            </p>
          ) : manual || fx ? (
            <p role="alert">汇率无效或换算后单价超出范围。</p>
          ) : null}
        </>
      )}
      <div className="price-title">
        <span>
          {q.read == null || q.write == null ? '缺失的缓存价将清空，按输入价估算。' : '将替换四项单价。'}
        </span>
        <button
          className="sub"
          type="button"
          disabled={busy || !converted}
          onClick={() =>
            converted &&
            fill(
              converted,
              reference(dir, source, q, different ? (fx ?? { rate, date: '用户设置' }) : undefined),
            )
          }
        >
          填入参考价
        </button>
      </div>
    </>
  )
}
