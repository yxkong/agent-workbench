export type Value = string | number | boolean
export type Values = Record<string, Value>
export const controls = {
  text: '单行文本',
  textarea: '多行文本',
  select: '下拉选择',
  number: '数字',
  date: '日期',
  checkbox: '开关',
}
export type Field = {
  key: string
  label: string
  type: keyof typeof controls
  required?: boolean
  default?: Value
  dictionary?: string
  when?: { field: string; equals: Value }
}
export type Dictionary = { key: string; name: string; options: { label: string; value: string }[] }
export type Form = { version: 1; fields: Field[]; dictionaries: Dictionary[] }

export function closed(data: unknown, names: string[], title: string) {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.getPrototypeOf(data) !== Object.prototype ||
    Object.keys(data).some((k) => !names.includes(k))
  )
    throw Error(title + ' 含未知字段或格式不正确')
}
function label(s: unknown, max = 60) {
  return (
    typeof s === 'string' &&
    !!s.trim() &&
    s === s.trim() &&
    s.length <= max &&
    !/[\u0000-\u001f]/.test(s)
  )
}
function unique(key: string, used: Set<string>, at: string) {
  if (
    !label(key, 32) ||
    !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) ||
    key in Object.prototype ||
    key === 'prototype' ||
    used.has(key)
  )
    throw Error(at + ' 键名须以字母开头，仅含字母、数字、下划线，不可重复或使用保留字')
  used.add(key)
}
function accepts(f: Field, v: Value, form: Form) {
  if (f.type === 'number') return typeof v === 'number' && Number.isFinite(v)
  if (f.type === 'checkbox') return typeof v === 'boolean'
  if (typeof v !== 'string' || !v.trim()) return false
  if (f.type === 'date')
    return (
      /^\d{4}-\d{2}-\d{2}$/.test(v) &&
      Number.isFinite(Date.parse(v)) &&
      new Date(v).toISOString().startsWith(v + 'T')
    )
  if (f.type === 'select')
    return form.dictionaries.find((d) => d.key === f.dictionary)?.options.some((o) => o.value === v)
  return f.type === 'textarea' ? v.length <= 2000 : v.length <= 256 && !/[\r\n]/.test(v)
}
export function parseForm(input: unknown): Form {
  closed(input, ['version', 'fields', 'dictionaries'], '表单')
  const form = input as Form
  if (
    form.version !== 1 ||
    !Array.isArray(form.fields) ||
    form.fields.length > 20 ||
    !Array.isArray(form.dictionaries) ||
    form.dictionaries.length > 10 ||
    JSON.stringify(form).length > 32000
  )
    throw Error('需要版本 1，最多 20 个字段、10 个字典、32000 字符')
  const keys = new Set<string>()
  for (const [i, d] of form.dictionaries.entries()) {
    const at = '字典 ' + (i + 1)
    closed(d, ['key', 'name', 'options'], at)
    unique(d.key, keys, at)
    if (!label(d.name) || !Array.isArray(d.options) || !d.options.length || d.options.length > 40)
      throw Error(at + ' 需有名称和 1 至 40 个选项')
    const values = new Set<string>(),
      labels = new Set<string>()
    for (const o of d.options) {
      closed(o, ['label', 'value'], at)
      if (!label(o.value, 80) || !label(o.label) || values.has(o.value) || labels.has(o.label))
        throw Error(at + ' 的选项名称和值须非空且不可重复')
      values.add(o.value)
      labels.add(o.label)
    }
  }
  const seen = new Set<string>()
  for (const [i, f] of form.fields.entries()) {
    const at = '字段 ' + (i + 1)
    closed(f, ['key', 'label', 'type', 'required', 'default', 'dictionary', 'when'], at)
    unique(f.key, seen, at)
    if (
      !label(f.label) ||
      typeof f.type !== 'string' ||
      !Object.hasOwn(controls, f.type) ||
      ('required' in f && typeof f.required !== 'boolean')
    )
      throw Error(at + ' 名称、类型或必填设置无效')
    if (f.type === 'select' ? !keys.has(f.dictionary ?? '') : 'dictionary' in f)
      throw Error(at + ' 请检查数据字典')
    if ('default' in f && !accepts(f, f.default!, form)) throw Error(at + ' 默认值不匹配')
    if ('when' in f) {
      closed(f.when, ['field', 'equals'], at)
      const other = form.fields.slice(0, i).find((x) => x.key === f.when!.field)
      if (!other || !accepts(other, f.when!.equals, form))
        throw Error(at + ' 显示条件必须引用前面的字段且值有效')
    }
  }
  return form
}

export function visible(f: Field, values: Values) {
  return !f.when || (Object.hasOwn(values, f.when.field) && values[f.when.field] === f.when.equals)
}
// Cleared controls retain an empty string. A missing own key signals a newly visible control.
export function reconcile(form: Form, old: Values = {}) {
  const out: Values = {}
  for (const f of form.fields)
    if (visible(f, out)) {
      out[f.key] = Object.hasOwn(old, f.key)
        ? old[f.key]
        : (f.default ?? (f.type === 'checkbox' ? false : ''))
    }
  return out
}
export function submitValues(form: Form, values: Values) {
  const next = reconcile(parseForm(form), values)
  const out: Values = {}
  for (const f of form.fields) {
    if (!Object.hasOwn(next, f.key)) continue
    const v = next[f.key]
    if (typeof v === 'string' && !v.trim()) {
      if (f.required) throw Error('请填写' + f.label)
    } else if (!accepts(f, v, form)) throw Error('请检查' + f.label)
    else out[f.key] = v
  }
  return out
}
export function parseReply(text: string) {
  if (typeof text !== 'string' || text.length > 65536) throw Error('模型返回超限')
  try {
    return JSON.parse(text.trim().replace(/^```json\s*([\s\S]*?)\s*```$/i, '$1'))
  } catch {
    throw Error('模型未返回有效的 JSON，请调整要求后重试')
  }
}
