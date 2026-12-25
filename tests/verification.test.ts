import test from 'node:test'
import assert from 'node:assert/strict'
import { createCatalog } from '../src/core/runtime.ts'
import {
  projectRegistry,
  projectSkill,
  scenario,
  sections,
  testFeedback,
  testOutputTail,
  type Action,
  type ActionResult,
} from '../src/project/tasks.ts'
import { testCommandLabel, verificationPoint } from '../src/project/verification.ts'
import {
  append,
  begin,
  canResumeVerification,
  createThread,
  restore,
  serialize,
} from '../src/chat/state.ts'
import { newService } from '../src/models/services.ts'
import type { TextTask, ToolCall } from '../src/models/transport.ts'

const file = 'src/example.ts'
const files = { [file]: '/* 示例 */ const count = 1\n' }
const index = { token: 'session', paths: [file], tests: ['node --test'], partial: false }
const selection = { index, files, sections: sections(files, 'count') }
const job = createCatalog([projectSkill], projectRegistry).resolve(scenario('code')!)

async function exercise(
  options: {
    verify?: boolean
    policy?: string
    failure?: ActionResult
    extra?: boolean
    multiple?: boolean
    inspect?: boolean
  } = {},
) {
  const calls: Action[] = []
  const results: string[] = []
  const inspections: boolean[] = []
  const edit = (find: string, replace: string) => ({
    action: 'edit',
    changes: [{ path: file, find, replace }],
  })
  await job.run(
    {
      prompt: '修复 count 并运行测试',
      instructions: '验证',
      mode: 'code',
      engine: 'pi',
      policy: options.policy ?? 'batch',
      verify: options.verify ?? true,
      selection: options.multiple
        ? { ...selection, index: { ...index, tests: ['npm test', 'node --test'] } }
        : selection,
      explore: async (_request: unknown, preserve: boolean) => {
        inspections.push(preserve)
        // Evidence may refer to a separate test. It must not replace the editable snapshot.
        const tests = { 'test.ts': 'assert.equal(count, 3)' }
        return { ...selection, files: tests, sections: sections(tests, 'count') }
      },
      operate: async (action: Action) => {
        calls.push(action)
        if ('changes' in action) return { status: 'completed', text: '写入完成' }
        if (options.failure) return options.failure
        return testFeedback(
          calls.length === 2
            ? { ok: false, exit: 1, output: 'expected 3' }
            : { ok: true, exit: 0, output: '' },
          true,
        )
      },
      manager: {
        run: async (_: string, t: TextTask) => {
          const steps: ToolCall['args'][] = [
            edit('count = 1', 'count = 2'),
            ...(options.inspect ? [{ action: 'lookup', search: 'assert.equal' }] : []),
            ...(options.multiple
              ? [
                  { action: 'test', test: 1 },
                  { action: 'test', test: 0 },
                ]
              : []),
            edit(options.extra ? 'count = 1' : 'const count = 2', 'const count = 3'),
            ...(options.multiple ? [{ action: 'test', test: 0 }] : []),
            edit('count = 3', 'count = 4'),
          ]
          for (const [n, args] of steps.entries()) results.push(await t.onTool!({ id: String(n), args }))
          return '处理完毕。'
        },
      },
    },
    new AbortController().signal,
    () => {},
  )
  return { calls, results, inspections }
}

test('写入后测试失败，允许只读补查断言，随后仍按已写入选段修正和复测', async () => {
  const { calls, results, inspections } = await exercise({ inspect: true })
  assert.deepEqual(inspections, [true])
  assert.match(results[1], /assert.equal/)
  assert.equal(calls.length, 4)
  assert.match(results[2], /测试命令成功退出/)
  assert.match(results[2], /未提供用例或断言数量/)
})

