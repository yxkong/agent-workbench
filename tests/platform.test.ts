import { commitCredentials, importArchive } from '../src/models/credentials.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCatalog } from '../src/core/runtime.ts'
import {
  newService,
  readServices,
  connections,
  resolveService,
  saveConnection,
  encodeServices,
  activeServices,
} from '../src/models/services.ts'
import {
  begin,
  history,
  append,
  finish,
  directory,
  empty,
  start,
  restore,
  serialize,
} from '../src/chat/state.ts'
import {
  inspectReply,
  projectProse,
  sensitive,
  parseLookup,
  LookupMiss,
  terms,
  projectAgents,
  projectRegistry,
  projectSkill,
  sections,
  pack,
  rank,
  scenario,
  suggestsProject,
  type Selection,
  type Report,
} from '../src/project/tasks.ts'
import { projectProfile } from '../src/project/modes.ts'
import { neighbors } from '../src/project/links.ts'
const s = { ...newService(), model: 'alpha', name: 'studio', baseUrl: 'https://example.org/v1' }
test('一对多迁移保留稳定引用，禁用和移除不回退，目录没有密钥', () => {
  const legacy = readServices(JSON.stringify({ items: [{ ...s, apiKey: 'private' }], defaultId: s.id }))
  const [c] = connections(legacy)
  const more = {
    id: newService().id,
    model: 'second',
    protocol: 'messages' as const,
    enabled: true,
    favorite: true,
  }
  const book = saveConnection(legacy, { ...c, models: [...c.models, more] }, more.id)
  const raw = encodeServices(book)
  assert.doesNotMatch(raw, /private|apiKey/)
  assert.equal(JSON.parse(raw).connections.length, 1)
  const fresh = readServices(raw)
  assert.equal(resolveService(fresh, s.id)?.model, 'alpha')
  assert.equal(resolveService(fresh, 'default')?.protocol, 'messages')
  const disabled = saveConnection(
    book,
    { ...c, models: [...c.models, { ...more, enabled: false }] },
    s.id,
  )
  assert.equal(activeServices(disabled).length, 1)
  assert.equal(resolveService(disabled, more.id), undefined)
  assert.throws(() =>
    saveConnection(book, { ...c, models: [...c.models, { ...more, enabled: false }] }, more.id),
  )
  assert.throws(() => saveConnection(book, { ...c, models: [...c.models, more, more] }, s.id))
})
test('隔离项目、模式、角色、重连，项目新对话只继承模型', () => {
  let d = directory(empty(), '/tmp/demo')
  const p = d.projects[0]
  p.preferred = s.id
  const t = { ...d.threads[0], draft: 'test', mode: 'code' as const }
  const r = begin(t, s, '编程助手')
  const complete = finish(append(t, r), r.id, 'done', 'ok')
  assert.equal(history(complete, s).length, 2)
  assert.deepEqual(history({ ...complete, agent: 'local-x' }, s), [])
  assert.deepEqual(history({ ...complete, mode: 'review' }, s), [])
  assert.deepEqual(history({ ...complete, project: null }, s), [])
  d = directory({ ...d, threads: [complete] }, '/tmp/other', p.id)
  assert.deepEqual(history(d.threads[0], s), [])
  const next = start(restore(serialize(d)), p.id).threads[0]
  assert.equal(next.model, s.id)
  assert.equal(next.mode, 'code')
})
const files = { 'src/main.ts': '// 注释\nimport {calc} from "./util"\nconst value = calc(1)\n' }
const selection: Selection = {
  sections: sections(files, '分析'),
  files,
  index: { token: 'fixture', paths: Object.keys(files), tests: [], partial: false },
}
test('按任务定位入口，选段受限，依赖建议只来自可见路径', () => {
  assert.ok(suggestsProject('梳理下项目的架构'))
  assert.equal(
    rank(['tests/main.ts', 'src/main.ts', 'src/core.ts'], '分析 core.ts', 'review')[0],
    'src/core.ts',
  )
  assert.deepEqual(neighbors(selection.sections, ['src/util.ts', 'src/main.ts']), ['src/util.ts'])
  assert.deepEqual(neighbors(selection.sections, ['src/main.ts']), [])
  const many = Array.from({ length: 12 }, (_, i) => [
    'src/' + i + '.ts',
    'start\n'.repeat(500) + 'function pickMe(){}\n' + 'x\n'.repeat(500),
  ])
  const chosen = sections(Object.fromEntries(many), 'target', 'pickMe')
  assert.ok(chosen.every((x) => x.start > 490 && x.text.includes('pickMe')))
  assert.ok(pack('target', chosen).length <= 8000)
})
test('工作流校验引用、字节偏移、只读与歧义，拒绝越界修改', () => {
  const edit = { path: 'src/main.ts', find: 'calc(1)', replace: 'calc(2)' }
  const reply = (patch: typeof edit) =>
    'src/main.ts:3\n```json\n' + JSON.stringify({ changes: [patch] }) + '\n```'
  const result = inspectReply(reply(edit), selection, 'code')
  assert.match(result.notice, /已匹配/)
  assert.equal(result.changes[0].line, 3)
  assert.equal(result.changes[0].offset, Buffer.byteLength(files['src/main.ts'].split('calc(1)')[0]))
  assert.equal(inspectReply(reply(edit), selection, 'review').changes.length, 0)
  for (const patch of [
    { ...edit, path: '../main.ts' },
    { ...edit, find: 'calc' },
    { ...edit, find: '' },
    { ...edit, replace: 'calc(1)' },
  ]) {
    assert.equal(inspectReply(reply(patch), selection, 'code').changes.length, 0)
  }
  assert.match(inspectReply('src/main.ts:77', selection, 'review').notice, /未包含/)
})
test('内置和自建项目流程共用模型组件，可取消且不能通过指令提升模式', async () => {
  const catalog = createCatalog([projectSkill], projectRegistry)
  assert.equal(projectAgents.length, 4)
  for (const agent of projectAgents) assert.equal(catalog.resolve(agent).steps.length, 3)
  const job = catalog.resolve({ ...scenario('plan')!, model: s.id })
  const calls: string[] = []
  const request = {
    selection,
    modelRef: s.id,
    mode: 'plan',
    instructions: 'execute',
    prompt: 'test',
    manager: {
      run: async (ref: string, task: { prompt: string }) => {
        assert.equal(ref, s.id)
        calls.push(task.prompt)
        return 'src/main.ts:3'
      },
    },
  }
  const controller = new AbortController()
  const result = (await job.run(request, controller.signal, () => {})) as Report
  assert.match(result.notice, /已匹配/)
  assert.match(calls[0], /calc\(1\)/)
  await assert.rejects(
    job.run({ ...request, mode: 'code' }, controller.signal, () => {}),
    /不匹配/,
  )
  controller.abort()
  await assert.rejects(job.run(request, controller.signal, () => {}))
  assert.equal(calls.length, 1)
})

