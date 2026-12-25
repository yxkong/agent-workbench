import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeTaskHistory } from '../src/core/mergedTaskHistory.ts'
import { compareHistory, createTaskHistory } from '../src/core/taskHistory.ts'
import {
  legacyTaskSummary,
  type SubmittedTask,
  type TaskServiceV1,
  type TaskSummary,
} from '../src/core/tasks.ts'

const local = 'local:workbench'
const legacy = 'legacy:local'
const log = (taskId: string, createdAtMs: number) =>
  legacyTaskSummary({ sourceId: legacy, threadId: 't', taskId }, 'completed', createdAtMs)
const row = (taskId: string, createdAtMs: number, threadId = 't'): SubmittedTask => ({
  sourceId: local,
  threadId,
  taskId,
  createdAtMs,
  state: 'completed',
  origin: 'cli',
  clientRequestId: taskId,
  presentation: { title: '用户输入的任务名' },
  attemptId: 'try',
  lastSeq: 1,
  selection: { capabilityId: 'test', version: '1' },
  input: { text: '此完整正文不能出现在列表投影' },
  actions: [],
  artifacts: [],
  receipts: [],
  steps: [],
})
function native(items: () => SubmittedTask[]): Pick<TaskServiceV1, 'list' | 'get'> {
  return {
    async list(query) {
      assert.equal(query.sourceId, local)
      const offset = Number(query.cursor ?? 0)
      const entries = items().sort(compareHistory)
      return {
        ok: true,
        value: {
          items: entries
            .slice(offset, offset + 2)
            .map(
              ({
                taskId,
                sourceId,
                threadId,
                origin,
                clientRequestId,
                createdAtMs,
                state,
                presentation,
              }) => ({
                taskId,
                sourceId,
                threadId,
                origin,
                clientRequestId,
                createdAtMs,
                state,
                presentation,
              }),
            ),
          ...(offset + 2 < entries.length ? { nextCursor: String(offset + 2) } : {}),
        },
      }
    },
    async get(ref) {
      const item = items().find(
        (r) =>
          r.sourceId === ref.sourceId &&
          ('clientRequestId' in ref
            ? ref.clientRequestId === r.clientRequestId
            : ref.taskId === r.taskId && ref.threadId === r.threadId),
      )
      return item ? { ok: true, value: item } : { ok: false, code: 'not_found', message: 'not found' }
    },
  }
}

test('合并不同任务来源跨页有序，同刻比较完整引用，详情仍从原所有者读取', async () => {
  const old = [log('base-first', 9), log('base-next', 7), log('baseline', 1)]
  const live = [row('z', 11, 'b'), row('a', 11, 'z'), row('late', 8), row('middle', 7), row('last', 2)]
  const service = mergeTaskHistory(
    createTaskHistory([{ id: legacy, read: async () => old }], 2),
    native(() => [...live]),
    local,
    3,
  )
  let cursor: string | undefined
  const result: TaskSummary[] = []
  do {
    const page = await service.list({ cursor })
    assert.ok(page.ok)
    result.push(...page.value.items)
    cursor = page.value.nextCursor
  } while (cursor)
  assert.deepEqual(
    result.map((item) => item.taskId),
    ['z', 'a', 'base-first', 'late', 'base-next', 'middle', 'last', 'baseline'],
  )
  assert.doesNotMatch(JSON.stringify(result), /完整正文/)
  const item = await service.get({ sourceId: local, clientRequestId: 'a' })
  assert.ok(item.ok && item.value.origin === 'cli' && item.value.input.text.includes('完整正文'))
})
test('未授权缓存行不显示；来源暂不可用不会伪造空记录；单来源仍可查', async () => {
  let records = [row('first', 15), row('buffered', 12)]
  const archive = createTaskHistory([{ id: legacy, read: async () => [log('archive', 1)] }])
  const owner = native(() => [...records])
  let offline = false
  const service = mergeTaskHistory(
    archive,
    {
      ...owner,
      list: (query) => (offline ? Promise.reject(Error('offline')) : owner.list(query)),
    },
    local,
    1,
  )
  const first = await service.list({})
  assert.ok(first.ok && first.value.nextCursor)
  records = records.slice(0, 1)
  for (const query of [{ cursor: first.value.nextCursor }, { cursor: first.value.nextCursor }]) {
    const replay = await service.list(query)
    assert.ok(!replay.ok && replay.code === 'expired')
  }
  offline = true
  const all = await service.list({})
  assert.ok(!all.ok && all.code === 'unavailable')
  const single = await service.list({ sourceId: legacy })
  assert.ok(single.ok && single.value.items[0]?.taskId === 'archive')
})
