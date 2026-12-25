import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createCatalog,
  type Agent,
  type Registry,
  type Skill,
  type Workflow,
} from '../src/core/runtime.ts'
import { parseCustom, isAgent } from '../src/core/custom.ts'
import { compose, type Module } from '../src/compose.ts'
import { validateProfile } from '../src/core/profile.ts'
import roles from '../src/imaging/agents.json' with { type: 'json' }
import layout from '../src/imaging/image-layout/workflow.json' with { type: 'json' }
import encode from '../src/imaging/png-export/workflow.json' with { type: 'json' }
import { registry as images } from '../src/imaging/engine.ts'

const [frame, convert] = roles
const act = { action: 'x', label: 'a' }
function flow(steps: Workflow['steps'], entry = true) {
  return { title: '示例', entry, steps }
}
const demo: Skill = {
  id: 'demo',
  title: '演示',
  version: '1.0.0',
  workflows: { start: flow([act, { call: 'other/follow' }]) },
}
const other: Skill = {
  id: 'other',
  version: '1.0.0',
  title: '子流程',
  workflows: { follow: flow([{ action: 'y', label: 'finish' }], false) },
}
const agent: Agent = { ...frame, skills: ['other', 'demo'], workflow: 'demo/start' }
const registry: Registry = {
  x: { input: 'num', output: 'num', execute: async (n) => Number(n) + 3 },
  y: { input: 'num', output: 'product', execute: async (n) => Number(n) * 5 },
}
const catalog = createCatalog([demo, other], registry)
const signal = () => new AbortController().signal

test('本机子流程只能从已装配依赖执行，不能运行主入口或调用模型', async () => {
  const local = catalog.subflow('other/follow', ['other'])
  assert.equal(await local.run(2, signal(), () => {}), 10)
  assert.throws(() => catalog.subflow('other/follow', []), /本地子流程/)
  assert.throws(() => catalog.subflow('demo/start', agent.skills), /本地子流程/)
  const remote = createCatalog([other], { y: { ...registry.y, usesModel: true } })
  assert.throws(() => remote.subflow('other/follow', ['other']), /本地子流程/)
})