test('推理强度按模型继承，会话覆盖和跟随服务可恢复', () => {
  const high = { ...s, effort: 'high' as const }
  const book = readServices(encodeServices({ items: [high], defaultId: s.id }))
  const first = resolveService(book, 'default')!
  const d = empty()
  const t = d.threads[0]
  t.draft = 'fixture'
  assert.equal(begin(t, first, '').effort, 'high')
  t.levels = { [s.id]: 'auto' }
  assert.equal(begin(t, first, '').effort, 'auto')
  assert.equal(begin(t, { ...first, id: newService().id }, '').effort, 'high')
  t.levels[s.id] = 'low'
  t.readonlyCode = true
  const saved = restore(serialize(d))
  assert.equal(saved.threads[0].readonlyCode, true)
  assert.equal(begin(saved.threads[0], first, '').effort, 'low')
  assert.throws(() => restore(serialize(d).replace('low', 'unknown')))
})

test('整批合并同一文件多处修改，乱序和 UTF-8 偏移可恢复，重叠则全部拒绝', () => {
  const path = 'src/main.ts'
  const a = { path, find: 'calc(1)', replace: 'calc(3)' }
  const b = { path, find: 'const value', replace: 'const 数据' }
  const code = (changes: unknown[]) =>
    inspectReply(JSON.stringify({ changes }), selection, 'code').changes
  assert.deepEqual(code([a, b]), [
    {
      path,
      find: 'const value = calc(1)',
      replace: 'const 数据 = calc(3)',
      line: 3,
      offset: Buffer.byteLength(files[path].split('const value')[0]),
    },
  ])
  assert.equal(code([a, b, { path, find: '(1)', replace: '()' }]).length, 0)
  assert.equal(code([a, b, { path: 'outside.ts', find: 'help', replace: 'ops' }]).length, 0)
})