test('选定改后验证后，写入、失败、修正和复测共用一次工具循环，合并撤销保留原始字节位置', async () => {
  const { calls, results } = await exercise()
  assert.deepEqual(
    calls.map((op) => ('test' in op ? op.test : 'edit')),
    ['edit', 0, 'edit', 0],
  )
  assert.match(results[0], /expected 3/)
  assert.match(results[0], /const count = 2/)
  assert.doesNotMatch(results[0], /const count = 1/)
  assert.match(results[1], /测试命令成功退出/)
  const repair = calls[2]
  assert.ok('changes' in repair)
  assert.equal(repair.changes[0].find, 'const count = 2')
  assert.deepEqual(repair.combined, [
    {
      path: file,
      find: 'const count = 1',
      replace: 'const count = 3',
      offset: Buffer.byteLength('/* 示例 */ '),
      line: 1,
    },
  ])
})

test('多条命令时等待选择，复测沿用原编号，重复请求不会覆盖回执', async () => {
  const { calls, results } = await exercise({ multiple: true })
  assert.match(results[0], /选择/)
  assert.deepEqual(
    calls.map((op) => ('test' in op ? op.test : 'edit')),
    ['edit', 1, 'edit', 1],
  )
  assert.match(results[2], /未重复执行/)
  assert.match(results[4], /未重复执行/)
})

test('停在首次修复，拒绝、过期内容、未启用和禁测策略不会触发额外操作', async () => {
  assert.equal((await exercise({ failure: { status: 'repairable', text: '断言失败' } })).calls.length, 4)
  assert.equal(
    (await exercise({ failure: { status: 'blocked', text: '操作未批准或未完成' } })).calls.length,
    2,
  )
  assert.equal((await exercise({ extra: true })).calls.length, 2)
  assert.equal((await exercise({ verify: false })).calls.length, 1)
  assert.equal((await exercise({ policy: 'patch' })).calls.length, 1)
  assert.equal((await exercise({ policy: 'read' })).calls.length, 0)
})

test('批准前能看清测试命令与项目范围，隐藏运行时所在目录', () => {
  const command = 'node --experimental-strip-types --test tests/*.test.ts products/*/*/*.test.ts'
  assert.equal(testCommandLabel('/tools/node 22/bin/' + command), command)
  assert.equal(
    testCommandLabel('C:\\Program Files\\node.exe --test tests/*.test.ts'),
    'node.exe --test tests/*.test.ts',
  )
  assert.equal(testCommandLabel('/tools/go test ./...'), 'go test ./...')
})

test('Node 找不到用例也可能以 0 退出，不能报验证成功或触发改写', async () => {
  for (const output of [
    'TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0',
    'ℹ tests 0\nℹ suites 0\nℹ pass 0',
  ]) {
    const feedback = testFeedback({ ok: true, exit: 0, output }, true)
    assert.equal(feedback.status, 'blocked')
    assert.match(feedback.text, /未发现测试用例/)
    assert.equal((await exercise({ failure: feedback })).calls.length, 2)
  }
})

