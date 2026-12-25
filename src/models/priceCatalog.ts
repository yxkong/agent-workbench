import { measures, type Currency, type Rates, type PriceReference } from '../chat/usage.ts'

export const markets = { cn: '国内', global: '国际' }
export type Market = keyof typeof markets
export type Source = {
  revision: string
  enabled: boolean
  broken: boolean
  url: string
  currency: Currency
  origin: 'preset' | 'product' | 'custom'
  format: 'modelsDev' | 'yysi'
}
export type Sources = Record<Market, Source>
export type Quote = {
  provider: string
  slug: string
  model: string
  input: number
  output: number
  read: number | null
  write: number | null
  conditions: string
  checked: string | null
  sourceLevel: string | null
  sourceUrl: string | null
}
export type Directory = {
  market: Market
  revision: string
  currency: Currency
  fetched: number
  quotes: Quote[]
  skipped: number
}
export type Exchange = { rate: number; date: string }
export function label(source: Source) {
  if (source.broken) return '配置损坏'
  if (source.origin === 'preset') return source.format === 'yysi' ? 'YYSI' : 'Models.dev'
  return new URL(source.url).host
}

// Search helps the user find a candidate. It never establishes a provider/model identity.
export function matches(quotes: Quote[], query: string) {
  const term = query.trim().toLowerCase()
  const rank = (q: Quote) =>
    q.model === query.trim()
      ? 0
      : q.model.toLowerCase() === term
        ? 1
        : q.model.toLowerCase().endsWith('/' + term)
          ? 2
          : 3
  return quotes
    .filter((q) => (q.model + ' ' + q.provider + ' ' + q.slug).toLowerCase().includes(term))
    .sort((a, b) => rank(a) - rank(b) || a.provider.localeCompare(b.provider))
}

export function convert(q: Quote, from: Currency, to: Currency, rate: number): Rates | undefined {
  if (from !== to && (!Number.isFinite(rate) || rate <= 0)) return
  const rates: Rates = {}
  for (const k of measures) {
    const price = q[k]
    if (price == null) continue
    const value = from === to ? price : from === 'USD' ? price * rate : price / rate
    if (!Number.isFinite(value) || value < 0 || value > 1e9 || (price !== 0 && value === 0)) return
    rates[k] = from === to ? value : Number(value.toPrecision(12))
  }
  return rates
}

export function reference(
  dir: Directory,
  source: Source,
  selected: Quote,
  fx?: Exchange,
): PriceReference {
  const { slug, provider, model, conditions, checked } = selected
  return {
    source: markets[dir.market] + ' · ' + label(source),
    slug,
    provider,
    model,
    currency: dir.currency,
    original: convert(selected, dir.currency, dir.currency, 1)!,
    conditions,
    checked,
    fetched: dir.fetched,
    fx,
  }
}