test('主流程依序调用，依赖顺序不影响执行，编辑与运行共用计划', async () => {
  const run = catalog.resolve(agent)
  assert.deepEqual(run.required, ['demo', 'other'])
  assert.equal(run.input, 'num')
  assert.equal(run.output, 'product')
  assert.equal(catalog.resolve({ ...agent, skills: [...agent.skills].reverse() }), run)
  const events: string[] = []
  assert.equal(await run.run(1, signal(), (e) => events.push(e.index + e.state)), 20)
  assert.deepEqual(events, ['0running', '0done', '1running', '1done'])
})
test('未选中的入口也要校验。拒绝循环、空流程、越界、模糊指令和原型字段', () => {
  const invalid = (steps: Workflow['steps']) => () =>
    createCatalog(
      [{ ...demo, workflows: { ...demo.workflows, unselected: flow(steps) } }, other],
      registry,
    )
  assert.throws(invalid([{ call: 'demo/unselected' }]), /循环/)
  assert.throws(invalid([]), /缺少步骤/)
  assert.throws(invalid(Array(33).fill(act)), /步骤过多/)
  assert.throws(invalid([{ call: 'demo/constructor' }]), /缺少依赖/)
  assert.throws(invalid([{ call: 'demo/start/x' }]), /无效/)
  assert.throws(invalid([{ ...act, call: 'other/follow' }]), /无效/)
  assert.throws(() => createCatalog([demo, other, demo], registry), /冲突/)
  assert.throws(() => createCatalog([demo, other], { x: registry.x }), /缺少依赖/)
  assert.throws(
    () => createCatalog([demo, other], { ...registry, y: { ...registry.y, input: 'text' } }),
    /类型不匹配/,
  )
})
test('技能缺失、重复、子流程直调和未配置模型不能执行', () => {
  const jobs = createCatalog([layout, encode], images)
  assert.deepEqual(jobs.choices(['image-layout'])[0].missing, ['PNG 编码'])
  assert.equal(jobs.choices(convert.skills).length, 1)
  assert.throws(() => jobs.resolve({ ...convert, workflow: 'png-export/encode' }), /仅供流程/)
  assert.throws(() => jobs.resolve({ ...frame, skills: ['image-layout'] }), /PNG 编码/)
  assert.throws(() => jobs.resolve({ ...frame, skills: ['bad'] }), /缺少技能/)
  assert.throws(() => jobs.resolve({ ...frame, skills: ['png-export', 'png-export'] }), /重复/)
  assert.throws(() => jobs.resolve({ ...frame, model: 'remote' }), /模型/)
})
test('失败或取消时不启动后续步骤', async () => {
  for (const abort of [true, false]) {
    const ctrl = new AbortController()
    let called = false
    const run = createCatalog([demo, other], {
      x: {
        ...registry.x,
        execute: async () => {
          if (!abort) throw Error('bad input')
          ctrl.abort()
          return 1
        },
      },
      y: {
        ...registry.y,
        execute: async () => {
          called = true
        },
      },
    }).resolve(agent)
    const events: string[] = []
    await assert.rejects(run.run(0, ctrl.signal, (e) => events.push(e.state)))
    assert.equal(called, false)
    assert.deepEqual(events, ['running', abort ? 'cancelled' : 'failed'])
  }
})
test('兼容旧存储引用，拒绝冒充内置、格式越界和重复项', () => {
  const local = { ...frame, id: 'local-' + crypto.randomUUID() }
  const rows = parseCustom(JSON.stringify([local]))
  assert.deepEqual(rows, [local])
  assert.equal(createCatalog([layout, encode], images).resolve(rows[0]).id, 'image-layout/resize')
  for (const row of [
    [agent],
    [local, local],
    [{ ...local, skills: 1 }],
    [{ ...local, model: 'remote' }],
    [{ ...local, workflow: 'x/x/x' }],
  ])
    assert.throws(() => parseCustom(JSON.stringify(row)))
  assert.equal(isAgent({ ...frame, name: ' ' }), false)
})
test('产品装配拒绝非法主题、保留身份、能力冲突和缺少界面', () => {
  const profile = { identifier: 'dev.workbench.demo', name: 'Demo', theme: {} }
  const mod: Module = { agents: [agent], skills: [demo, other], registry, workspaces: {} }
  assert.throws(() => validateProfile({ ...profile, theme: { font: 'bad' } }), /主题/)
  assert.throws(() => validateProfile({ ...profile, name: '../X' }), /名称/)
  assert.doesNotThrow(() => validateProfile({ ...profile, mediaAdapters: { mode: 'builtin', ids: ['custom'] } }))
  assert.doesNotThrow(() => validateProfile({ ...profile, mediaAdapters: { mode: 'builtin', ids: ['other.media'] } }))
  assert.throws(() => validateProfile({ ...profile, mediaAdapters: { mode: 'builtin', ids: ['Bad ID'] } }))
  assert.throws(() => compose(profile, '', [mod, mod]), /能力重复/)
  assert.throws(() => compose(profile, '', [mod]), /缺少界面/)
  const thief: Module = { ...mod, agents: [], registry: {}, skills: [{ ...demo, id: 'another' }] }
  assert.throws(() => compose(profile, '', [mod, thief]), /模块未注册动作/)
  const ready = {
    ...mod,
    workspaces: {
      'num→product': {
        panel: () => null,
        icon: (() => null) as unknown as Module['workspaces'][string]['icon'],
      },
    },
  }
  assert.throws(
    () => compose(profile, '', [{ ...ready, agents: [{ ...agent, id: 'local-reserved' }] }]),
    /内置/,
  )
  assert.equal(compose(profile, '', [ready]).prepare(agent).job.id, 'demo/start')
})

test('A09 必检缺失、未核验或失败时不得放行下游，建议检查不阻断', async () => {
  for (const [status, expected] of [['missing', false], ['unverified', false], ['failed', false], ['passed', true]] as const) {
    let downstream = 0
    const events: import('../src/core/runtime.ts').Event[] = []
    const run = createCatalog([demo, other], {
      x: {
        ...registry.x,
        requiredChecks: ['artifact.readback'],
        verify: async () => [
          ...(status === 'missing' ? [] : [{ id: 'artifact.readback', name: '原件回读（显示名可改）', status, evidence: '原件读取依据' }]),
          { name: '建议试听', status: 'unverified', evidence: '还没请人试听' },
        ],
      },
      y: { ...registry.y, execute: async () => ++downstream },
    }).resolve(agent)
    const result = await run.run(1, signal(), e => events.push(e)).then(() => true, () => false)
    assert.equal(result, expected, status)
    assert.equal(downstream, Number(expected), status)
    assert.equal(events[1].assessment?.outcome, status === 'failed' ? 'failed' : 'review', status)
  }
})

test('A09 核验器异常保留原始错误，合同未装配时拒绝启动', async () => {
  assert.throws(() => createCatalog([demo, other], {
    ...registry, x: { ...registry.x, requiredChecks: ['artifact.readback'] },
  }), /必检合同无效/)
  let later = 0
  const job = createCatalog([demo, other], {
    x: { ...registry.x, requiredChecks: ['artifact.readback'], verify: async () => { throw Error('原始容器解码异常') } },
    y: { ...registry.y, execute: async () => ++later },
  }).resolve(agent)
  await assert.rejects(job.run(0, signal(), () => {}), /原始容器解码异常/)
  assert.equal(later, 0)
})
