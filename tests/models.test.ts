import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  newService,
  withManaged,
  encodeServices,
  cleanService,
  normalizeBase,
  readServices,
  saveConnection,
  connections,
  type Service,
  removeService,
  resolveService,
  currentKey,
  rememberKey,
  type Services,
} from '../src/models/services.ts'
import { modelActions, ModelManager } from '../src/models/transport.ts'
import { createCatalog } from '../src/core/runtime.ts'
import { parseCustom } from '../src/core/custom.ts'
import agent from '../src/models/agent.json' with { type: 'json' }
import skill from '../src/models/workflow.json' with { type: 'json' }

function upsert(book: Services, item: Service, makeDefault: boolean) {
  const [connection] = connections({ items: [cleanService(item)], defaultId: null })
  return saveConnection(book, connection, makeDefault || !book.items.length ? item.id : book.defaultId)
}
const empty: Services = { items: [], defaultId: null }
test('managed defaults never replace a personal default or enter a backup', () => {
  const cloud = {
    ...newService(),
    name: 'account',
    model: 'example',
    baseUrl: 'https://example.org/v1',
    needsKey: true,
    managed: crypto.randomUUID(),
  }
  assert.equal(withManaged(empty, [cloud]).defaultId, cloud.id)
  const personal = upsert(empty, first, true)
  const joined = withManaged(personal, [cloud])
  assert.equal(joined.defaultId, personal.defaultId)
  assert.equal(joined.items.length, 2)
  assert.throws(() => encodeServices(joined))
  assert.equal(JSON.stringify(cleanService(cloud)).includes(cloud.managed), false)
  assert.equal(withManaged(personal, []), personal)
})
test('withManaged honors an explicit chosen default across personal and managed services', () => {
  const cloud = {
    ...newService(),
    name: 'account',
    model: 'cloud-model',
    baseUrl: 'https://cloud.example.org/v1',
    needsKey: true,
    managed: crypto.randomUUID(),
  }
  const personal = upsert(empty, first, true)
  const chosen = withManaged(personal, [cloud], cloud.id)
  assert.equal(chosen.defaultId, cloud.id)
  assert.equal(resolveService(chosen, 'default')?.model, 'cloud-model')
  const missing = withManaged(personal, [cloud], 'missing-service')
  assert.equal(missing.defaultId, personal.defaultId)
  const disabled = { ...cloud, id: 'disabled-cloud', enabled: false }
  assert.equal(withManaged(personal, [disabled], disabled.id).defaultId, personal.defaultId)
})
const first = {
  ...newService(),
  name: 'first',
  model: 'm1',
  baseUrl: 'https://one.example/v1',
  needsKey: true,
}
const second = { ...newService(), name: 'second', model: 'm2', baseUrl: 'https://two.example/api/v1' }
test('默认服务与固定引用独立，删除不会把请求改投其他地址', () => {
  const a = upsert(empty, first, false)
  assert.equal(a.defaultId, first.id)
  const b = upsert(a, second, true)
  assert.equal(resolveService(b, 'default')?.model, 'm2')
  assert.equal(resolveService(b, first.id)?.model, 'm1')
  const c = removeService(b, second.id)
  assert.equal(resolveService(c, 'default'), undefined)
  assert.equal(resolveService(c, second.id), undefined)
  assert.equal(resolveService(c, first.id)?.model, 'm1')
  assert.throws(() => upsert(c, { ...second, name: 'first' }, false), /重复/)
  assert.throws(() => readServices(JSON.stringify({ ...c, defaultId: second.id })), /异常/)
  assert.throws(() => readServices('null'))
})
test('白名单持久化与密钥隔离，切站、换协议、模型、服务都无法复用', async () => {
  const extra = { ...first, apiKey: 'sensitive', body: 'private' }
  const saved = upsert(empty, extra, true)
  assert.doesNotMatch(JSON.stringify(saved), /sensitive|private/)
  rememberKey(first, 'sensitive')
  assert.equal(currentKey(first), 'sensitive')
  for (const row of [
    { ...first, baseUrl: second.baseUrl },
    { ...first, model: 'm2' },
    { ...first, id: second.id },
    { ...first, protocol: 'messages' as const },
  ])
    assert.equal(currentKey(row), '')
  rememberKey(first, '')
  await assert.rejects(
    new ModelManager(saved).run(
      first.id,
      { instructions: 'i', prompt: 'p' },
      new AbortController().signal,
    ),
    /密钥/,
  )
})
test('基址规范保留网关前缀，拒绝参数、凭据、错误协议和明文外部地址', () => {
  assert.equal(normalizeBase('https://example.com/'), 'https://example.com/v1')
  assert.equal(normalizeBase('http://[::1]:8000/prefix/v1/'), 'http://[::1]:8000/prefix/v1')
  for (const url of [
    'https://user' + ':secret@example.org',
    'http://example.com',
    'https://example.com/v1?key=x',
    'http://localhost.invalid',
    'file:///tmp',
    'https://example.com/v1/responses',
    'https://example.com/#bad',
  ])
    assert.throws(() => normalizeBase(url))
  assert.throws(() => cleanService({ ...first, protocol: 'unknown' as never }))
})
test('文本工作流能跟随默认或固定服务，纯本机流程仍不允许模型', async () => {
  const catalog = createCatalog([skill], modelActions)
  const custom = { ...agent, id: 'local-' + crypto.randomUUID(), model: first.id }
  assert.deepEqual(parseCustom(JSON.stringify([custom])), [custom])
  assert.equal(catalog.resolve(agent).usesModel, true)
  const job = catalog.resolve(custom)
  assert.throws(() => catalog.resolve({ ...agent, model: null }), /模型/)
  const events: string[] = []
  await assert.rejects(
    job.run({ service: first, instructions: 'hello', prompt: ' ' }, new AbortController().signal, (e) =>
      events.push(e.state),
    ),
    /检查问题/,
  )
  assert.deepEqual(events, ['running', 'failed'])
})

