import type { Turn } from './state.ts'
import { modelKey, type Service } from '../models/services.ts'
export const measureNames = { input: '输入', output: '输出', read: '缓存命中', write: '缓存写入' }
export const measures = ['input', 'output', 'read', 'write'] as const
type Metric = (typeof measures)[number]
export type Reading = Record<Metric, number | null> & { requestId: string | null; site?: boolean }
export const currencies = ['CNY', 'USD'] as const
export type Currency = (typeof currencies)[number]
export const currencyNames = { CNY: '人民币', USD: '美元' }
export const symbols = { CNY: '¥', USD: '$' }
export type Sample = Reading & { at: number; estimate: number | null; currency?: Currency }
export type Rates = Partial<Record<Metric, number>>
export type PriceReference = {
  source: string
  provider: string
  slug: string
  model: string
  currency: Currency
  original: Rates
  conditions: string
  checked: string | null
  fetched: number
  fx?: { rate: number; date: string }
  adjusted?: boolean
}
export type Price = { rates: Rates; currency: Currency; reference?: PriceReference }
export type Budgets = Partial<Record<Currency, number>>
const prefix = 'wb.meter.v1.'
export const rateKey = (s: Service) =>
  JSON.stringify([s.id, s.baseUrl, s.protocol, s.model, ...(s.owner ? [s.owner] : [])])
const priceSlot = (s: Service) => 'wb.price.v3.' + modelKey(s)
const budgetSlot = 'wb.budgets.v2'
const isCurrency = (value: unknown): value is Currency => value === 'CNY' || value === 'USD'
const validRates = (r: Rates) =>
  r?.input != null &&
  r.output != null &&
  Object.values(r).every((n) => Number.isFinite(n) && n >= 0 && n <= 1e9)
function validReference(r: PriceReference) {
  return (
    r &&
    isCurrency(r.currency) &&
    validRates(r.original) &&
    [r.slug, r.model, r.provider, r.source, r.conditions].every((x) => typeof x === 'string') &&
    (r.checked === null || typeof r.checked === 'string') &&
    Number.isFinite(r.fetched) &&
    (!r.fx || (Number.isFinite(r.fx.rate) && r.fx.rate > 0 && typeof r.fx.date === 'string'))
  )
}
export function settings(s: Service): Price {
  try {
    const current = localStorage.getItem(priceSlot(s))
    const data =
      current !== null
        ? JSON.parse(current)
        : {
            currency: 'CNY',
            rates: JSON.parse(
              localStorage.getItem('wb.price.v2.' + modelKey(s)) ??
                localStorage.getItem(prefix + rateKey(s)) ??
                '{}',
            ),
          }
    if (isCurrency(data?.currency) && validRates(data.rates)) {
      if (!validReference(data.reference)) delete data.reference
      return data
    }
  } catch {
    /* Missing or unreadable prices must not produce a zero estimate. */
  }
  return { rates: {}, currency: 'CNY' }
}
export function saveRates(s: Service, rates: Rates, currency: Currency, reference?: PriceReference) {
  if (!isCurrency(currency) || !validRates(rates)) throw Error('请填写有效的输入和输出价格')
  localStorage.setItem(priceSlot(s), JSON.stringify({ currency, rates, reference }))
}
export function budgets(): Budgets {
  try {
    const current = localStorage.getItem(budgetSlot)
    const data =
      current !== null ? JSON.parse(current) : { CNY: Number(localStorage.getItem(prefix + 'budget')) }
    return Object.fromEntries(
      currencies.filter((c) => Number.isFinite(data?.[c]) && data[c] > 0).map((c) => [c, data[c]]),
    )
  } catch {
    return {}
  }
}
export function saveBudgets(values: Budgets) {
  if (Object.values(values).some((n) => !Number.isFinite(n) || n <= 0))
    throw Error('请填写大于零的金额，或留空关闭')
  localStorage.setItem(budgetSlot, JSON.stringify(values))
}
export function valid(v: Sample) {
  return (
    !!v &&
    Number.isFinite(v.at) &&
    (v.currency === undefined || isCurrency(v.currency)) &&
    (v.requestId === null ||
      (typeof v.requestId === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(v.requestId))) &&
    measures.every((k) => v[k] === null || (Number.isSafeInteger(v[k]) && v[k]! >= 0)) &&
    (v.estimate === null || (Number.isFinite(v.estimate) && v.estimate >= 0))
  )
}
export function estimate(v: Reading, r: Rates) {
  if (v.input === null || v.output === null || r.input === undefined || r.output === undefined)
    return null
  if ((r.read !== undefined && v.read === null) || (r.write !== undefined && v.write === null))
    return null
  const fresh = v.input - (v.read ?? 0) - (v.write ?? 0)
  if (fresh < 0) return null
  return (
    (fresh * r.input +
      v.output * r.output +
      (v.read ?? 0) * (r.read ?? r.input) +
      (v.write ?? 0) * (r.write ?? r.input)) /
    1e6
  )
}
export function meter(s: Service) {
  const { rates, currency } = settings(s)
  return (v: Reading): Sample => ({ ...v, at: Date.now(), currency, estimate: estimate(v, rates) })
}
export function total(rows: Sample[], key: Metric | 'estimate') {
  if (key === 'estimate' && rows.some((v) => (v.currency ?? 'CNY') !== (rows[0].currency ?? 'CNY')))
    return null
  if (!rows.length || rows.some((v) => v[key] === null)) return null
  return rows.reduce((n, v) => n + v[key]!, 0)
}
export function usage(turns: Turn[]) {
  return turns.flatMap((t) => t.usage ?? [])
}
export function dailyRows(rows: Sample[], now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  return rows.filter((v) => v.at >= start && v.at <= now.getTime())
}
export function byCurrency(rows: Sample[], currency: Currency) {
  return rows.filter((v) => (v.currency ?? 'CNY') === currency)
}
export function today(rows: Sample[], now = new Date(), currency: Currency = 'CNY') {
  const recent = byCurrency(dailyRows(rows, now), currency)
  return {
    sum: recent.reduce((n, v) => n + (v.estimate ?? 0), 0),
    missing: recent.filter((v) => v.estimate === null).length,
  }
}
