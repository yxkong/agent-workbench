import {
  legacyTaskSummary,
  type LegacyTaskSummary,
  type TaskServiceV1,
  type TaskRef,
  type TaskSummary,
} from './tasks.ts'

export type HistorySource = {
  id: string
  read: () => Promise<TaskSummary[]>
}
export function historyKey(ref: TaskRef) {
  return JSON.stringify([ref.sourceId, ref.threadId, ref.taskId])
}
export function compareHistory(a: TaskSummary, b: TaskSummary) {
  if (a.createdAtMs !== b.createdAtMs) return b.createdAtMs - a.createdAtMs
  for (const field of ['sourceId', 'threadId', 'taskId'] as const) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1
  }
  return 0
}

const missing = { ok: false, code: 'not_found', message: '任务不存在或已不可见' } as const
const invalid = { ok: false, code: 'invalid', message: '任务查询条件无效' } as const
const offline = {
  ok: false,
  code: 'unavailable',
  message: '任务记录暂时无法读取，请刷新或切换来源',
} as const
const expired = { ok: false, code: 'expired', message: '记录已变化，请刷新' } as const

// One history view per authorization generation. Only the active pagination snapshot is retained.
export function createTaskHistory(
  sources: HistorySource[],
  pageSize = 30,
): Pick<TaskServiceV1, 'version' | 'list' | 'get'> {
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    new Set(sources.map((s) => s.id)).size !== sources.length
  )
    throw Error('任务来源或分页无效')
  let snapshot: { filter: string; items: LegacyTaskSummary[]; token: string; offset: number } | undefined
  async function read(source: HistorySource) {
    const seen = new Set<string>()
    return (await source.read()).map((row) => {
      const key = historyKey(row)
      if (row.sourceId !== source.id || row.origin !== 'legacy' || seen.has(key))
        throw Error('任务来源异常')
      seen.add(key)
      return legacyTaskSummary(row, row.state, row.createdAtMs)
    })
  }
  return {
    version: 1,
    async list({ sourceId, threadId, cursor }) {
      if (threadId !== undefined && (!sourceId || !threadId)) return invalid
      const selected = sources.filter((s) => sourceId === undefined || s.id === sourceId)
      if (!selected.length) return missing
      const filter = JSON.stringify([sourceId, threadId])
      const previous = snapshot
      if (cursor !== undefined && (!previous || previous.token !== cursor || previous.filter !== filter))
        return expired
      try {
        const rows = (await Promise.all(selected.map(read)))
          .flat()
          .filter((t) => threadId === undefined || t.threadId === threadId)
        const page = cursor !== undefined ? previous : undefined
        if (page) {
          const visible = new Set(rows.map(historyKey))
          if (page !== snapshot || !page.items.every((t) => visible.has(historyKey(t)))) return expired
        }
        const records = page?.items ?? rows.sort(compareHistory)
        const offset = page?.offset ?? 0
        const items = records.slice(offset, offset + pageSize).map((row) => ({ ...row }))
        snapshot =
          offset + pageSize < records.length
            ? { filter, items: records, token: crypto.randomUUID(), offset: offset + pageSize }
            : undefined
        return { ok: true, value: { items, ...(snapshot ? { nextCursor: snapshot.token } : {}) } }
      } catch {
        return offline
      }
    },
    async get(ref) {
      if ('clientRequestId' in ref) return 'taskId' in ref || 'threadId' in ref ? invalid : missing
      const source = sources.find((s) => s.id === ref.sourceId)
      if (!source) return missing
      try {
        const row = (await read(source)).find(
          (t) => t.threadId === ref.threadId && t.taskId === ref.taskId,
        )
        return row ? { ok: true, value: { ...row, actions: [] } } : missing
      } catch {
        return offline
      }
    },
  }
}
