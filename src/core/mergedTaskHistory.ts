import { compareHistory, historyKey } from './taskHistory.ts'
import type { TaskOperations, TaskResult, TaskServiceV1, TaskSummary } from './tasks.ts'

type Reader = Pick<TaskServiceV1, 'list' | 'get'>
type Page = TaskOperations['list'][1]
const expired = { ok: false, code: 'expired', message: '任务记录已变化，请刷新。' } as const
const missing = { ok: false, code: 'not_found', message: '任务不存在或已不可见。' } as const
const unavailable = {
  ok: false,
  code: 'unavailable',
  message: '部分任务记录暂时无法读取。可刷新，或只查看可用来源。',
} as const

// Compose read-only projections; never persist another copy of tasks or accept writes.
export function mergeTaskHistory(
  archive: Reader,
  live: Reader,
  liveSource: string,
  pageSize = 30,
): Reader {
  type Stream = { reader: Reader; items: TaskSummary[]; cursor?: string }
  let active: { token: string; streams: Stream[]; filter: string } | undefined
  let generation = 0
  const refReader = (source: string) => (source === liveSource ? live : archive)
  return {
    async list(input) {
      const current = ++generation
      const { cursor, ...query } = input
      if (query.sourceId) {
        active = undefined
        try {
          return await refReader(query.sourceId).list(input)
        } catch {
          return unavailable
        }
      }
      if (query.threadId !== undefined) return missing
      const filter = JSON.stringify(query)
      const previous = active
      active = undefined
      if (cursor && (!previous || previous.token !== cursor || previous.filter !== filter))
        return expired
      try {
        async function fetchPage(reader: Reader, after?: string): Promise<Stream> {
          const result = await reader.list({
            ...(reader === live ? { sourceId: liveSource } : {}),
            ...(after ? { cursor: after } : {}),
          })
          if (!result.ok) throw result
          return { reader, items: [...result.value.items], cursor: result.value.nextCursor }
        }
        const streams =
          cursor && previous
            ? previous.streams.map((s) => ({ ...s, items: [...s.items] }))
            : await Promise.all([fetchPage(archive), fetchPage(live)])
        const buffered = new Set(streams.flatMap((s) => (cursor ? s.items.map(historyKey) : [])))
        const rows: TaskSummary[] = []
        while (rows.length < pageSize) {
          for (const [i, stream] of streams.entries()) {
            if (!stream.items.length && stream.cursor)
              streams[i] = await fetchPage(stream.reader, stream.cursor)
          }
          const head = streams
            .filter((s) => s.items.length)
            .sort((a, b) => compareHistory(a.items[0], b.items[0]))[0]
          if (!head) break
          rows.push(head.items.shift()!)
        }
        // Any row carried across the user-visible cursor must still belong to the current scope.
        const page = await Promise.all(
          rows.map(async (row) => {
            if (!buffered.has(historyKey(row))) return row
            const { sourceId, threadId, taskId } = row
            const result = await refReader(sourceId).get({ sourceId, threadId, taskId })
            if (!result.ok || historyKey(result.value) !== historyKey(row)) throw expired
            return result.value.origin === 'legacy'
              ? row
              : {
                  ...row,
                  state: result.value.state,
                }
          }),
        )
        if (current !== generation) return expired
        const value: Page = { items: page }
        if (streams.some((s) => s.items.length || s.cursor)) {
          value.nextCursor = crypto.randomUUID()
          active = { token: value.nextCursor, streams, filter }
        }
        return { ok: true, value }
      } catch (e) {
        const result = e as Partial<Extract<TaskResult<never>, { ok: false }>> | undefined
        return result?.code === 'expired' || result?.code === 'not_found' ? expired : unavailable
      }
    },
    get(input) {
      return refReader(input.sourceId)
        .get(input)
        .catch(() => unavailable)
    },
  }
}
