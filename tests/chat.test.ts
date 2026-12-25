import test from 'node:test'
import assert from 'node:assert/strict'
import {
  directory,
  moveThread,
  empty,
  start,
  append,
  begin,
  change,
  serialize,
  restore,
  finish,
  removeProject,
  history,
  projectContinuity,
  draftLimit,
  mergeDraft,
} from '../src/chat/state.ts'
import { deliver } from '../src/chat/execute.ts'
import { newService } from '../src/models/services.ts'

const service = { ...newService(), name: 'Test', model: 'example', baseUrl: 'https://example.org/v1' }
test('恢复原问题、追加证据均保留草稿原文，重复点击不重复插入，超限不截断', () => {
  const draft = '  补充\n  内容  '
  const merged = mergeDraft(draft, '问题', 'before')
  assert.equal(merged, '问题\n\n' + draft)
  assert.equal(mergeDraft(merged, '问题', 'before'), merged)
  const result = mergeDraft(merged, '输出', 'after')
  assert.equal(result, merged + '\n\n输出')
  assert.equal(mergeDraft(result, '输出', 'after'), result)
  assert.equal(mergeDraft('', '问题', 'before'), '问题')
  const full = mergeDraft('x'.repeat(draftLimit - 3), 'a', 'after')
  assert.equal(full.length, draftLimit)
  assert.throws(() => mergeDraft(full, '问题', 'before'), /原草稿已保留/)
})

test('目录内两轮 Pi，携带完整角色对，其他会话隔离', async () => {
  let d = directory(empty(), '/tmp/synthetic')
  const id = d.active,
    project = d.projects[0].id
  assert.equal(directory(d, '/tmp/synthetic').projects.length, 1)
  for (const [i, prompt] of ['hello', 'again'].entries()) {
    const t = { ...d.threads.find((x) => x.id === id)!, draft: prompt }
    const turn = begin(t, service, '')
    d = change(d, id, () => append(t, turn))
    d = start(d, project)
    assert.deepEqual(
      history(
        d.threads.find((x) => x.id === d.active)!,
        service,
      ),
      [],
    )
    const reply = await deliver(
      { service, prompt, engine: 'pi', history: history(t, service), instructions: 'brief' },
      new AbortController().signal,
      async (input) => {
        assert.equal(input.instructions, 'brief')
        assert.equal(input.prompt, prompt)
        assert.deepEqual(
          input.history,
          i
            ? [
                { role: 'user', content: 'hello' },
                { role: 'assistant', content: 'one' },
              ]
            : [],
        )
        return i ? 'two' : 'one'
      },
    )
    d = change(d, id, (x) => finish(x, turn.id, 'done', reply))
  }
  const row = restore(serialize(d)).threads.find((t) => t.id === id)!
  assert.deepEqual(
    row.turns.map((r) => r.reply),
    ['one', 'two'],
  )
  assert.deepEqual(history(row, { ...service, model: 'other' }), [])
  assert.ok(removeProject(d, project).threads.every((t) => !t.project))
})
test('新聊天不继承空会话的执行权限，已固定的空会话不会被回收', () => {
  const desk = directory(empty(), '/tmp/demo')
  const project = desk.projects[0]
  project.preferred = service.id
  const d = change(desk, desk.active, (t) => ({ ...t, mode: 'code' }))
  const fresh = start(d, project.id)
  assert.notEqual(fresh.active, d.active)
  assert.equal(fresh.threads[0].mode, 'code')
  assert.equal(fresh.threads[0].readonlyCode, undefined)
  assert.equal(start(d).threads[0].mode, 'chat')
  assert.equal(fresh.threads[0].model, service.id)
  assert.equal(fresh.threads.length, d.threads.length)
  const pinned = start(
    change(d, d.active, (t) => ({ ...t, pinned: true })),
    project.id,
  )
  assert.ok(pinned.threads.some((t) => t.id === d.active && t.pinned))
})
test('跨项目往返后不带入旧上下文，保留原文与草稿，临时聊天拒绝移动', () => {
  const d = empty()
  const t = { ...d.threads[0], draft: 'answer' }
  const turn = begin(t, service, '')
  const completed = finish(append(t, turn), turn.id, 'done', 'old reply')
  const moved = directory(
    change(d, t.id, () => ({ ...completed, draft: 'draft' })),
    '/tmp/first',
    undefined,
    t.id,
  )
  const returned = moveThread(moved, t.id, null).threads[0]
  assert.equal(returned.draft, 'draft')
  assert.equal(returned.turns.length, 1)
  assert.deepEqual(history(returned, service), [])
  const temp = start(moved, null, true)
  assert.equal(directory(temp, '/tmp/not-allowed', undefined, temp.active), temp)
})
test('当前版本缺少原有文件技能时仍能阅读历史，不执行未知技能', () => {
  const d = empty()
  const t = { ...d.threads[0], draft: '生成文件' }
  const turn = begin(t, service, '')
  const thread = finish(append(t, turn), turn.id, 'done', '原稿内容')
  const data = JSON.parse(serialize(change(d, t.id, () => thread)))
  data.threads[0].turns[0].file = 'retired'
  const row = restore(JSON.stringify(data)).threads[0].turns[0]
  assert.equal(row.reply, '原稿内容')
  assert.equal(row.file, undefined)
  assert.match(row.fileError!, /已保留正文/)
})
test('办公交付恢复只序列化原件摘要，旧格式和临时文件不触发重制', () => {
  const desk = empty()
  const thread = { ...desk.threads[0], draft: '生成办公文件' }
  const turn = begin(thread, service, '')
  const digest = 'a'.repeat(64)
  const completed = finish(append(thread, {
    ...turn, file: 'ppt', fileDigest: digest, transientFile: new Uint8Array([17, 142, 225]),
  }), turn.id, 'done', '原稿内容')
  const value = change(desk, thread.id, () => completed)
  const raw = serialize(value)
  assert.doesNotMatch(raw, /transientFile/)
  assert.equal(restore(raw).threads[0].turns[0].fileDigest, digest)
  const retired = restore(raw.replace('"file":"ppt"', '"file":"retired"'))
  assert.equal(retired.threads[0].turns[0].file, undefined)
  assert.equal(restore(serialize(retired)).threads[0].turns[0].reply, '原稿内容')
  const temporary = change(value, thread.id, (t) => ({ ...t, temporary: true }))
  assert.doesNotMatch(serialize(temporary), /原稿内容|aaaaaaaaaaaa|transientFile/)
})