test('统一模型服务向所有执行器只签发引用，执行器无法改写地址、凭据、模型和协议', async () => {
  const targets: Record<string, unknown>[][] = []
  const requests: Record<string, unknown>[] = []
  const mock = {
    transformCallback: () => 1,
    async invoke(command: string, args: Record<string, unknown>) {
      if (command === 'register_models') {
        targets.push(args.targets as Record<string, unknown>[])
        return 'rev-' + targets.length
      }
      assert.equal(command, 'model_text')
      requests.push(args.query as Record<string, unknown>)
      return 'receipt'
    },
  }
  Object.assign(globalThis, { isTauri: true, window: { __TAURI_INTERNALS__: mock } })
  try {
    for (const protocol of ['responses', 'messages', 'chat'] as const) {
      const managed = { ...first, protocol }
      rememberKey(managed, 'fixture-token')
      const manager = new ModelManager(upsert(upsert(empty, second, true), managed, true))
      const signal = new AbortController().signal
      const history = [
        { role: 'user' as const, content: 'example' },
        { role: 'assistant' as const, content: 'sample' },
      ]
      const input = { instructions: 'instruction', prompt: 'question', history }
      await manager.publish()
      for (const engine of ['pi', 'codex', 'claude', 'dsh', 'freehand', 'direct'] as const) {
        const forged = {
          ...input,
          engine,
          service: second,
          baseUrl: second.baseUrl,
          model: 'wrong',
          apiKey: 'wrong',
        }
        assert.equal(await manager.run('default', forged, signal), 'receipt')
        assert.deepEqual(requests.at(-1), {
          ...input,
          executor: engine,
          modelRef: managed.id,
          revision: 'rev-' + targets.length,
        })
      }
      const job = createCatalog([skill], modelActions).resolve(agent)
      assert.equal(
        await job.run({ ...input, manager, modelRef: second.id }, signal, () => {}),
        'receipt',
      )
      assert.equal(requests.at(-1)?.modelRef, second.id)
      assert.equal(targets.at(-1)?.[1]?.apiKey, 'fixture-token')
      assert.equal(targets.at(-1)?.[1]?.protocol, protocol)
      await assert.rejects(manager.run('removed', input, signal), /未找到/)
      rememberKey(managed, '')
    }
    assert.equal(targets.length, 3)
    assert.equal(requests.length, 21)
  } finally {
    rememberKey(first, '')
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'isTauri')
  }
})
test('Codex 普通聊天的原生轮次标识只作为宿主查询字段传递', async () => {
  const requests: Record<string, unknown>[] = []
  const mock = {
    transformCallback: () => 1,
    async invoke(command: string, args: Record<string, unknown>) {
      if (command === 'register_models') return 'native-revision'
      assert.equal(command, 'model_text')
      requests.push(args.query as Record<string, unknown>)
      return 'native-receipt'
    },
  }
  Object.assign(globalThis, { isTauri: true, window: { __TAURI_INTERNALS__: mock } })
  try {
    const service = { ...first, executor: 'codex' }
    rememberKey(service, 'fixture-token')
    const manager = new ModelManager(upsert(empty, service, true))
    const nativeConversation = {
      threadId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      ephemeral: false,
      forkFrom: { conversationId: crypto.randomUUID(), turnId: crypto.randomUUID() },
    }
    await manager.publish()
    assert.equal(
      await manager.run(
        'default',
        { instructions: 'instruction', prompt: 'question', engine: 'codex', nativeConversation },
        new AbortController().signal,
      ),
      'native-receipt',
    )
    assert.deepEqual(requests.at(-1)?.nativeConversation, nativeConversation)
    await manager.run(
      'default',
      { instructions: 'instruction', prompt: 'question', engine: 'direct' },
      new AbortController().signal,
    )
    assert.equal('nativeConversation' in (requests.at(-1) ?? {}), false)
  } finally {
    rememberKey(first, '')
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'isTauri')
  }
})

test('模型目录在保存前拒绝不合法的模型和引用', () => {
  for (const model of ['-x', 'bad\0id', 'line\nbreak'])
    assert.throws(() => cleanService({ ...first, model }))
  assert.throws(() => cleanService({ ...first, id: 'model-' + '-'.repeat(36) }))
})

import { exportTemplate, importTemplate } from '../src/core/templates.ts'
test('跨产品模板需要同版本技能，导入产生新标识并移除账号与服务绑定', () => {
  const catalog = createCatalog([skill], modelActions)
  const template = exportTemplate({ ...agent, model: first.id }, [skill])
  assert.ok(!template.includes(first.id))
  const imported = importTemplate(template, [skill])
  assert.equal(imported.model, 'default')
  assert.notEqual(imported.id, agent.id)
  assert.equal(catalog.resolve(imported).id, agent.workflow)
  assert.throws(() => importTemplate(template, [{ ...skill, version: '9' }]))
  assert.throws(() =>
    importTemplate(JSON.stringify({ ...JSON.parse(template), model: first.id }), [skill]),
  )
})