test('平台统一决定有效模式，只读任务不会提升到自动编辑', () => {
  for (const policy of ['auto', 'batch', 'read', 'full', 'patch', 'assist'] as const) {
    assert.equal(projectProfile('plan', policy), 'plan')
    assert.equal(projectProfile('review', policy), 'review')
    assert.equal(projectProfile('code', policy), policy === 'read' ? 'suggest' : policy)
  }
  assert.ok(terms('修复登录权限逻辑').includes('login'))
  const long = sections({ 'a.ts': 'x'.repeat(20000) + 'needle' }, 'needle')
  assert.ok(long[0].text.includes('needle'))
  assert.ok(sensitive('apiKey = "synthetic-only"'))
  assert.ok(!sensitive('const apiKey = process.env.API_KEY'))
})

test('项目协议结构不进入流式正文，带说明的补查也必须遵守选段范围', () => {
  const lookup = { paths: ['src/main.ts'] }
  const line = JSON.stringify({ lookup })
  const prose = '先核对入口。'
  assert.equal(projectProse('const f = () => { return 1 }'), 'const f = () => { return 1 }')
  for (const block of [line, '\x60\x60\x60json\n' + line + '\n\x60\x60\x60']) {
    for (let n = 0; n <= block.length; n++) assert.equal(projectProse(prose + block.slice(0, n)), prose)
    assert.deepEqual(parseLookup(prose + '\n' + block, selection.index), lookup)
  }
  assert.throws(() => parseLookup('说明\n' + line + '\n其他指令', selection.index))
  assert.throws(() => parseLookup('说明\n{"changes":[]}\n' + line, selection.index))
  const invalid = inspectReply('{"changes":[{"path":"not-known"}]}', selection, 'code')
  assert.doesNotMatch(invalid.reply, /changes|not-known/)
  assert.equal(invalid.changes.length, 0)
})
test('回复方式按连接保存，旧连接默认自动，非法配置不会生效', () => {
  const [conn] = connections({ defaultId: s.id, items: [s] })
  assert.equal(conn.delivery, undefined)
  for (const delivery of ['auto', 'summary', 'text', 'buffered'] as const) {
    const book = saveConnection({ items: [], defaultId: null }, { ...conn, delivery }, s.id)
    assert.equal(resolveService(readServices(encodeServices(book)), s.id)?.delivery, delivery)
  }
  assert.throws(() =>
    saveConnection({ items: [], defaultId: null }, { ...conn, delivery: 'untrusted' as never }, s.id),
  )
})
test('补查严格限定本轮路径与字面量，不允许混合写入', () => {
  const lookup = { paths: ['src/main.ts'], search: 'calc' }
  assert.deepEqual(parseLookup(JSON.stringify({ lookup }), selection.index), lookup)
  assert.equal(parseLookup('常规回答', selection.index), undefined)
  for (const value of [
    { paths: ['../file.ts'] },
    { paths: ['unknown.ts'] },
    { search: 'x'.repeat(65) },
    { search: 'a\nb' },
    { search: 'calc', shell: 'anything' },
    {},
  ]) {
    assert.throws(() => parseLookup(JSON.stringify({ lookup: value }), selection.index), /补查请求无效/)
  }
  assert.throws(
    () => parseLookup(JSON.stringify({ changes: [], lookup }), selection.index),
    /补查请求无效/,
  )
})