test('临时聊天不落盘，停止不会回填，重启不重发', () => {
  let d = empty()
  const t = { ...d.threads[0], draft: 'hello' }
  const r = begin(t, service, '')
  d = change(d, t.id, () => append(t, r))
  const halted = finish(d.threads[0], r.id, 'stopped', 'stop')
  assert.equal(finish(halted, r.id, 'done', 'late'), halted)
  assert.equal(restore(serialize(d)).threads[0].turns[0].state, 'interrupted')
  d = start(d, null, true)
  assert.ok(!serialize(change(d, d.active, (t) => ({ ...t, draft: 'private' }))).includes('private'))
  assert.throws(() => restore('{"projects":[],"threads":[{}]}'))
})

test('移动聊天不丢草稿，同一路径不重复创建，不能覆盖另一项目', () => {
  const d = empty(),
    id = d.active
  const moved = directory(
    change(d, id, (t) => ({ ...t, draft: 'keep' })),
    '/tmp/example',
    undefined,
    id,
  )
  assert.equal(moved.active, id)
  assert.equal(moved.threads.length, 1)
  assert.equal(moved.threads[0].draft, 'keep')
  assert.equal(directory(moved, '/tmp/example', undefined, id).projects.length, 1)
  const more = directory(moved, '/tmp/test')
  assert.throws(() => directory(more, '/tmp/test', moved.projects[0].id))
})
test('长历史保留最近 12 轮的完整问答；不跨目标回溯', () => {
  let t = empty().threads[0]
  for (let n = 0; n < 15; n++) {
    t = { ...t, draft: String(n) }
    const r = begin(t, service, '')
    t = finish(append(t, r), r.id, 'done', String(n))
  }
  assert.equal(history(t, service).length, 24)
  assert.equal(history(t, service)[0].content, '3')
  const r = begin({ ...t, draft: 'target' }, { ...service, id: 'other' }, '')
  t = finish(append(t, r), r.id, 'done', 'new')
  assert.deepEqual(history(t, service), [])
})
test('Pi 传输失败不补发，停止后不调用传输', async () => {
  const control = new AbortController()
  let sent = 0
  const run = () =>
    deliver(
      { service, engine: 'pi', prompt: 'one', instructions: 'brief' },
      control.signal,
      async () => {
        sent++
        throw Error('offline')
      },
    )
  await assert.rejects(run(), /offline/)
  control.abort()
  await assert.rejects(run(), { name: 'AbortError' })
  assert.equal(sent, 1)
})