test('真实 Node 断言输出转成项目相对路径，仍能定位失败行，原始输出留在本机', () => {
  const root = '/fixture/check out'
  const failure = {
    ok: false,
    exit: 1,
    output:
      "location: '/fixture/check out/app.test.js:1:21'\n at file:///fixture/check%20out/app.js:2:3",
  }
  const feedback = testFeedback(failure, true, root)
  assert.match(feedback.text, /app\.test\.js:1:21/)
  assert.match(feedback.text, /app\.js:2:3/)
  assert.doesNotMatch(feedback.text, /fixture|file:\/\//)
  assert.match(failure.output, /fixture/)
})

test('长 TAP 日志保留失败名前的模块加载错误、名称后的断言及末尾计数', () => {
  const output = [
    'TAP version 13',
    "# Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/project/scripts/parity.mjs'",
    '#     at finalizeResolution (node:internal/modules/esm/resolve:274:11)',
    "#   code: 'ERR_MODULE_NOT_FOUND',",
    '# Node.js v22.21.0',
    '# Subtest: tests/parity.test.mjs',
    'not ok 10 - tests/parity.test.mjs',
    "  error: 'test failed'",
    '  ...',
    'not ok 11 - real workbench TAP receipts',
    '  ---',
    "  error: 'lost ERR_MODULE_NOT_FOUND before the not ok line'",
    '  ...',
    'ok 12 - ' + 'x'.repeat(2500),
    '1..98',
    '# tests 98',
    '# fail 2',
  ].join('\n')
  const summary = testOutputTail(output, '/project')
  assert.ok(summary.length <= 1800)
  assert.match(summary, /not ok 10 - tests\/parity\.test\.mjs/)
  assert.match(summary, /ERR_MODULE_NOT_FOUND.*scripts\/parity\.mjs/)
  assert.match(summary, /not ok 11 - real workbench TAP receipts/)
  assert.match(summary, /lost ERR_MODULE_NOT_FOUND/)
  assert.match(summary, /# fail 2$/)
  assert.doesNotMatch(summary, /x{100}/)
  assert.doesNotMatch(summary, /\/project\//)
  assert.equal(testOutputTail(output.slice(-700), ''), output.slice(-700))
})

test('仅明确选择时回传失败片段，先检查完整输出，中断或敏感内容不能触发修改', async () => {
  const failed = { ok: false, exit: 1, output: 'prefix' + 'x'.repeat(1796) + 'tail' }
  assert.deepEqual(testFeedback(failed, false), { status: 'failed', text: '测试命令失败' })
  assert.match(testFeedback(failed, true).text, /指令。\nx{1796}tail$/)
  for (const result of [
    { ...failed, exit: null },
    { ...failed, output: 'API_KEY=fixture-value\n' + failed.output },
    { ...failed, output: 'Bearer synthetic-test-token\n' + failed.output },
  ]) {
    const feedback = testFeedback(result, true)
    assert.doesNotMatch(feedback.text, /fixture|synthetic|tail/)
    assert.equal((await exercise({ failure: feedback })).calls.length, 2)
  }
})

test('续验只保存摘要，文件、项目和命令变更会失配，无法跨身份、执行器或范围恢复', async () => {
  const project = { id: 'fixture', name: '示例', path: '/fixture', collapsed: false }
  const thread = { ...createThread(project.id), draft: '改计数' }
  const service = { ...newService(), owner: 'fixture-a' }
  const point = await verificationPoint(project.path, files, index.paths, index.tests)
  assert.ok(point)
  for (const changed of [
    await verificationPoint('/other', files, index.paths, index.tests),
    await verificationPoint(project.path, { [file]: 'changed' }, index.paths, index.tests),
    await verificationPoint(project.path, files, index.paths, ['npm test']),
  ])
    assert.notEqual(changed?.digest, point.digest)
  const turn = begin(thread, service, '')
  turn.profile = 'batch'
  turn.receipt = { edit: 'applied', test: 'idle', count: 1, point }
  const raw = serialize({ active: thread.id, threads: [append(thread, turn)], projects: [project] })
  assert.doesNotMatch(raw, /const count|node --test|session/)
  const saved = restore(raw).threads[0]
  const r = saved.turns[0]
  assert.equal(r.state, 'interrupted')
  assert.ok(canResumeVerification(saved, r, service))
  assert.ok(!canResumeVerification(saved, r, { ...service, owner: 'fixture-b' }))
  for (const other of [
    { ...saved, temporary: true },
    { ...saved, engine: 'direct' as const },
    { ...saved, project: 'other' },
    { ...saved, generation: 'changed' },
    { ...saved, readonlyCode: true },
    { ...saved, archived: true },
  ])
    assert.ok(!canResumeVerification(other, r, service))
  assert.ok(
    !canResumeVerification(saved, { ...r, receipt: { ...turn.receipt, test: 'unknown' } }, service),
  )
  assert.throws(() => restore(raw.replace(point.digest, 'invalid')))
})
