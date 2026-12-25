import test from 'node:test'
import assert from 'node:assert/strict'
import { deliver } from '../src/chat/execute.ts'
import { newService } from '../src/models/services.ts'
import { append, begin, empty, restore, serialize } from '../src/chat/state.ts'
import { estimate, total, today } from '../src/chat/usage.ts'
const service = {
  ...newService(),
  name: 'fixture',
  model: 'fixture',
  baseUrl: 'https://example.invalid/v1',
}
test('Pi 在工具前收到新的用户范围时跳过旧操作，下一次推理只带入一次补充', async () => {
  let pending = false
  const requests: string[] = []
  let writes = 0
  const answer = await deliver(
    {
      service,
      prompt: '修复问题',
      engine: 'pi',
      instructions: '项目任务',
      onTool: async () => {
        writes++
        return '意外写入'
      },
      steering: {
        pending: () => pending,
        take: () => {
          if (!pending) return
          pending = false
          return '先说明原因，禁止写入'
        },
      },
    },
    new AbortController().signal,
    async ({ prompt, trace }) => {
      requests.push(prompt)
      if (requests.length === 1) {
        pending = true
        return { id: 'old', args: { action: 'edit' } }
      }
      assert.match(trace![0].result, /未执行/)
      return '仅分析'
    },
  )
  assert.equal(writes, 0)
  assert.equal(answer, '仅分析')
  assert.equal(requests.length, 2)
  assert.equal(requests[1].split('先说明原因，禁止写入').length, 2)
})
test('Pi 普通对话能在旧答复返回时采纳补充，不把过时答复带入历史', async () => {
  let pending = false
  const prompts: string[] = []
  const reply = await deliver(
    {
      service,
      prompt: '列出步骤',
      instructions: '说明',
      engine: 'pi',
      steering: {
        pending: () => pending,
        take: () => {
          if (!pending) return
          pending = false
          return '只说第一步'
        },
      },
    },
    new AbortController().signal,
    async ({ prompt, history }) => {
      prompts.push(prompt)
      assert.deepEqual(history, [])
      if (prompts.length === 1) {
        pending = true
        return '三个步骤'
      }
      return '第一步'
    },
  )
  assert.deepEqual(prompts, ['列出步骤', '列出步骤\n\n补充要求\n只说第一步'])
  assert.equal(reply, '第一步')
})
test('Pi 原生循环把工具结果关联到下一次受管调用，历史不混入工具消息', async () => {
  const args = { action: 'lookup', search: 'value' }
  let calls = 0
  const data = await deliver(
    {
      service,
      prompt: 'question',
      instructions: 'read',
      engine: 'pi',
      onTool: async (c) => {
        assert.deepEqual(c.args, args)
        return 'value = 31'
      },
    },
    new AbortController().signal,
    async (input) => {
      if (++calls === 1) return { id: 'test-1', args }
      assert.deepEqual(input.trace, [{ call: { id: 'test-1', args }, result: 'value = 31' }])
      assert.deepEqual(input.history, [])
      return '31'
    },
  )
  assert.equal(calls, 2)
  assert.equal(data, '31')
})
test('Pi 工具回执后取消不发第二次，重复 id 不重复执行', async () => {
  for (const cancel of [true, false]) {
    const ctl = new AbortController()
    let calls = 0,
      tools = 0
    await assert.rejects(
      deliver(
        {
          service,
          prompt: 'question',
          instructions: 'read',
          engine: 'pi',
          onTool: async () => {
            tools++
            if (cancel) ctl.abort()
            return 'done'
          },
        },
        ctl.signal,
        async () => {
          calls++
          return { id: 'again', args: { action: 'lookup' } }
        },
      ),
    )
    assert.equal(calls, cancel ? 1 : 2)
    assert.equal(tools, 1)
  }
})
test('估算只计一次缓存，缺字段不归零，临时会话不落盘', () => {
  const d = empty(),
    t = d.threads[0]
  const r = begin({ ...t, draft: 'sample' }, service, '')
  const value = { input: 100, output: 10, read: 70, write: 10, requestId: 'synth', site: true }
  const rates = { input: 2, output: 4, read: 1, write: 3 }
  const price = estimate(value, rates)
  assert.equal(price, 180 / 1e6)
  assert.equal(estimate({ ...value, read: null }, rates), null)
  assert.equal(estimate(value, {}), null)
  assert.equal(estimate({ ...value, input: 5 }, rates), null)
  const at = new Date(2026, 3, 18, 9).getTime()
  const sample = { ...value, at, estimate: price }
  r.usage = [sample, { ...sample, read: null, estimate: null }]
  assert.equal(total(r.usage, 'read'), null)
  assert.deepEqual(today(r.usage, new Date(at)), { sum: price, missing: 1 })
  assert.equal(today(r.usage, new Date(at + 86400000)).sum, 0)
  d.threads[0] = append(t, r)
  assert.deepEqual(restore(serialize(d)).threads[0].turns[0].usage, r.usage)
  d.threads[0].temporary = true
  assert.ok(!serialize(d).includes('synth'))
})