test('项目续接保留被截断的已证失败，未知查原任务，换引擎或项目不注入', () => {
  const d = directory(empty(), '/tmp/synthetic-memory')
  const project = d.projects[0].id
  const t = { ...d.threads.find((row) => row.id === d.active)!,
    mode:'code' as const, project, draft:'只核对验证状态' }
  const first = { ...begin(t,service,''), state:'done' as const,
    reply:'原始输出不应自动注入', receipt:{ edit:'none' as const,count:0,test:'failed' as const } }
  const rows = [first, ...Array.from({length:14}, (_,i)=>({
    ...begin({...t,draft:'后续第'+i+'条'},service,''), state:'done' as const, reply:'后续结果',
  }))]
  const resumed = {...t,turns:rows}
  assert.ok(!history(resumed,service).some((entry)=>entry.content.includes('原始输出')))
  assert.equal(projectContinuity(resumed,service,'继续核对验证'), 'failed')
  assert.equal(projectContinuity(resumed,service,'新的无关问题'), undefined)
  assert.equal(projectContinuity({...resumed,engine:'direct'},service,'继续'), undefined)
  assert.equal(projectContinuity({...resumed,project:'another'},service,'继续'), undefined)
  assert.equal(projectContinuity({...resumed,turns:[{...first,receipt:{...first.receipt,test:'unknown'}},...rows.slice(1)]},service,'继续'), 'unknown')
  const restricted = {...rows.at(-1)!,prompt:'这里只在本机处理',state:'failed' as const}
  assert.deepEqual(history({...resumed,turns:[...rows,restricted]},service),[])
  assert.equal(projectContinuity({...resumed,turns:[...rows,restricted]},service,'继续'),undefined)
})

test('Codex 原生分叉只保存本账号的会话与已确认轮次引用', () => {
  const base = start(empty())
  const d = change(base, base.active, (t) => ({
    ...t,
    engine: 'codex',
    nativeFork: { conversationId: crypto.randomUUID(), turnId: crypto.randomUUID() },
    nativeSeed: {
      target: 'codex-target',
      entries: [
        { role: 'user' as const, content: '已确认问题' },
        { role: 'assistant' as const, content: '已确认回答' },
      ],
    },
  }))
  const stored = serialize(d)
  const restored = restore(stored).threads[0]
  assert.deepEqual(restored.nativeFork, d.threads[0].nativeFork)
  assert.deepEqual(restored.nativeSeed, d.threads[0].nativeSeed)
  const raw = JSON.parse(stored)
  raw.threads[0].engine = 'pi'
  assert.throws(() => restore(JSON.stringify(raw)), /聊天数据异常/)
  raw.threads[0].engine = 'codex'
  raw.threads[0].nativeFork.turnId = '../../next'
  assert.throws(() => restore(JSON.stringify(raw)), /聊天数据异常/)
  raw.threads[0].nativeFork.turnId = crypto.randomUUID()
  raw.threads[0].nativeSeed.entries[0].role = 'assistant'
  assert.throws(() => restore(JSON.stringify(raw)), /聊天数据异常/)
})
