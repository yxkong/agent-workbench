export const protocols = {
  responses: { label: 'Responses', path: '/responses' },
  chat: { label: 'Chat Completions', path: '/chat/completions' },
  messages: { label: 'Messages', path: '/messages' },
}
export type Protocol = keyof typeof protocols
export const efforts = {
  auto: '默认',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
} as const
export type Effort = keyof typeof efforts
export const deliveries = {
  auto: '自动流式',
  summary: '流式并请求摘要',
  text: '仅流式正文',
  buffered: '完整回复（兼容）',
}
export type Service = {
  /** Ephemeral native grant. Not part of the saved connection format. */
  managed?: string
  owner?: string
  credentialId?: string
  delivery?: keyof typeof deliveries
  effort?: Effort
  id: string
  name: string
  baseUrl: string
  protocol: Protocol
  model: string
  needsKey: boolean
  connection?: string
  enabled?: boolean
  favorite?: boolean
  auth?: Protocol
  adapterId?: string
}
// Protocol-specific routes share one logical model and price within a connection.
export const modelKey = (s: Service) =>
  JSON.stringify([s.owner ? 'account' : 'personal', s.owner ?? s.connection ?? s.id, s.baseUrl, s.model])
export function modelGroups(items: Service[], search = '') {
  const groups = new Map<string, Service[]>()
  const query = search.trim().toLowerCase()
  for (const s of items) {
    if (
      query &&
      ![s.name, s.model, s.baseUrl, protocols[s.protocol].label].some((x) =>
        x.toLowerCase().includes(query),
      )
    )
      continue
    const key = modelKey(s)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(s)
  }
  return [...groups.values()]
}
export type Services = { items: Service[]; defaultId: string | null }

export function newService(): Service {
  return {
    id: 'model-' + crypto.randomUUID(),
    name: '',
    baseUrl: '',
    protocol: 'responses',
    model: '',
    needsKey: false,
  }
}
export function normalizeBase(input: string) {
  let url: URL
  const raw = input.trim()
  try {
    url = new URL(raw)
  } catch {
    throw Error('请填写完整的 API 基址')
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    !/^https?:\/\//i.test(raw) ||
    /[\\@?#\s]/.test(raw) ||
    url.username ||
    url.password ||
    raw.length > 1024
  )
    throw Error('仅支持 HTTPS 或本机回环 HTTP，不能带凭据、参数或片段')
  const path = url.pathname.replace(/\/+$/, '')
  if (/\/(responses|chat\/completions|messages)$/.test(path)) throw Error('请去掉基址末尾的具体接口路径')
  return url.origin + (path || '/v1')
}
export function cleanService(s: Service): Service {
  if (
    !s ||
    typeof s.id !== 'string' ||
    !/^model-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s.id) ||
    typeof s.protocol !== 'string' ||
    !Object.hasOwn(protocols, s.protocol) ||
    (s.delivery !== undefined &&
      (typeof s.delivery !== 'string' || !Object.hasOwn(deliveries, s.delivery))) ||
    (s.effort !== undefined && !Object.hasOwn(efforts, s.effort)) ||
    typeof s.needsKey !== 'boolean' ||
    (s.adapterId !== undefined &&
      (typeof s.adapterId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(s.adapterId))) ||
    (s.credentialId !== undefined &&
      (!s.needsKey ||
        typeof s.credentialId !== 'string' ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(s.credentialId)))
  )
    throw Error('服务标识或协议无效')
  const name = s.name.trim(),
    model = s.model.trim()
  if (!name || name.length > 40) throw Error('请填写服务名称，最多 40 个字符')
  if (!model || model.length > 128 || model.startsWith('-') || /[\s\p{Cc}]/u.test(model))
    throw Error('模型 ID 不能包含空白、控制字符或以短横线开头')
  return {
    id: s.id,
    name,
    model,
    protocol: s.protocol,
    baseUrl: normalizeBase(s.baseUrl),
    needsKey: s.needsKey,
    ...(s.credentialId ? { credentialId: s.credentialId } : {}),
    ...(s.delivery ? { delivery: s.delivery } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.adapterId ? { adapterId: s.adapterId } : {}),
    ...(s.connection
      ? {
          connection: s.connection,
          auth: s.auth ?? s.protocol,
          enabled: s.enabled !== false,
          favorite: s.favorite === true,
        }
      : {}),
  }
}
export type ModelOption = Pick<Service, 'id' | 'model' | 'protocol' | 'effort'> & {
  enabled: boolean
  favorite: boolean
}
export type Connection = Pick<Service, 'name' | 'baseUrl' | 'needsKey' | 'delivery' | 'credentialId' | 'adapterId'> & {
  id: string
  protocol: Protocol
  models: ModelOption[]
}