test('长任务第 64 个回执后汇总，重启仍能读取每次用量', async () => {
  const { maxToolCalls } = await import('../src/project/modes.ts')
  let calls = 0
  const result = await deliver(
    {
      service,
      prompt: '核对记录',
      instructions: '查证',
      engine: 'pi',
      onTool: async ({ id }) => '结果 ' + id,
    },
    new AbortController().signal,
    async ({ trace }) => {
      const n = trace!.length
      assert.equal(n, calls++)
      if (n) assert.equal(trace!.at(-1)!.result, '结果 step-' + (n - 1))
      if (n === maxToolCalls) return '已核对'
      return { id: 'step-' + n, args: { action: 'lookup', search: 'item' + n } }
    },
  )
  assert.equal(result, '已核对')
  assert.equal(calls, maxToolCalls + 1)
  const d = empty(),
    t = d.threads[0]
  const r = begin({ ...t, draft: '核对记录' }, service, '')
  r.usage = Array.from({ length: calls }, () => ({
    input: 1,
    output: 2,
    read: 0,
    write: 0,
    requestId: null,
    at: Date.now(),
    estimate: null,
  }))
  d.threads[0] = append(t, r)
  assert.equal(restore(serialize(d)).threads[0].turns[0].usage?.length, calls)
})

test('Pi executes one response with multiple evidence reads sequentially and replays each receipt once', async () => {
  const calls = [
    { id: 'a', args: { action: 'inspect', index: 1 } },
    { id: 'b', args: { action: 'code', index: 1 } },
  ]
  const events: string[] = []
  const input = {
    service,
    engine: 'pi' as const,
    evidence: true as const,
    instructions: '只读查证',
    prompt: '排查合成告警',
    onTool: async ({ id }: { id: string }) => {
      events.push('start ' + id)
      await Promise.resolve()
      events.push('end ' + id)
      return 'receipt ' + id
    },
  }
  const reply = await deliver(input, new AbortController().signal, async ({ trace }) => {
    if (!trace?.length) return { calls }
    assert.deepEqual(
      trace,
      calls.map((call) => ({ call, result: 'receipt ' + call.id })),
    )
    return 'ok'
  })
  assert.equal(reply, 'ok')
  assert.deepEqual(events, ['start a', 'end a', 'start b', 'end b'])
  for (const invalid of [
    [],
    [...calls, calls[0]],
    Array.from({ length: 9 }, (_, i) => ({ ...calls[0], id: String(i) })),
  ]) {
    await assert.rejects(deliver(input, new AbortController().signal, async () => ({ calls: invalid })))
  }
  await assert.rejects(
    deliver({ ...input, evidence: undefined }, new AbortController().signal, async () => ({ calls })),
  )
  assert.equal(events.length, 4)
})