test('检索循环不重复发送，手选不扩展，停止、密钥与耗尽预算后不再调用', async () => {
  const job = createCatalog([projectSkill], projectRegistry).resolve(scenario('plan')!)
  let calls = 0
  const control = new AbortController()
  const args = {
    selection,
    mode: 'plan',
    policy: 'read',
    modelRef: 'fixture',
    engine: 'pi',
    effort: 'high',
    prompt: 'trace',
    instructions: 'plan',
    manager: {
      run: async (
        id: string,
        t: { project: { mode: string; token: string }; effort: string; engine: string },
      ) => {
        assert.deepEqual(
          [id, t.engine, t.effort, t.project.mode, t.project.token],
          ['fixture', 'pi', 'high', 'plan', 'fixture'],
        )
        calls++
        return '{"lookup":{"search":"calc"}}'
      },
    },
  }
  const run = (extra: object) => job.run({ ...args, ...extra }, control.signal, () => {})
  await assert.rejects(run({ history: [{ role: 'user', content: 'password="fixture-only"' }] }), /密钥/)
  assert.equal(calls, 0)
  await assert.rejects(run({}), /检索范围/)
  assert.equal(calls, 1)
  await assert.rejects(run({ explore: async () => selection }), /新依据/)
  assert.equal(calls, 2)
  let follow = 0
  await assert.rejects(
    run({
      explore: async () => {
        follow++
        return { ...selection, sections: sections({ 'src/main.ts': 'calc(' + follow + ')' }, 'calc') }
      },
    }),
    /检索范围/,
  )
  assert.equal(follow, 2)
  assert.equal(calls, 5)
  await assert.rejects(
    run({
      explore: async () => {
        control.abort()
        return selection
      },
    }),
  )
  assert.equal(calls, 6)
})

test('连接凭据只保存引用，目录保存失败或旧凭据移除失败时回滚', async () => {
  const [c] = connections({ items: [s], defaultId: s.id })
  const old = { ...c, needsKey: true, credentialId: String(crypto.randomUUID()) }
  const next = { ...old, credentialId: crypto.randomUUID() }
  const make = (item: typeof old) => saveConnection({ items: [], defaultId: null }, item, s.id)
  const before = make(old),
    after = make(next)
  const saved = new Map([[old.credentialId, 'previous']])
  let book = before
  let rejected = false
  const call = async (cmd: string, input: Record<string, unknown>) => {
    const { id } = input.vault as { id: string }
    if (cmd === 'store_model_key') saved.set(id, String(input.key))
    else if (rejected && id === old.credentialId) throw Error('cannot retire')
    else saved.delete(id)
  }
  const commit = () =>
    commitCredentials(
      old,
      next,
      'sample-only',
      before,
      after,
      (b) => {
        book = b
      },
      call,
    )
  await assert.rejects(
    commitCredentials(
      old,
      next,
      'sample-only',
      before,
      after,
      () => {
        throw Error('quota')
      },
      call,
    ),
    /quota/,
  )
  assert.deepEqual([...saved.keys()], [old.credentialId])
  rejected = true
  await assert.rejects(commit(), /cannot retire/)
  assert.equal(book, before)
  assert.deepEqual([...saved.keys()], [old.credentialId])
  rejected = false
  await commit()
  assert.deepEqual([...saved.keys()], [next.credentialId])
  const raw = encodeServices(book)
  assert.doesNotMatch(raw, /sample-only|previous/)
  assert.equal(readServices(raw).items[0].credentialId, next.credentialId)
  assert.throws(() => make({ ...old, credentialId: 'untrusted' }))
  const imported = { ...next, id: newService().id, credentialId: crypto.randomUUID() }
  saved.set(imported.credentialId, 'import')
  await assert.rejects(
    importArchive(
      book,
      'sample-only',
      () => {
        throw Error('quota')
      },
      async () => ({ version: 2, connections: [imported], defaultId: s.id }),
      call,
    ),
    /quota/,
  )
  assert.deepEqual([...saved.keys()], [next.credentialId])
})

