import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCatalog } from '../src/core/runtime.ts'
import { standard, requestRegistry, type Format, type Query } from '../src/requests/records.ts'
import agent from '../src/requests/agent.json' with { type: 'json' }
import skill from '../src/requests/workflow.json' with { type: 'json' }
const sample: Format = {
  id: 'fixture',
  name: '示例',
  example: [{ trace: '0012', ms: 10, status: 0 }],
  rows: (x) => x,
  project: (r) => ({
    requestId: r.trace,
    occurredAtMs: r.ms,
    typeCode: r.status,
    secret: 'never-return',
  }),
}
const job = createCatalog([skill], requestRegistry([standard, sample])).resolve(agent)
function lookup(rows: unknown, overrides: Partial<Query> = {}) {
  return job.run(
    { format: standard.id, field: 'requestId', id: '0012', text: JSON.stringify(rows), ...overrides },
    new AbortController().signal,
    () => {},
  )
}
test('第三种格式只提供字段映射，静态角色与流程不变，报告丢弃额外字段', async () => {
  const expected = { total: 1, missing: 0, rows: [{ occurredAtMs: 10, typeCode: 0 }] }
  assert.deepEqual(
    await lookup([{ requestId: '0012', occurredAtMs: 10, typeCode: 0, token: 'private' }]),
    expected,
  )
  assert.deepEqual(await lookup(sample.example, { format: 'fixture' }), expected)
})
test('精确匹配保留前导零，分别处理缺少字段、空页和未命中', async () => {
  const rows = [
    { requestId: '12', occurredAtMs: 1, sessionId: '0012' },
    { requestId: '0012', occurredAtMs: 2 },
  ]
  assert.deepEqual(await lookup(rows), {
    total: 2,
    missing: 0,
    rows: [{ occurredAtMs: 2, typeCode: null }],
  })
  assert.deepEqual(await lookup(rows, { field: 'sessionId' }), {
    total: 2,
    missing: 1,
    rows: [{ occurredAtMs: 1, typeCode: null }],
  })
  assert.deepEqual(await lookup(rows, { field: 'upstreamRequestId' }), {
    total: 2,
    missing: 2,
    rows: [],
  })
  assert.deepEqual(await lookup(rows, { id: 'unused' }), { total: 2, missing: 0, rows: [] })
  assert.deepEqual(await lookup([]), { total: 0, missing: 0, rows: [] })
})
test('拒绝错误来源、重复注册、数字 ID、无效时间、超行及 UTF-8 超限', async () => {
  assert.throws(() => requestRegistry([standard, standard]), /重复/)
  await assert.rejects(lookup([], { format: 'unknown' }), /来源/)
  await assert.rejects(lookup([{ requestId: 12, occurredAtMs: 0 }]), /字符串/)
  await assert.rejects(lookup([{ occurredAtMs: -1 }]), /时间/)
  await assert.rejects(lookup(Array(21).fill({})), /20/)
  await assert.rejects(lookup(['文'.repeat(45000)]), /128/)
  await assert.rejects(lookup([], { text: 'secret' }), { message: 'JSON 格式不正确，请检查输入' })
})
