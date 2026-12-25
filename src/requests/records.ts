import type { Registry } from '../core/runtime.ts'

export const keys = { requestId: '请求号', upstreamRequestId: '上游请求号', sessionId: '会话号' }
export type Field = keyof typeof keys
type Item = Record<string, unknown>
export type Format = {
  id: string
  name: string
  example: unknown
  rows: (json: unknown) => unknown
  project: (row: Item) => { occurredAtMs: unknown; typeCode?: unknown } & Partial<Record<Field, unknown>>
}
export const standard: Format = {
  id: 'standard',
  name: '通用 JSON',
  example: [
    {
      requestId: '0012',
      upstreamRequestId: 'up-1',
      sessionId: 's1',
      occurredAtMs: 1780000000000,
      typeCode: 2,
    },
    {
      requestId: '12',
      upstreamRequestId: 'up-2',
      sessionId: '0012',
      occurredAtMs: 1780000100000,
      typeCode: 1,
    },
  ],
  rows: (json) => json,
  project: (row) => ({
    requestId: row.requestId,
    upstreamRequestId: row.upstreamRequestId,
    sessionId: row.sessionId,
    occurredAtMs: row.occurredAtMs,
    typeCode: row.typeCode,
  }),
}
export type Query = { format: string; field: Field; id: string; text: string }
type Row = { occurredAtMs: number; typeCode: number | null }
export type Report = { rows: Row[]; total: number; missing: number }
type Page = { id: string; items: (Row & { key: string | null })[] }
export const maxRows = 20
export const maxKiB = 128
function record(value: unknown): value is Item {
  return typeof value === 'object' && !!value && !Array.isArray(value)
}

function normalize(raw: unknown, adapter: Format, field: Field) {
  if (!record(raw)) throw Error('记录必须是 JSON 对象')
  const row = adapter.project(raw)
  const time = row.occurredAtMs
  if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0 || time > 253402300799999)
    throw Error('记录时间无效，请核对来源格式和单位')
  const type = row.typeCode
  if (type != null && (typeof type !== 'number' || !Number.isSafeInteger(type)))
    throw Error('记录类型需要是整数')
  for (const k of Object.keys(keys) as Field[]) {
    const value = row[k]
    if (value != null && (typeof value !== 'string' || value.length > 200))
      throw Error('记录中的 ID 需要是字符串且不超过 200 个字符')
  }
  const value = row[field]
  return {
    key: typeof value === 'string' && value.trim() ? value : null,
    occurredAtMs: time,
    typeCode: type ?? null,
  }
}

export function requestRegistry(formats: readonly Format[]): Registry {
  const catalog = new Map(formats.map((f) => [f.id, f]))
  if (!catalog.size || catalog.size !== formats.length || formats.some((f) => !f.id || !f.name.trim()))
    throw Error('请求记录来源缺失或重复')
  return {
    'requests.parse': {
      input: 'log-page',
      output: 'rows',
      async execute(input) {
        const { id, text, format, field } = input as Query
        const adapter = catalog.get(format)
        if (!adapter || !Object.hasOwn(keys, field)) throw Error('不支持该来源或查询字段')
        if (typeof id !== 'string' || !id.trim() || id.length > 200)
          throw Error('请输入不超过 200 个字符的完整 ID')
        if (typeof text !== 'string' || new TextEncoder().encode(text).length > maxKiB * 1024)
          throw Error('日志不能超过 ' + maxKiB + ' KiB')
        let data: unknown
        try {
          data = JSON.parse(text)
        } catch {
          throw Error('JSON 格式不正确，请检查输入')
        }
        const rows = adapter.rows(data)
        if (!Array.isArray(rows)) throw Error('需要所选格式的日志数组')
        if (rows.length > maxRows) throw Error('每页最多 ' + maxRows + ' 条')
        return { id: id.trim(), items: rows.map((row) => normalize(row, adapter, field)) }
      },
    },
    'requests.exact': {
      input: 'rows',
      output: 'matches',
      async execute(input) {
        const { items, id } = input as Page
        const rows = items
          .filter((row) => row.key === id)
          .map(({ occurredAtMs, typeCode }) => ({ occurredAtMs, typeCode }))
        return {
          rows,
          total: items.length,
          missing: items.filter((row) => row.key === null).length,
        } satisfies Report
      },
    },
    'requests.report': {
      input: 'matches',
      output: 'report',
      async execute(input) {
        const { rows, total, missing } = input as Report
        return {
          total,
          missing,
          rows: [...rows].sort((a, b) => b.occurredAtMs - a.occurredAtMs),
        } satisfies Report
      },
    },
  }
}