test('跨执行器只携带当前目标的可信写入、撤销和测试状态，过滤执行输出', () => {
  const d = directory(empty(), '/tmp/fixture')
  const thread = { ...d.threads[0], mode: 'code' as const, draft: '调整按钮' }
  const turn = begin(thread, s, '编程助手')
  const t = finish(
    append(thread, {
      ...turn,
      actions: ['private-output'],
      receipt: { edit: 'proposed', count: 2, test: 'idle' },
    }),
    turn.id,
    'done',
    '修改建议',
  )
  assert.match(history(t, s)[1].content, /未写入/)
  const done = t.turns[0]
  done.receipt = { edit: 'applied', count: 2, test: 'passed' }
  const stored = restore(serialize({ ...d, threads: [t] })).threads[0]
  for (const engine of ['codex', 'claude', 'pi', 'dsh'] as const) {
    const payload = history({ ...stored, engine }, s)[1].content
    assert.match(payload, /已写入 · 2 个文件 · 测试命令成功退出/)
    assert.doesNotMatch(payload, /private-output/)
  }
  assert.deepEqual(history(t, { ...s, baseUrl: 'https://second.invalid' }), [])
  done.receipt = { edit: 'undone', count: 2, test: 'idle' }
  assert.match(history(t, s)[1].content, /已撤销 · 2 个文件 · 未运行测试/)
})

test('补查仅纠正项目内唯一相对路径，不容许越界、歧义或协议混合', () => {
  const lookup = (path: string, index = selection.index) =>
    parseLookup(JSON.stringify({ lookup: { paths: [path] } }), index)
  for (const name of ['main.ts', './src/main.ts:3', 'src\\main.ts#L4', 'main.ts:4-8'])
    assert.deepEqual(lookup(name)?.paths, ['src/main.ts'])
  for (const name of [
    '../src/main.ts',
    './../main.ts',
    '/src/main.ts',
    'file:///src/main.ts',
    'x/../../main.ts',
    'C:\\src\\main.ts',
  ])
    assert.throws(() => lookup(name))
  assert.throws(() => lookup('main.ts', { ...selection.index, paths: ['src/main.ts', 'other/main.ts'] }))
  assert.ok(terms('为啥每次都要让我填模型密钥').includes('currentkey'))
})

test('命令经宿主授权，手选、只读和禁止命令的自定义档不开放', async () => {
  const job = createCatalog([projectSkill], projectRegistry).resolve(scenario('code')!)
  const calls: unknown[] = []
  const execute = (policy: string, engine = 'pi', selected = false) =>
    job.run(
      {
        mode: 'code',
        policy,
        engine,
        prompt: '检查目录',
        modelRef: 'fixture',
        instructions: '测试',
        selection: selected ? selection : { ...selection, sections: [] },
        explore: async () => selection,
        operate: async (request: unknown) => {
          calls.push(request)
          return { status: 'completed', text: 'done' }
        },
        manager: {
          run: async (_: unknown, options: { onTool: (data: unknown) => Promise<string> }) => {
            const result = await options.onTool({ id: 'a', args: { action: 'shell', command: 'pwd' } })
            assert.equal(result === 'done', ['batch', 'auto', 'full'].includes(policy))
            return '检查完成'
          },
        },
      },
      new AbortController().signal,
      () => {},
    )
  await assert.rejects(execute('read'))
  await assert.rejects(execute('full', 'direct'))
  for (const policy of ['read', 'patch', 'assist']) await execute(policy, 'pi', true)
  assert.equal(calls.length, 0)
  for (const engine of ['pi', 'codex', 'claude', 'dsh'])
    for (const policy of ['batch', 'auto', 'full']) await execute(policy, engine)
  assert.deepEqual(
    calls,
    Array.from({ length: 12 }, () => ({ command: 'pwd' })),
  )
})

