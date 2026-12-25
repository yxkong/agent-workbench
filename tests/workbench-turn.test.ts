import test from 'node:test'
import assert from 'node:assert/strict'
import { boundedOperation, runWorkbenchTurn, type WorkbenchTurn, type Step } from '../src/core/workbenchTurn.ts'

const frame = (id: string, index: number | string = 0): Step => ({ kind: 'call', call: { id, name: 'review', args: { index } } })
function fixture(frames: Step[]) {
  let active = true
  let selected = 0
  let actions = 0
  const operations = new Map<string, { id: string; text: string }>()
  const controller = new AbortController()
  const turn: WorkbenchTurn = {
    current: () => active,
    signal: controller.signal,
    async select() { return frames[selected++] },
    async admit() {
      return {
        validate: args => Number.isInteger(args.index) && Object.keys(args).length === 1,
        definition: {
          name: 'review', label: '复核', description: '读取已绑定原件的核验信息',
          parameters: { type: 'object', required: ['index'], properties: { index: { type: 'integer' } }, additionalProperties: false },
          async execute(id) {
            actions++
            operations.set(id, { id, text: '存在可定位的近静音尾段，报告已完成，作品未通过。' })
            return { content: [{ type: 'text', text: '已核验' }], details: {} }
          },
        },
      }
    },
    async operation(id) { return operations.get(id) },
    async decide({ operation }) {
      return operation ? { kind: 'done', text: operation.text } : { kind: 'blocked', reason: '缺少原件回执' }
    },
  }
  return { turn, counts: () => [selected, actions], revoke: () => { active = false }, controller }
}
test('one admitted operation can finish without a second model request; report is not artifact approval', async () => {
  const q = fixture([frame('first')])
  assert.deepEqual(await runWorkbenchTurn(q.turn), { kind: 'done', text: '存在可定位的近静音尾段，报告已完成，作品未通过。' })
  assert.deepEqual(q.counts(), [1, 1])
})
test('raw string coercion, explicit denial and revocation cannot reach execute', async () => {
  const bad = fixture([frame('bad', '0')])
  assert.equal((await runWorkbenchTurn(bad.turn)).kind, 'blocked')
  assert.deepEqual(bad.counts(), [1, 0])
  const deny = fixture([frame('deny')])
  deny.turn.admit = async () => undefined
  assert.equal((await runWorkbenchTurn(deny.turn)).kind, 'blocked')
  assert.deepEqual(deny.counts(), [1, 0])
  const revoked = fixture([frame('revoked')])
  const authorize = revoked.turn.admit
  revoked.turn.admit = async call => { revoked.revoke(); return authorize(call) }
  await assert.rejects(runWorkbenchTurn(revoked.turn), /权限/)
  assert.deepEqual(revoked.counts(), [1, 0])
})
test('unknown execution and semantic no-progress do not replay', async () => {
  const unknown = fixture([frame('lost')])
  unknown.turn.operation = async () => undefined
  assert.match(JSON.stringify(await runWorkbenchTurn(unknown.turn)), /核对原操作/)
  assert.deepEqual(unknown.counts(), [1, 1])
  const loop = fixture([frame('first'), frame('second')])
  loop.turn.decide = async () => ({ kind: 'continue', evidence: '同一份结果' })
  assert.match(JSON.stringify(await runWorkbenchTurn(loop.turn)), /重复/)
  assert.deepEqual(loop.counts(), [2, 1])
  const stopped = fixture([frame('stop')])
  stopped.controller.abort()
  await assert.rejects(runWorkbenchTurn(stopped.turn), { name: 'AbortError' })
  assert.deepEqual(stopped.counts(), [0, 0])
})

import { isolateEngineHistory } from '../src/chat/storageMigration.ts'
test('legacy chat archive is isolated, copied only after validation and retained intact for rollback', () => {
  const raw = '{"threads":[]}'
  const items = new Map([['base.chats.v2', raw], ['pulse.chats.v2', 'other-product']])
  const store = {
    getItem(key: string) { return items.get(key) ?? null },
    setItem(key: string, value: string) { items.set(key, value) },
    removeItem(key: string) { items.delete(key) },
  }
  const verify = (value: string) => assert.ok(Array.isArray(JSON.parse(value).threads))
  assert.deepEqual(isolateEngineHistory(store, 'base', verify), { key: 'base.chats.v3', raw })
  store.setItem('base.chats.v2', '{"threads":[{"older":"changed independently"}]}')
  assert.deepEqual(isolateEngineHistory(store, 'base', verify), { key: 'base.chats.v3', raw })
  assert.throws(() => isolateEngineHistory(store, 'pulse', verify))
  assert.equal(store.getItem('pulse.chats.v3'), null)
  assert.equal(store.getItem('pulse.chats.v2'), 'other-product')
})