export function freshConnection(): Connection {
  const { id, name, baseUrl, needsKey, protocol } = newService()
  return { id, name, baseUrl, needsKey, protocol, models: [] }
}
export function connections(book: Services) {
  const result = new Map<string, Connection>()
  for (const {
    id,
    connection,
    name,
    baseUrl,
    auth,
    delivery,
    credentialId,
    protocol,
    model,
    needsKey,
    enabled,
    favorite,
    effort,
    adapterId,
  } of book.items) {
    const key = connection ?? id
    const c = result.get(key) ?? {
      id: key,
      name,
      baseUrl,
      protocol: auth ?? protocol,
      delivery,
      ...(credentialId ? { credentialId } : {}),
      needsKey,
      adapterId,
      models: [],
    }
    if (c.adapterId !== adapterId) throw Error('同一连接不能绑定多个媒体适配器')
    c.models.push({ id, model, protocol, effort, enabled: enabled !== false, favorite: !!favorite })
    result.set(key, c)
  }
  return [...result.values()]
}
export function routes(c: Connection) {
  if (
    !Array.isArray(c.models) ||
    !c.models.length ||
    typeof c.id !== 'string' ||
    !Object.hasOwn(protocols, c.protocol)
  )
    throw Error('请添加至少一个模型并检查协议')
  cleanService({ ...c, model: 'check' })
  const rows = c.models.map(({ id, model, protocol, enabled, favorite, effort }) => {
    if (typeof enabled !== 'boolean' || typeof favorite !== 'boolean') throw Error('请检查模型状态')
    return cleanService({
      id,
      model,
      protocol,
      enabled,
      favorite,
      effort,
      adapterId: c.adapterId,
      connection: c.id,
      auth: c.protocol,
      delivery: c.delivery,
      credentialId: c.credentialId,
      name: c.name,
      baseUrl: c.baseUrl,
      needsKey: c.needsKey,
    })
  })
  if (new Set(rows.map((r) => r.model)).size !== rows.length) throw Error('此服务的模型 ID 重复')
  return rows
}
function catalog(list: Connection[], defaultId: string | null): Services {
  const items = list.flatMap(routes)
  if (
    new Set(list.map((c) => c.id)).size !== list.length ||
    new Set(list.map((c) => c.name.trim())).size !== list.length
  )
    throw Error('服务名称或标识重复')
  if (
    new Set(items.map((s) => s.id)).size !== items.length ||
    (defaultId !== null && !items.some((s) => s.id === defaultId && s.enabled))
  )
    throw Error('模型服务数据异常，请检查默认模型')
  return { items, defaultId }
}
export function readServices(raw: string): Services {
  const data = JSON.parse(raw)
  if (data?.version === 2 && Array.isArray(data.connections))
    return catalog(data.connections, data.defaultId)
  if (!Array.isArray(data?.items) || data.version !== undefined) throw Error('模型服务格式无效')
  const items: Service[] = data.items.map((s: Service) => cleanService({ ...s, connection: undefined }))
  if (new Set(items.map((s) => s.id)).size !== items.length) throw Error('模型服务数据异常')
  return catalog(connections({ items, defaultId: data.defaultId }), data.defaultId)
}
export function withManaged(personal: Services, supplied: Service[], chosenDefault?: string | null): Services {
  if (!supplied.length && !chosenDefault) return personal
  const ids = new Set(personal.items.map((s) => s.id))
  const added = supplied.filter((s) => s.managed && !ids.has(s.id))
  const items = [...personal.items, ...added]
  const chosen = chosenDefault && items.some((s) => s.id === chosenDefault && s.enabled !== false) ? chosenDefault : null
  return { items, defaultId: chosen ?? personal.defaultId ?? added[0]?.id ?? null }
}
export function encodeServices(book: Services) {
  if (book.items.some((s) => s.managed)) throw Error('受管服务不能保存或导出')
  const raw = JSON.stringify({ version: 2, connections: connections(book), defaultId: book.defaultId })
  readServices(raw)
  return raw
}
export function saveConnection(book: Services, c: Connection, preferred: string | null) {
  const list = connections(book)
  const i = list.findIndex((row) => row.id === c.id)
  if (i < 0) list.push(c)
  else list[i] = c
  return catalog(list, preferred)
}
export const activeServices = (book: Services) => book.items.filter((s) => s.enabled !== false)
export function resolveService(book: Services, ref: string | null) {
  return activeServices(book).find((s) => s.id === (ref === 'default' ? book.defaultId : ref))
}
export function removeService(book: Services, id: string): Services {
  return {
    items: book.items.filter((s) => (s.connection ?? s.id) !== id),
    defaultId: book.items.some((s) => (s.connection ?? s.id) === id && s.id === book.defaultId)
      ? null
      : book.defaultId,
  }
}
export function sameTarget(a: Service, b: Service) {
  return a.id === b.id && a.model === b.model && a.protocol === b.protocol && a.baseUrl === b.baseUrl
}

// Window-local only. Keep secrets out of persisted service records and agent definitions.
const session = new Map<string, { service: Service; key: string; tested: string }>()
export function rememberKey(s: Service, key: string, tested = '') {
  if (!key && !tested) session.delete(s.id)
  else session.set(s.id, { service: { ...s }, key, tested })
}
export function currentKey(s: Service) {
  const saved = session.get(s.id)
  return !s.credentialId &&
    saved &&
    sameTarget(saved.service, s) &&
    (saved.service.connection ?? saved.service.id) === (s.connection ?? s.id) &&
    (saved.service.auth ?? saved.service.protocol) === (s.auth ?? s.protocol)
    ? saved.key
    : ''
}

export const hasKey = (s: Service) => !!s.managed || !!s.credentialId || !!currentKey(s)

export function lastProbe(s: Service) {
  const result = session.get(s.id)
  return result && sameTarget(result.service, s) ? result.tested : ''
}