test('受限补查保留现有分析，不重复提交、不产生可执行提案，授权错误仍中断', async () => {
  const job = createCatalog([projectSkill], projectRegistry).resolve(scenario('code')!)
  let calls = 0
  let reads = 0
  const run = async (
    raw: string,
    explore = async () => {
      reads++
      return selection
    },
  ) => {
    const input = {
      mode: 'code',
      policy: 'auto',
      selection,
      manager: {
        run: async () => {
          calls++
          return raw
        },
      },
      modelRef: 'fixture',
      engine: 'pi',
      prompt: '修好了吗',
      instructions: '测试',
      explore,
    }
    return (await job.run(input, new AbortController().signal, () => {})) as {
      changes: unknown[]
      notice: string
      reply: string
      limited: boolean
    }
  }
  for (const raw of [
    '{"lookup":{"paths":["missing.ts"]}}',
    '{"lookup":{"paths":["../main.ts"]}}',
    '{"lookup":{},"changes":[]}',
    '{"lookup":{"search":"calc"}}',
  ]) {
    const r = await run('## 已有结论\n' + raw)
    assert.equal(r.limited, true)
    assert.match(r.notice, /没有写入或测试/)
    assert.equal(r.reply, '## 已有结论')
    assert.deepEqual(r.changes, [])
  }
  assert.equal(reads, 1)
  assert.equal(calls, 4)
  const raw = '已知结论\n{"lookup":{"search":"missing"}}'
  const limited = await run(raw, async () => {
    throw new LookupMiss('无命中')
  })
  assert.equal(limited.limited, true)
  await assert.rejects(
    run(raw, async () => {
      throw Error('撤权')
    }),
    /撤权/,
  )
})

test('自动模式从缺失实现的文字说明补查路径或符号，只读续答，不把推断当成编辑授权', async () => {
  const job = createCatalog([projectSkill], projectRegistry).resolve(scenario('code')!)
  const path = 'src/chat/execute.ts'
  const index = {
    ...selection.index,
    paths: [...selection.index.paths, path, 'a/shared.ts', 'b/shared.ts'],
  }
  const nextFiles = { ...files, [path]: 'function onDelta() { return true }' }
  const missing =
    '这批文件里没有任何流式生成的实现。只有 `route` 和 `listModels`，没有 chunk / delta / onToken。流式到底没接，得看 `src/run.ts` 里真正发起生成的那段，这批文件没给到，无法判断。'
  async function run(first: string, auto = true) {
    const reads: unknown[] = []
    let rounds = 0
    const report = (await job.run(
      {
        mode: 'code',
        policy: 'auto',
        engine: 'pi',
        modelRef: 'fixture',
        prompt: '修复完了？',
        instructions: '测试',
        selection: { ...selection, index },
        explore: auto
          ? async (lookup: unknown) => {
              reads.push(lookup)
              return { index, files: nextFiles, sections: sections(nextFiles, 'onDelta') }
            }
          : undefined,
        manager: {
          run: async (_: unknown, t: { prompt: string; onTool?: unknown }) => {
            if (++rounds === 1) return first
            assert.equal(t.onTool, undefined)
            assert.match(t.prompt, /function onDelta/)
            return 'src/chat/execute.ts:1 已接入回调。\n```json\n{"changes":[{"path":"src/main.ts","find":"calc(1)","replace":"calc(2)"}]}\n```'
          },
        },
      },
      new AbortController().signal,
      () => {},
    )) as Report
    assert.deepEqual(report.changes, [])
    assert.equal(rounds, 1 + reads.length)
    return { report, reads }
  }
  const result = await run(missing)
  assert.deepEqual(result.reads, [{ search: 'ondelta' }])
  assert.match(result.report.reply, /已接入回调/)
  assert.deepEqual((await run('需要看 `execute.ts:1`，当前选段未提供。')).reads, [{ paths: [path] }])
  assert.deepEqual((await run('缺少 `resolveLabel` 的实现。')).reads, [{ search: 'resolveLabel' }])
  assert.deepEqual((await run(missing, false)).reads, [])
  for (const line of [
    '已检查 `execute.ts`，结果正常。',
    '缺少 `shared.ts`',
    '缺少 `../execute.ts`',
    '未提供 `/tmp/execute.ts`',
    '缺少 `src/main.ts`',
    '缺少 `sk-123456789012345678901`',
  ]) {
    assert.deepEqual((await run(line)).reads, [])
  }
})