test('long evidence retains independently attested middle failure and refuses oversized untrusted results', async () => {
  const text='前'.repeat(19000)+'只有中间失败'+ '尾'.repeat(19000)
  const raw={id:'middle',text,facts:[{code:'audio.tail-near-silence',status:'failed' as const,sourceRef:'original-a',position:8}]}
  const bounded=boundedOperation(raw)!
  assert.ok(new TextEncoder().encode(JSON.stringify(bounded)).length <= 32768)
  assert.ok(bounded.text.includes('中段省略'))
  assert.doesNotMatch(bounded.text,/只有中间失败/)
  assert.deepEqual(bounded.facts,raw.facts)
  assert.equal(boundedOperation({id:'middle',text}),undefined)
  const q=fixture([frame('middle'),{kind:'text',text:'有证据的报告'}])
  q.turn.operation=async()=>raw
  let calls=0
  q.turn.select=async (history)=>{
    if (calls++===0) return frame('middle')
    assert.deepEqual(history[0].operation.facts,raw.facts)
    return {kind:'text',text:'有证据的报告'}
  }
  q.turn.decide=async ({operation,text})=>operation ? {kind:'continue',evidence:'只查原件'} : {kind:'done',text:text!}
  assert.deepEqual(await runWorkbenchTurn(q.turn),{kind:'done',text:'有证据的报告'})
  assert.deepEqual(q.counts(),[0,1])
})

test('A25 unsupported recursive or non-JSON parameters stop before host admission', async () => {
  let nesting: unknown = 0
  for (let i = 0; i < 40; i++) nesting = { key: nesting }
  for (const args of [{ nesting }, { index: NaN }, { index: undefined }, { list: Array(4096).fill(1) }]) {
    const incoming = { kind:'call', call:{ id:'scope', name:'review', args } } as unknown as Step
    const run = fixture([incoming])
    let admissions = 0
    const admit = run.turn.admit
    run.turn.admit = async (call) => { admissions++; return admit(call) }
    assert.equal((await runWorkbenchTurn(run.turn)).kind,'blocked')
    assert.equal(admissions,0)
    assert.deepEqual(run.counts(),[1,0])
  }
})

test('A20 expired selection releases a hung independent turn and cannot dispatch a late result', async () => {
  const pending=fixture([])
  let fulfill:(step:Step)=>void=()=>{}
  pending.turn.select=async()=>new Promise(resolve=>{fulfill=resolve})
  let authorized=0
  const admit=pending.turn.admit
  pending.turn.admit=async(call)=>{authorized++;return admit(call)}
  pending.turn.timeLimitMs=20
  const watchdog=setTimeout(()=>fulfill(frame('never-after-expiry')),80)
  try {
    await assert.rejects(runWorkbenchTurn(pending.turn), /主动运行时限/)
  } finally {
    clearTimeout(watchdog)
    fulfill(frame('never-after-expiry'))
  }
  assert.equal(authorized,0)
})

test('A20 expiry after a side effect cannot pretend a late receipt is delivery or start it again', async () => {
  const run=fixture([frame('already-dispatched')])
  run.turn.timeLimitMs=25
  const existing=run.turn.admit
  let done:()=>void=()=>{}
  let receivedSignal:AbortSignal|undefined
  run.turn.admit=async call=>{
    const chosen=await existing(call)
    if (!chosen) return
    const execute=chosen.definition.execute
    return {...chosen,definition:{...chosen.definition,async execute(...args) {
      const result=await execute(...args)
      receivedSignal=args[2]
      await new Promise<void>(resolve=>{done=resolve})
      return result
    }}}
  }
  const timer=setTimeout(()=>done(),100)
  try {
    await assert.rejects(runWorkbenchTurn(run.turn), /如已派发，仅可核对原操作/)
  } finally {
    clearTimeout(timer)
    done()
  }
  assert.deepEqual(run.counts(),[1,1])
  assert.equal(receivedSignal?.aborted,true)
})
