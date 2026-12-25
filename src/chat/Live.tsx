import { lazy, Suspense, useSyncExternalStore } from 'react'
import { ChevronRight, LoaderCircle, Brain, ListChecks } from 'lucide-react'
import type { Delta } from '../models/transport'
import { scheduleFrame } from '../frame'
import { projectProse } from '../project/tasks'

const Answer = lazy(() => import('./Answer'))
export function Formatted({ text, className = 'answer' }: { text: string; className?: string }) {
  return (
    <div className={'formatted ' + className}>
      <Suspense fallback={<span role="status">正在排版…</span>}>
        <Answer text={text} />
      </Suspense>
    </div>
  )
}

export type Trace = { summary?: string; steps?: string[] }
type Frame = Trace & { text: string; thinking: boolean; pendingObject: boolean }
const empty: Frame = { text: '', thinking: false, pendingObject: false }

// Keep partial messages out of chat persistence and update only the visible response.
export function createFeed(project = false) {
  let frame = empty
  let body = ''
  const listeners = new Set<() => void>()
  let scheduled = false
  let dirty = false
  function publish(patch: Partial<Frame>) {
    frame = { ...frame, ...patch }
    if (scheduled) return
    scheduled = true
    scheduleFrame(() => {
      scheduled = false
      flush()
      listeners.forEach((f) => f())
    })
  }
  function flush() {
    if (!dirty) return
    dirty = false
    const text = project ? projectProse(body) : body
    frame = { ...frame, text, pendingObject: body.length > text.length, thinking: false }
  }
  function step(label: string) {
    if (frame.steps?.at(-1) !== label) publish({ steps: [...(frame.steps ?? []), label] })
  }
  return {
    read: () => {
      flush()
      return frame
    },
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    push(delta: Delta) {
      if (delta.kind === 'thinking') publish({ thinking: true })
      else if (delta.kind === 'summary') publish({ summary: (frame.summary ?? '') + delta.value })
      else {
        body += delta.value
        dirty = true
        publish({})
      }
    },
    step,
    redirect() {
      body = ''
      dirty = false
      publish({ text: '', pendingObject: false, thinking: false, summary: undefined })
      step('已带入本轮补充')
    },
    sources(round: number, n: number) {
      if (round > 1) {
        body = ''
        publish({ text: '', pendingObject: false, thinking: false, summary: undefined })
      }
      step('第 ' + round + ' 轮分析 · 已选 ' + n + ' 份依据')
    },
    trace(): Trace {
      return { summary: frame.summary, steps: frame.steps }
    },
  }
}
export type Feed = ReturnType<typeof createFeed>
export function Reasoning({ trace, expand = false }: { trace: Trace; expand?: boolean }) {
  return (
    <>
      {trace.steps?.length ? (
        <details className="run-trace">
          <summary>
            <ChevronRight />
            <ListChecks />
            执行过程 · {trace.steps.length} 步
          </summary>
          <ol>
            {trace.steps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        </details>
      ) : null}
      {trace.summary && (
        <details className="run-trace" open={expand}>
          <summary>
            <ChevronRight />
            <Brain />
            推理摘要
          </summary>
          <Formatted className="summary-text" text={trace.summary} />
        </details>
      )}
    </>
  )
}
const idle = () => () => {}
export function Live({
  feed,
  step,
  partial = false,
}: {
  feed?: Feed
  step?: string
  partial?: boolean
}) {
  const current = useSyncExternalStore(feed?.subscribe ?? idle, feed?.read ?? (() => empty))
  const { text, thinking, pendingObject, summary } = current
  return (
    <>
      <Reasoning trace={current} expand={!partial && !text} />
      {text && <Formatted className="stream-body" text={text} />}
      {partial ? (
        text && <small>未完成 · 不计入后续对话</small>
      ) : (
        <div className="line stream-status" role="status">
          <LoaderCircle className="spin" />
          {pendingObject
            ? '正在整理项目结果…'
            : text
              ? '正在回复…'
              : thinking || summary
                ? '正在思考…'
                : step
                  ? step + '…'
                  : '正在等待回复…'}
        </div>
      )}
    </>
  )
}