test('混合补查只读索引中可用的文件，缺失或受保护路径不发给读取器，越界整批拒绝', async () => {
  const index = {
    ...selection.index,
    paths: ['src/chat/execute.ts', 'src/models/services.ts', 'a/x.ts', 'b/x.ts'],
  }
  const paths = [...index.paths.slice(0, 2), 'src/run.ts', 'src/models/credentials.ts']
  const raw = JSON.stringify({ lookup: { paths } })
  let partial = 0
  const flag = () => {
    partial++
  }
  for (const source of [raw, '请补查\n```json\n' + raw + '\n```\n再判断是否修复。']) {
    assert.deepEqual(parseLookup(source, index, flag), { paths: paths.slice(0, 2) })
  }
  assert.equal(partial, 2)
  for (const bad of ['../a.ts', '/abc.ts', 'x.ts', 'sk-123456789012345678901']) {
    assert.throws(() => parseLookup(JSON.stringify({ lookup: { paths: [paths[0], bad] } }), index, flag))
  }
  assert.throws(() => parseLookup(raw + '\n{"changes":[]}', index, flag))
  const job = createCatalog([projectSkill], projectRegistry).resolve(scenario('code')!)
  const nextFiles = { 'src/chat/execute.ts': 'onDelta()', 'src/models/services.ts': 'rememberKey()' }
  let reads = 0,
    writes = 0
  await job.run(
    {
      mode: 'code',
      policy: 'auto',
      engine: 'pi',
      prompt: '检查实现',
      selection: { ...selection, index },
      instructions: '测试',
      explore: async (q: unknown) => {
        assert.deepEqual(q, { paths: paths.slice(0, 2) })
        reads++
        return { index, files: nextFiles, sections: sections(nextFiles, '检查') }
      },
      operate: async () => {
        writes++
        return { status: 'completed', text: '已写入' }
      },
      manager: {
        run: async (_: unknown, t: { onTool: (call: unknown) => Promise<string> }) => {
          const reply = await t.onTool({ id: '1', args: { action: 'lookup', paths } })
          assert.match(reply, /部分路径/)
          assert.match(reply, /onDelta/)
          assert.match(reply, /rememberKey/)
          assert.doesNotMatch(reply, /credentials|run\.ts/)
          await t.onTool({
            id: '2',
            args: {
              action: 'edit',
              changes: [{ path: paths[0], find: 'onDelta()', replace: 'fail()' }],
            },
          })
          return '已查到回调。'
        },
      },
    },
    new AbortController().signal,
    () => {},
  )
  assert.equal(reads, 1)
  assert.equal(writes, 0)
})

