import { useLayoutEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { Currency } from '../chat/usage'
import { markets, label, type Market, type Sources, type Source } from './priceCatalog'

type Preview = {
  host: string
  providers: number
  valid: number
  skipped: number
  sample: { provider: string; model: string; input: number; output: number }
  token?: string
}

export const failure = (error: unknown) =>
  typeof error === 'string' ? error : '暂时无法读取价格来源，请重试或手动填写。'

type Props = {
  sources: Sources
  onUpdate: (market: Market, source: Source) => void
}

export function PriceSources({
  sources,
  onUpdate,
  initial,
  close,
}: Props & { initial: Market; close: () => void }) {
  const [market, change] = useState(initial)
  const [saving, writing] = useState(false)
  return (
    <section className="price-lookup price-management" aria-label="管理价格来源">
      <div className="price-title">
        <strong>价格来源</strong>
        <button className="link" type="button" disabled={saving} onClick={close}>
          返回查价
        </button>
      </div>
      <p>只获取公开报价，不更改模型连接或已保存的价格。</p>
      <div className="price-markets">
        {(['cn', 'global'] as const).map((m) => {
          const item = sources[m]
          return (
            <button
              key={m}
              type="button"
              disabled={saving}
              aria-pressed={market === m}
              onClick={() => change(m)}
            >
              <strong>
                {markets[m]} · {item.currency}
              </strong>
              <span>
                {label(item)}
                {!item.enabled && !item.broken && ' · 已停用'}
              </span>
            </button>
          )
        })}
      </div>
      <SourceForm
        key={market}
        market={market}
        source={sources[market]}
        saving={saving}
        writing={writing}
        onUpdate={onUpdate}
      />
    </section>
  )
}

type Change = { kind: 'enable'; enabled: boolean } | { kind: 'save'; token: string } | { kind: 'reset' }
function SourceForm({
  market,
  source,
  saving,
  writing,
  onUpdate,
}: {
  market: Market
  source: Source
  saving: boolean
  writing: (v: boolean) => void
  onUpdate: Props['onUpdate']
}) {
  const [editing, edit] = useState(false)
  const [url, address] = useState('')
  const [currency, unit] = useState<Currency | ''>('')
  const [preview, show] = useState<Preview>()
  const [error, fail] = useState('')
  const [notice, notify] = useState('')
  const [testing, busy] = useState(false)
  const seq = useRef(0)
  useLayoutEffect(
    () => () => {
      seq.current++
    },
    [],
  )
  function invalidate() {
    seq.current++
    busy(false)
    show(undefined)
    fail('')
    notify('')
  }
  const revision = source.revision
  async function test() {
    invalidate()
    const id = seq.current
    busy(true)
    try {
      const result = await invoke<Preview>('model_prices', {
        request: { kind: 'test', market, revision, ...(editing ? { url: url.trim(), currency } : {}) },
      })
      if (id === seq.current) show(result)
    } catch (e) {
      if (id === seq.current) fail(failure(e))
    } finally {
      if (id === seq.current) busy(false)
    }
  }
  async function update(change: Change) {
    writing(true)
    fail('')
    try {
      const next = await invoke<Source>('model_prices', {
        request: { kind: 'update', market, revision, change },
      })
      onUpdate(market, next)
      invalidate()
      edit(false)
      notify(change.kind === 'reset' ? '已恢复预设' : next.enabled ? '来源已启用' : '来源已停用')
    } catch (e) {
      fail(failure(e))
    } finally {
      writing(false)
    }
  }
  const custom = source.origin === 'custom'
  return (
    <>
      {editing ? (
        <>
          <p>
            使用 models.dev 格式的公开 HTTPS 目录。仅支持 api.json 或 catalog.json
            结构，每次测试只读取这一个地址。
          </p>
          <label>
            目录地址
            <input
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              maxLength={2048}
              aria-label="目录地址"
              placeholder="https://example.com/api.json"
              value={url}
              disabled={saving}
              onChange={(e) => {
                invalidate()
                address(e.target.value)
              }}
            />
          </label>
          <label>
            原始报价单位
            <select
              aria-label="原始报价单位"
              value={currency}
              disabled={saving}
              onChange={(e) => {
                invalidate()
                unit(e.target.value as Currency)
              }}
            >
              <option value="">请选择原币</option>
              <option value="CNY">人民币 CNY / 百万 Token</option>
              <option value="USD">美元 USD / 百万 Token</option>
            </select>
          </label>
        </>
      ) : source.broken ? (
        <p role="alert">来源配置损坏，请恢复预设或重新配置。</p>
      ) : (
        <>
          <p>
            {custom ? '自定义' : source.origin === 'product' ? '产品预设' : '内置预设'} ·{' '}
            {source.format === 'yysi' ? 'YYSI 人民币快照，仅覆盖部分模型' : 'models.dev 格式'} ·{' '}
            {source.currency} / 百万 Token
          </p>
          <p>{source.url}</p>
        </>
      )}
      {preview && (
        <div className="price-preview" role="status">
          <strong>
            {preview.host} · {preview.providers} 家供应商 · {preview.valid} 条有效报价 · 跳过{' '}
            {preview.skipped} 条
          </strong>
          <p>
            示例 · {preview.sample.provider} / {preview.sample.model} · 输入 {preview.sample.input} ·
            输出 {preview.sample.output} {editing ? currency : source.currency} / 百万 Token
          </p>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <div className="price-title">
        {(editing || !source.broken) && (
          <button
            type="button"
            className="sub"
            disabled={testing || saving || (editing && (!url.trim() || !currency))}
            onClick={test}
          >
            {testing ? '测试中…' : '测试来源'}
          </button>
        )}
        {editing ? (
          <>
            <button
              type="button"
              className="link"
              disabled={saving}
              onClick={() => {
                invalidate()
                edit(false)
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="sub"
              disabled={saving || !preview?.token || !preview.valid}
              onClick={() => preview?.token && update({ kind: 'save', token: preview.token })}
            >
              保存并启用
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="link"
              disabled={saving}
              onClick={() => {
                invalidate()
                edit(true)
                address(custom ? source.url : '')
                unit(custom ? source.currency : '')
              }}
            >
              自定义目录
            </button>
            {!source.broken && (
              <button
                type="button"
                className="link"
                disabled={testing || saving}
                onClick={() => update({ kind: 'enable', enabled: !source.enabled })}
              >
                {source.enabled ? '停用' : '启用'}
              </button>
            )}
            {(custom || !source.enabled) && (
              <button
                type="button"
                className="link"
                disabled={testing || saving}
                onClick={() => update({ kind: 'reset' })}
              >
                恢复预设
              </button>
            )}
          </>
        )}
      </div>
    </>
  )
}
