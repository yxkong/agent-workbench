import { useContext, useEffect, useRef, useState } from 'react'
import { PriceSettings } from './PriceSettings'
import { Coins, CirclePlus, Star, Trash2, Download, Plus, Check, Cable } from 'lucide-react'
import { isTauri } from '@tauri-apps/api/core'
import { Transfer } from './Transfer'
import { commitCredentials } from './credentials'
import { ModelsContext } from './context'
import { Dialog } from '../Dialog'
import { DraftActions } from '../DraftActions'
import { message } from '../run'
import {
  connections,
  modelGroups,
  currentKey,
  hasKey,
  lastProbe,
  freshConnection,
  newService,
  normalizeBase,
  protocols,
  rememberKey,
  removeService,
  routes,
  saveConnection,
  type Services,
  type Protocol,
  efforts,
  deliveries,
  type Effort,
  type Connection,
  type ModelOption,
} from './services'
import { listModels, testModel } from './transport'
import { MediaAdapters } from './MediaAdapters'
import { listMediaAdapters, type MediaAdapterRecord } from './mediaAdapterApi'

type Props = {
  managed?: import('../workbench').ManagedModels
  initial: string
  book: Services
  error: string
  save: (next: Services) => void
  close: () => void
  pinned: string[]
  allowCustomAdapters?: boolean
}
const options = Object.entries(protocols).map(([id, p]) => (
  <option key={id} value={id}>
    {p.label}
  </option>
))
function option(model: string, protocol: Protocol): ModelOption {
  return { id: newService().id, model, protocol, enabled: true, favorite: false }
}
export function ModelSettings({ initial, book, error, save, close, pinned, managed, allowCustomAdapters = true }: Props) {
  const modelsCtx = useContext(ModelsContext)
  const setDefaultNow = modelsCtx?.setDefaultModel
  const [account, viewAccount] = useState(
    () =>
      !!managed &&
      (initial === 'account' || (initial === 'default' && managed.items.some((s) => s.id === modelsCtx?.book.defaultId)) || !book.items.length || managed.items.some((s) => s.id === initial)),
  )
  const list = connections(book)
  const [draft, set] = useState(
    () =>
      list.find((c) => c.models.some((m) => m.id === initial)) ??
      list.find((c) => c.models.some((m) => m.id === book.defaultId)) ??
      list[0] ??
      freshConnection(),
  )
  const [pricing, price] = useState(false)
  const [adapters, adapterSettings] = useState(false)
  const [adapterChoices, adapterChoicesSet] = useState<MediaAdapterRecord[]>([])
  const [migrating, migrate] = useState(false)
  const [expanded, expand] = useState(
    () =>
      !draft.models.length ||
      (draft.needsKey && !book.items.some((s) => (s.connection??s.id) === draft.id && hasKey(s))),
  )
  const [preferred, prefer] = useState(book.defaultId)
  const effectiveDefault = modelsCtx ? modelsCtx.book.defaultId : preferred
  const [manual, enter] = useState('')
  const [secret, secretSet] = useState('')
  const canPersist = isTauri() && /Mac|Win/.test(navigator.platform)
  const keyInput=useRef<HTMLInputElement>(null)
  const adapterButton=useRef<HTMLButtonElement>(null)
  const restoreAdapterFocus=useRef(false)
  useEffect(() => {
    if (adapters || !restoreAdapterFocus.current) return
    restoreAdapterFocus.current = false
    adapterButton.current?.focus()
  }, [adapters])
  const windowKey=(c:Connection,next=book)=>next.items.some(s=>(s.connection??s.id)===c.id&&currentKey(s))
  const [remember, setRemember] = useState(()=>canPersist&&!windowKey(draft))
  const [forget, forgetSet] = useState(false)
  const [problem, fail] = useState('')
  const [receipt, show] = useState('')
  function results(c: Connection) {
    return Object.fromEntries(
      book.items.filter((s) => s.connection === c.id).map((s) => [s.id, lastProbe(s)]),
    )
  }
  const [tested, mark] = useState<Record<string, string>>(() => results(draft))
  const [search, filter] = useState('')
  const [busy, working] = useState('')
  const [removing, confirm] = useState(false)
  const [dirty, change] = useState(false)
  const [leaving, leave] = useState(false)
  const [adding, addingSet] = useState(false)
  const [group, groupSet] = useState('全部')
  const [limit, more] = useState(100)
  const [pending, ask] = useState<Connection>()
  const action = useRef<AbortController | null>(null)
  useEffect(() => () => action.current?.abort(), [])
  useEffect(() => {
    if (!allowCustomAdapters || !isTauri()) return
    let live = true
    listMediaAdapters()
      .then((book) => {
        if (live) adapterChoicesSet([...book.builtin, ...book.custom].filter((item) => item.enabled))
      })
      .catch(() => {
        if (live) adapterChoicesSet([])
      })
    return () => {
      live = false
    }
  }, [adapters, allowCustomAdapters])
  const saved = list.find((c) => c.id === draft.id)
  function sameConnection(){
    if(!saved||saved.protocol!==draft.protocol)return false
    try{return normalizeBase(saved.baseUrl)===normalizeBase(draft.baseUrl)}catch{return false}
  }
  const same=sameConnection()
  const retained = same && !forget && !secret.trim() ? saved?.credentialId : undefined
  const storedKey = same
    ? (book.items
        .filter((s) => (s.connection??s.id) === draft.id)
        .map(currentKey)
        .find(Boolean) ?? '')
    : ''
  const missing=!!saved?.needsKey&&!forget&&!retained&&!storedKey&&!secret.trim()
  const reason=!same?'地址或鉴权协议已更改，请重新填写密钥。':canPersist&&remember?'此服务没有可用密钥。请填入 API Key 并保存服务，下次可直接获取模型。':'此服务没有可用密钥。请为当前窗口补填 API Key。'
  function requireKey(){
    expand(true)
    requestAnimationFrame(()=>keyInput.current?.focus())
    throw Error(reason)
  }
  const primary = !book.defaultId || !!saved?.models.some((m) => m.id === book.defaultId)
  function clearView() {
    filter('')
    groupSet('全部')
    more(100)
  }
  function requestClose() {
    if (busy === 'saving') return
    reset()
    if (leaving || removing || pending) return
    if (dirty) leave(true)
    else close()
  }
  const shown = draft.models
    .filter(
      (m) =>
        group === '全部' ||
        (group === '收藏' ? m.favorite : group === '已启用' ? m.enabled : !m.enabled),
    )
    .filter((m) => m.model.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => Number(b.favorite) - Number(a.favorite))
  const inactive = new Set(shown.filter((m) => !m.enabled))
  function reset() {
    leave(false)
    action.current?.abort()
    action.current = null
    working('')
    fail('')
    show('')
    confirm(false)
    ask(undefined)
  }
  function select(c: Connection, next = book) {
    reset()
    set(c)
    expand(
      !c.models.length || (c.needsKey && !next.items.some((s) => (s.connection??s.id) === c.id && hasKey(s))),
    )
    prefer(next.defaultId)
    setRemember(canPersist&&!windowKey(c,next))
    secretSet('')
    forgetSet(false)
    change(false)
    enter('')
    addingSet(false)
    clearView()
    mark(results(c))
  }
  function modify(fields: Partial<Connection>) {
    reset()
    change(true)
    if ('delivery' in fields) mark({})
    if ('baseUrl' in fields || 'protocol' in fields) {
      secretSet('')
      forgetSet(false)
      mark({})
    }
    set({ ...draft, ...fields })
  }
  function update(m: ModelOption, patch: Partial<ModelOption>) {
    modify({ models: draft.models.map((x) => (x === m ? { ...x, ...patch } : x)) })
    if (patch.protocol || patch.effort) mark({ ...tested, [m.id]: '' })
    if (patch.enabled === false && preferred === m.id) prefer(null)
  }
  function connectionValid() {
    try {
      return (
        !!normalizeBase(draft.baseUrl) &&
        (!draft.needsKey || !!retained || !!storedKey || !!secret.trim() || forget)
      )
    } catch {
      return false
    }
  }
  function credentials() {
    const key = forget ? '' : secret.trim() || storedKey
    if (key.length > 8192 || /[^!-~]/.test(key)) throw Error('密钥包含不支持的字符或过长')
    return {
      key,
      connection: {
        ...draft,
        credentialId: retained,
        baseUrl: normalizeBase(draft.baseUrl),
        needsKey: !!key || (!forget && same && !!saved?.needsKey),
      },
    }
  }
  function withManual() {
    const name = manual.trim()
    if (!name) return draft.models
    if (draft.models.some((m) => m.model === name)) throw Error('此服务已有该模型，可在列表中启用')
    return [...draft.models, option(name, draft.protocol)]
  }
  function add() {
    try {
      const models = withManual()
      routes({ ...draft, name: draft.name || '预览', baseUrl: 'https://example.invalid', models })
      modify({ models })
      if (draft.name.trim() && draft.baseUrl) expand(false)
      enter('')
      addingSet(false)
      clearView()
    } catch (e) {
      fail(message(e))
    }
  }
  async function apply(makeDefault: boolean) {
    working('saving')
    try {
      const { key, connection } = credentials()
      connection.models = withManual()
      const enabled = connection.models.filter((m) => m.enabled)
      const first = enabled.find((m) => m.id === preferred) ?? enabled[0]
      if (!first && makeDefault) throw Error('请先添加或启用模型')
      if (primary && book.defaultId && !preferred)
        throw Error('当前默认模型已移除或停用，请先指定新的默认模型')
      if(missing) requireKey()
      if (key && remember && !retained) connection.credentialId = crypto.randomUUID()
      const next = saveConnection(book, connection, makeDefault ? first.id : preferred)
      await commitCredentials(saved, connection, key, book, next, save)
      for (const s of book.items) if (s.connection === draft.id) rememberKey(s, '')
      for (const s of next.items)
        if (s.connection === draft.id) rememberKey(s, connection.credentialId ? '' : key, tested[s.id])
      close()
    } catch (e) {
      working('')
      if (!draft.name.trim() || !connectionValid() || secret) expand(true)
      fail(message(e))
    }
  }
  async function request(model?: ModelOption) {
    reset()
    const token = new AbortController()
    action.current = token
    working(model?.id ?? 'list')
    try {
      const { key, connection } = credentials()
      if(missing)requireKey()
      if (model) {
        const [service] = routes({ ...connection, name: connection.name || '测试服务', models: [model] })
        await testModel(service, key, token.signal)
        if (action.current === token) {
          mark({ ...tested, [model.id]: '已通过' })
          show(model.model + ' 已返回文本')
        }
      } else {
        const result = await listModels(connection, key, token.signal)
        if (action.current !== token) return
        const existing = new Set(draft.models.map((m) => m.model))
        const fresh = result.models
          .filter((name) => !existing.has(name))
          .map((name) => ({ ...option(name, draft.protocol), enabled: false }))
        set({ ...draft, models: [...draft.models, ...fresh] })
        if (draft.name.trim()) expand(false)
        if (fresh.length) change(true)
        clearView()
        show(
          (result.partial ? '仅获取部分目录，' : '') +
            '读取 ' +
            result.models.length +
            ' 项，新增 ' +
            fresh.length +
            ' 项。勾选后可用，未测试推理权限。',
        )
      }
    } catch (e) {
      if (action.current === token) {
        if (!connectionValid()) expand(true)
        fail(message(e))
        if (model) mark({ ...tested, [model.id]: '未通过' })
      }
    } finally {
      if (action.current === token) {
        working('')
        action.current = null
      }
    }
  }
  async function remove() {
    if (!saved) return
    working('saving')
    try {
      const next = removeService(book, saved.id)
      await commitCredentials(saved, undefined, '', book, next, save)
      for (const s of book.items) if (s.connection === draft.id) rememberKey(s, '')
      select(connections(next)[0] ?? freshConnection(), next)
    } catch (e) {
      confirm(false)
      fail(message(e))
    } finally {
      working('')
    }
  }
  const switchTo = (c: Connection) => (dirty ? ask(c) : select(c))
  const count = draft.models.filter((m) => m.enabled).length
  const adapterUses = list.reduce<Record<string, string[]>>((uses, connection) => {
    if (connection.adapterId) (uses[connection.adapterId] ??= []).push(connection.name)
    return uses
  }, {})
  if (pricing)
    return (
      <PriceSettings
        items={[...book.items, ...(managed?.items ?? [])]}
        initial={
          account
            ? (managed?.items.find((s) => s.id === initial)?.id ?? managed?.items[0]?.id ?? null)
            : (draft.models.find((m) => m.id === initial)?.id ??
              draft.models.find((m) => m.id === book.defaultId)?.id ??
              draft.models[0]?.id ??
              null)
        }
        back={() => price(false)}
        close={close}
      />
    )
  if (adapters)
    return (
      <MediaAdapters
        close={() => adapterSettings(false)}
        usedBy={adapterUses}
      />
    )
  if (migrating)
    return (
      <Transfer
        book={book}
        save={save}
        back={(receipt, next, id) => {
          migrate(false)
          if (next)
            select(
              connections(next).find((c) => c.models.some((m) => m.id === id))!,
              next,
            )
          if (receipt) show(receipt)
        }}
      />
    )
  return (
    <Dialog title="模型服务" close={requestClose}>
      <div className="service-settings">
        <div className="service-list" inert={leaving || removing || !!pending}>
          <button
            className="sub"
            disabled={dirty || !!busy}
            title={dirty ? '请先保存或放弃当前修改' : '统一管理已接入模型的价格'}
            onClick={() => price(true)}
          >
            <Coins />
            模型价格
          </button>
          {managed && (
            <button aria-pressed={account} disabled={!!busy || dirty} onClick={() => viewAccount(true)}>
              <span>
                <b>账号模型</b>
              </span>
              <span>{modelGroups(managed.items).length} 个模型 · 由账号提供</span>
            </button>
          )}
          {managed && <p>个人连接</p>}
          {allowCustomAdapters ? (
            <button
              ref={adapterButton}
              className="sub"
              disabled={!!busy || dirty}
              title={dirty ? '请先保存或放弃当前修改' : '管理用户自定义媒体协议；凭据仍由模型连接保存'}
              onClick={() => {
                restoreAdapterFocus.current = true
                adapterSettings(true)
              }}
            >
              <Cable />
              媒体适配器
            </button>
          ) : null}
          <button
            className="sub"
            disabled={!!busy}
            onClick={() => {
              viewAccount(false)
              switchTo(freshConnection())
            }}
          >
            <CirclePlus />
            新增服务
          </button>
          {canPersist && (
            <button
              className="sub"
              disabled={!!busy || dirty || !!error}
              title={dirty ? '请先保存或放弃当前修改' : '加密导出或从备份导入'}
              onClick={() => migrate(true)}
            >
              <Download />
              迁移服务
            </button>
          )}
          {list.map((c) => (
            <button
              key={c.id}
              disabled={!!busy}
              aria-pressed={!account && draft.id === c.id}
              onClick={() => {
                viewAccount(false)
                if (draft.id !== c.id) switchTo(c)
              }}
            >
              <span>
                <b>{c.name}</b>
                {c.models.some((m) => m.id === book.defaultId) && (
                  <Star aria-label="默认" fill="currentColor" />
                )}
              </span>
              <span>
                {c.models.filter((m) => m.enabled).length} 个已启用 · {new URL(c.baseUrl).hostname}
              </span>
            </button>
          ))}
          {!list.length && <p>一个服务可添加多个模型。首个启用的模型将设为默认。</p>}
        </div>
        {managed && account ? (
          <div className="service-detail managed-models">{managed.panel}</div>
        ) : (
          <div className="service-detail">
            <header inert={leaving || !!pending || removing}>
              <h3>{saved ? draft.name || '编辑服务' : '新增服务'}</h3>
              {saved && (
                <button className="link danger" disabled={!!busy} onClick={() => confirm(true)}>
                  <Trash2 />
                  移除
                </button>
              )}
            </header>
            <div className="service-fields" key={draft.id}>
              <fieldset disabled={!!busy || !!error || removing || !!pending || leaving}>
                {draft.models.length > 0 && (
                  <button
                    type="button"
                    className="connection-toggle"
                    aria-expanded={expanded}
                    onClick={() => expand(!expanded)}
                  >
                    <span>
                      {draft.baseUrl || '设置 API 基址'} · {protocols[draft.protocol].label}
                    </span>
                    <b>{expanded ? '收起设置' : '编辑连接'}</b>
                  </button>
                )}
                {(expanded || !draft.models.length) && (
                  <>
                    <div className="pair">
                      <label>
                        服务名称
                        <input
                          maxLength={40}
                          value={draft.name}
                          placeholder="我的服务"
                          onChange={(e) => modify({ name: e.target.value })}
                        />
                      </label>
                      <label>
                        调用协议
                        <select
                          value={draft.protocol}
                          onChange={(e) => modify({ protocol: e.target.value as Protocol })}
                        >
                          {options}
                        </select>
                      </label>
                    </div>
                    <label>
                      API 基址
                      <input
                        type="url"
                        placeholder="https://api.example.com/v1"
                        value={draft.baseUrl}
                        onChange={(e) => modify({ baseUrl: e.target.value })}
                      />
                    </label>
                    <label>
                      媒体适配器
                      <select
                        value={draft.adapterId ?? ''}
                        onChange={(e) => modify({ adapterId: e.target.value || undefined })}
                      >
                        <option value="">未绑定</option>
                        {draft.adapterId && !adapterChoices.some((item) => item.manifest.id === draft.adapterId) ? (
                          <option value={draft.adapterId} disabled>
                            {draft.adapterId}（当前不可用）
                          </option>
                        ) : null}
                        {adapterChoices.map((item) => (
                          <option key={item.manifest.id} value={item.manifest.id}>
                            {item.manifest.name} · v{item.manifest.version}
                          </option>
                        ))}
                      </select>
                      <small>
                        用于此服务的图片、视频生成；连接基址和密钥仍按服务分别保存。
                      </small>
                    </label>
                    <label>
                      回复方式
                      <select
                        value={draft.delivery ?? 'auto'}
                        onChange={(e) => modify({ delivery: e.target.value as keyof typeof deliveries })}
                      >
                        {Object.entries(deliveries).map(([id, label]) => (
                          <option key={id} value={id}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <small>
                        {draft.delivery === 'summary'
                          ? 'Responses 和支持自适应思考的 Messages 将请求摘要，可能增加用量。其他协议仅显示服务公开的摘要。'
                          : !draft.delivery || draft.delivery === 'auto'
                            ? 'Responses 默认请求推理摘要。服务不支持时可改为仅流式正文。'
                            : draft.delivery === 'buffered'
                              ? '等待完整回复，适用于不支持流式的服务。'
                              : '不请求摘要，逐段显示正文。'}
                      </small>
                    </label>
                    <label>
                      API Key
                      <input
                        type="password"
                        autoComplete="off"
                        maxLength={8192}
                        ref={keyInput}
                        value={secret}
                        placeholder={
                          retained
                            ? '已保存到系统凭据库，留空保留'
                            : storedKey && !forget
                              ? '本次已填写，留空保留'
                              : draft.needsKey && !forget
                                ? same?'尚未保存，请填写 API Key':'地址或协议已变更，请重新填写'
                                : '无需鉴权时留空'
                        }
                        onChange={(e) => {
                          modify({})
                          secretSet(e.target.value)
                          forgetSet(false)
                          mark({})
                        }}
                      />
                    </label>
                    {canPersist && !forget && !retained && (
                      <label className="remember-secret">
                        <input
                          type="checkbox"
                          checked={remember}
                          onChange={(e) => {setRemember(e.target.checked);change(true)}}
                        />
                        保存到系统凭据库
                      </label>
                    )}
                    <div className="address">
                      {forget
                        ? '保存后将清除密钥。'
                        : retained
                          ? '此连接的所有模型共用已保存的密钥。'
                          : missing?reason:remember
                            ? '保存服务后，重启或切换执行器可复用。'
                            : '密钥仅本窗口有效。'}
                      {!missing&&!forget && '修改地址或连接协议后需重新填写。'}
                      {(storedKey || draft.needsKey) && !forget && (
                        <button
                          className="link"
                          onClick={() => {
                            modify({})
                            secretSet('')
                            forgetSet(true)
                            mark({})
                          }}
                        >
                          清除密钥
                        </button>
                      )}
                    </div>
                  </>
                )}
                <div className="catalog-head">
                  <h3>
                    模型{' '}
                    <small>
                      {count} / {draft.models.length} 已启用
                    </small>
                  </h3>
                  {draft.models.length > 0 && (
                    <button
                      className="link"
                      aria-expanded={adding || !!manual}
                      disabled={!!manual}
                      onClick={() => addingSet(!adding)}
                    >
                      {adding ? '收起手填' : '手动添加'}
                    </button>
                  )}
                  <button className="sub" title="GET /models，不调用推理" onClick={() => void request()}>
                    <Download />
                    获取模型
                  </button>
                </div>
                {(!draft.models.length || adding || !!manual) && (
                  <div className="catalog-add">
                    <input
                      aria-label="模型 ID"
                      placeholder="手动输入模型 ID"
                      maxLength={128}
                      value={manual}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) add()
                      }}
                      onChange={(e) => {
                        reset()
                        change(true)
                        enter(e.target.value)
                      }}
                    />
                    <button className="sub" disabled={!manual.trim()} onClick={add}>
                      <Plus />
                      添加
                    </button>
                  </div>
                )}
                {draft.models.length > 0 && (
                  <>
                    <div className="catalog-filters">
                      <input
                        type="search"
                        aria-label="筛选模型"
                        placeholder="搜索模型 ID"
                        value={search}
                        onChange={(e) => {
                          filter(e.target.value)
                          more(100)
                        }}
                      />
                      <div className="segments" aria-label="按模型状态筛选" role="group">
                        {['全部', '已启用', '未启用', '收藏'].map((item) => (
                          <button
                            key={item}
                            aria-pressed={item === group}
                            onClick={() => {
                              groupSet(item)
                              more(100)
                            }}
                          >
                            {item}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="catalog-actions">
                      <span>匹配 {shown.length} 个 · 可逐项选择协议和推理强度</span>
                      {inactive.size > 0 && (
                        <button
                          className="link"
                          onClick={() => {
                            modify({
                              models: draft.models.map((m) =>
                                inactive.has(m) ? { ...m, enabled: true } : m,
                              ),
                            })
                            show('已勾选 ' + inactive.size + ' 个模型，保存后生效。')
                          }}
                        >
                          启用匹配项（{inactive.size}）
                        </button>
                      )}
                    </div>
                    <div className="catalog-rows">
                      {shown.slice(0, limit).map((m) => (
                        <div key={m.id} className="catalog-row">
                          <label className="check" title={m.model}>
                            <input
                              type="checkbox"
                              aria-label={'启用 ' + m.model}
                              checked={m.enabled}
                              onChange={(e) => update(m, { enabled: e.target.checked })}
                            />
                            <span>{m.model}</span>
                          </label>
                          <select
                            aria-label={'协议 ' + m.model}
                            value={m.protocol}
                            onChange={(e) => update(m, { protocol: e.target.value as Protocol })}
                          >
                            {options}
                          </select>
                          <select
                            className="effort-default"
                            title="模型默认推理强度"
                            aria-label={'推理强度 ' + m.model}
                            value={m.effort ?? 'auto'}
                            onChange={(e) => update(m, { effort: e.target.value as Effort })}
                          >
                            {Object.entries(efforts).map(([id, label]) => (
                              <option key={id} value={id}>
                                {'推理 · ' + label}
                              </option>
                            ))}
                          </select>
                          <button
                            className="mini"
                            title="收藏"
                            aria-label={'收藏 ' + m.model}
                            aria-pressed={m.favorite}
                            onClick={() => update(m, { favorite: !m.favorite })}
                          >
                            <Star fill={m.favorite ? 'currentColor' : 'none'} />
                          </button>
                          <button
                            className="link"
                            disabled={!m.enabled}
                            aria-label={'设为默认 ' + m.model}
                            aria-pressed={effectiveDefault === m.id}
                            onClick={() => {
                              if (setDefaultNow) {
                                try {
                                  setDefaultNow(m.id)
                                  prefer(m.id)
                                  show('默认模型已设为 ' + m.model + '，新聊天生效')
                                } catch (e) {
                                  fail(message(e))
                                }
                                return
                              }
                              prefer(m.id)
                              change(true)
                            }}
                          >
                            {effectiveDefault === m.id ? (
                              <>
                                <Check />
                                默认
                              </>
                            ) : (
                              '设默认'
                            )}
                          </button>
                          <button
                            className="link"
                            aria-label={'测试 ' + m.model}
                            onClick={() => void request(m)}
                          >
                            {tested[m.id] || '测试'}
                          </button>
                          <button
                            className="mini"
                            aria-label={'移除 ' + m.model}
                            title="保存后移除"
                            onClick={() => {
                              modify({ models: draft.models.filter((x) => x !== m) })
                              if (m.id === preferred) prefer(null)
                            }}
                          >
                            <Trash2 />
                          </button>
                        </div>
                      ))}
                      {!shown.length && (
                        <p>
                          没有匹配的模型　
                          <button className="link" onClick={clearView}>
                            清除筛选
                          </button>
                        </p>
                      )}
                      {shown.length > limit && (
                        <button className="link" onClick={() => more(limit + 100)}>
                          显示更多（剩余 {shown.length - limit} 个）
                        </button>
                      )}
                    </div>
                  </>
                )}
              </fieldset>
            </div>
            {receipt && (
              <p className="success" role="status">
                {receipt}
              </p>
            )}
            {(error || problem) && (
              <p role="alert" className="error">
                {error || problem}
              </p>
            )}
            {busy === 'saving' ? (
              <footer role="status">正在更新服务…</footer>
            ) : removing ? (
              <div className="confirm">
                <p>
                  {saved?.models.some((m) => pinned.includes(m.id)) ? '引用它的智能体将暂停调用。' : ''}
                  确定移除“{saved?.name}”及其模型{saved?.credentialId ? '和已保存的密钥' : ''}吗？
                </p>
                <footer>
                  <button className="sub" onClick={reset}>
                    取消
                  </button>
                  <button className="sub danger" onClick={remove}>
                    确认移除
                  </button>
                </footer>
              </div>
            ) : pending || leaving ? (
              <footer className="draft-guard">
                <DraftActions
                  keepEditing={reset}
                  discard={() => (pending ? select(pending) : close())}
                  discardLabel={pending ? '放弃并切换' : undefined}
                />
              </footer>
            ) : busy ? (
              <footer>
                <span>{busy === 'list' ? '正在获取模型…' : '正在测试…'}</span>
                <button className="sub" onClick={reset}>
                  停止
                </button>
              </footer>
            ) : (
              <footer>
                <span>测试会调用模型，可能计费</span>
                <div className="line">
                  {!primary && (
                    <button className="sub" onClick={() => apply(true)} disabled={!!error}>
                      保存并设为默认
                    </button>
                  )}
                  <button className={setDefaultNow && !dirty ? 'sub' : 'primary'} onClick={() => apply(primary)} disabled={!!error}>
                    保存服务
                  </button>
                </div>
              </footer>
            )}
          </div>
        )}
      </div>
    </Dialog>
  )
}