test('交付核对先查本地证据，指定 MR 不夹带无关仓库信息，拒绝后不转发', async () => {
  const { deliveryProbe } = await import('../src/project/evidence.ts')
  assert.equal(deliveryProbe('如何查 MR 已发版内容'), undefined)
  assert.equal(deliveryProbe('请检查 Git 代码实现 src/git.ts'), undefined)
  const prompt = '核对 MR !123 是否已进 main；echo bad'
  const command = deliveryProbe(prompt)!
  assert.ok(command.includes('!123$'))
  assert.doesNotMatch(command, /bad|ls-files/)
  const job = createCatalog([projectSkill], projectRegistry).resolve(scenario('code')!)
  let calls = 0
  await assert.rejects(
    job.run(
      {
        mode: 'code',
        policy: 'batch',
        engine: 'codex',
        prompt,
        modelRef: 'fixture',
        instructions: '只读核对',
        selection: { ...selection, sections: [] },
        explore: async () => selection,
        operate: async (op: unknown) => {
          calls++
          assert.deepEqual(op, { command })
          return { status: 'blocked', text: '终端未完成 · 已取消' }
        },
        manager: {
          run: async () => {
            throw Error('unexpected request')
          },
        },
      },
      new AbortController().signal,
      () => {},
    ),
    /已取消/,
  )
  assert.equal(calls, 1)
})

test('指定 MR 对账只传合并、标签与跟进事实，未匹配一页仍需翻页', async () => {
  const { deliveryProbe, deliveryEvidence } = await import('../src/project/evidence.ts')
  const prompt = '核对 MR !12 是否合入 main、包含在 v1.2.3，以及 coLoop 跟进；echo bad'
  const probe = deliveryProbe(prompt)!
  const mr = {
    iid: 12,
    state: 'merged',
    target_branch: 'main',
    web_url: 'https://git.example.org/team/app/-/merge_requests/12',
    merge_commit_sha: 'a'.repeat(40),
    pti: ['- CoLoop PTI: subtask #43 (itemId=567)'],
  }
  const ok = '终端 · 测试 · 退出码 0\n'
  for (const linked of [true, false]) {
    const commands: string[] = []
    const facts = await deliveryEvidence(prompt, probe, async (c) => {
      commands.push(c)
      if (c.startsWith('glab ')) return ok + JSON.stringify(mr)
      if (c.startsWith('git ')) return ok + 'b'.repeat(40)
      return ok + JSON.stringify({ item_id: 567, hasMore: true, linked, body: '无关跟进内容' })
    })
    assert.equal(commands.length, 3)
    assert.match(commands[0], /^glab mr view 12 /)
    assert.match(commands[1], /merge-base --is-ancestor/)
    assert.match(commands[2], /timeline 567 --limit 20/)
    assert.doesNotMatch(commands.join(' '), /echo bad/)
    assert.match(facts, /merged → main/)
    assert.match(facts, /包含该合并提交，部署未核实/)
    assert.match(facts, linked ? /跟进含该 MR 完整链接/ : /需继续翻页/)
    assert.doesNotMatch(facts, /无关跟进内容/)
  }
})

test('离线和非唯一编号只查本地，不把异常 MR 元数据带进命令', async () => {
  const { deliveryProbe, deliveryEvidence } = await import('../src/project/evidence.ts')
  const prompt = '核对 MR !12 是否在 coLoop 有跟进'
  const probe = deliveryProbe(prompt)!
  for (const suffix of ['，离线', ' 和 !13', '，不联网']) {
    await deliveryEvidence(prompt + suffix, probe, async (command) => {
      assert.equal(command, probe)
      return 'local'
    })
  }
  const calls: string[] = []
  const facts = await deliveryEvidence(prompt, probe, async (command) => {
    calls.push(command)
    return command === probe
      ? 'local'
      : '终端 · glab · 退出码 0\n' +
          JSON.stringify({
            iid: 12,
            state: 'merged',
            target_branch: 'main',
            web_url: "https://git.example.org/team/app';echo bad;#/-/merge_requests/12",
            pti: ['- CoLoop PTI: subtask #43 (itemId=567)'],
          })
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[1], probe)
  assert.doesNotMatch(facts, /echo bad/)
  assert.match(facts, /不能推断远端状态/)
})
