import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, RefreshCw } from 'lucide-react'
import { isTauri } from '@tauri-apps/api/core'
import { localTaskSource, nativeTask } from '../core/nativeTasks'
import { mergeTaskHistory } from '../core/mergedTaskHistory'
import { taskStateLabel } from './taskPresentation'
import { createTaskHistory, historyKey, type HistorySource } from '../core/taskHistory'
import type { SubmittedTask, TaskRef, TaskSummary } from '../core/tasks'
import { chatTaskSummaries, turnOutcome } from './taskSummary'
import type { Thread } from './state'
import './taskHistory.css'
import { ExcelTasks } from './ExcelTasks'

type ExtraHistory = HistorySource & { label: string; open: (ref: TaskRef) => void }
export const HistoryContext = createContext<ExtraHistory | undefined>(undefined)
type Props = { productId: string; threads: Thread[]; reviewModelRef?: string; onOpen: (ref: TaskRef) => void }
const local = 'legacy:local'
export function TaskHistory(props: Props) {
  const extra = useContext(HistoryContext)
  return <HistoryList key={extra?.id ?? local} {...props} extra={extra} />
}

function HistoryList({ productId, threads, reviewModelRef, onOpen, extra }: Props & { extra?: ExtraHistory }) {
  const desktop = isTauri()
  const [filter, setFilter] = useState('')
  const listHeading = useRef<HTMLHeadingElement>(null)
  const [dialog, setDialog] = useState<{
    mode: 'new' | 'lookup' | 'detail'
    task?: SubmittedTask
    trigger: HTMLElement
    ref?: TaskRef
  }>()
  const [draft, setDraft] = useState({ title: '', text: '' })
  const [dirty, setDirty] = useState(false)
  function close() {
    const opener = dialog
    setDialog(undefined)
    if (!opener?.trigger.isConnected)
      requestAnimationFrame(() => listHeading.current?.focus({ preventScroll: true }))
    if (dirty) {
      setDirty(false)
      void load(undefined, true, opener?.ref && { ref: opener.ref, node: opener.trigger })
    }
  }
  const [items, setItems] = useState<TaskSummary[]>([])
  const [cursor, setCursor] = useState<string>()
  const [failure, fail] = useState<
    { message: string; retry?: { ref: TaskRef; node: HTMLElement } | 'list' } | undefined
  >()
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const latest = useRef(threads)
  latest.current = threads
  const history = useMemo(() => {
    const source = {
      id: local,
      read: async () => latest.current.flatMap((t) => chatTaskSummaries(local, t)),
    }
    const archive = createTaskHistory(extra ? [source, extra] : [source])
    return desktop
      ? mergeTaskHistory(
          archive,
          {
            list: (query) => nativeTask('list', query),
            get: (query) => nativeTask('get', query),
          },
          localTaskSource,
        )
      : archive
  }, [desktop, extra])

  async function load(
    after?: string,
    keepRows = false,
    opener?: { ref: TaskRef; node: HTMLElement },
  ) {
    const request = ++generation.current
    setBusy(true)
    fail(undefined)
    if (!after && !keepRows) {
      setItems([])
      setCursor(undefined)
    }
    const result = await history.list(filter ? { sourceId: filter, cursor: after } : { cursor: after })
    if (request !== generation.current) return
    setBusy(false)
    if (!result.ok) {
      setItems([])
      setCursor(undefined)
      fail({ message: '暂时无法读取任务记录。', retry: 'list' })
      return
    }
    if (opener && document.activeElement === opener.node &&
      !result.value.items.some((item) => historyKey(item) === historyKey(opener.ref)))
      listHeading.current?.focus({ preventScroll: true })
    setItems((previous) => (after ? [...previous, ...result.value.items] : result.value.items))
    setCursor(result.value.nextCursor)
  }
  useLayoutEffect(() => {
    void load()
    return () => {
      generation.current++
    }
  }, [filter, history])

  async function open(ref: TaskRef, trigger: HTMLElement) {
    const { sourceId, threadId, taskId } = ref
    const request = ++generation.current
    setBusy(true)
    const result = await history.get({ sourceId, threadId, taskId })
    if (request !== generation.current) return
    setBusy(false)
    if (!result.ok) {
      if (result.code === 'not_found' || result.code === 'denied') {
        if (document.activeElement === trigger) listHeading.current?.focus({ preventScroll: true })
        setItems((rows) => rows.filter((item) => historyKey(item) !== historyKey(ref)))
        fail({ message: '该任务不存在或已不可见。', retry: 'list' })
      } else {
        fail({ message: '暂时无法读取该任务。没有重新提交。', retry: { ref, node: trigger } })
      }
      return
    }
    if (failure?.retry && failure.retry !== 'list' && document.activeElement !== trigger)
      trigger.focus({ preventScroll: true })
    fail(undefined)
    if (sourceId === localTaskSource && result.value.origin !== 'legacy')
      setDialog({ mode: 'detail', task: result.value, trigger, ref })
    else if (sourceId === local) onOpen(result.value)
    else if (sourceId === extra?.id) extra.open(result.value)
  }
  const visible = new Map(threads.filter((t) => !t.temporary).map((t) => [t.id, t]))
  return (
    <>
      <header className="top">
        <span>任务记录</span>
      </header>
      <section className="task-history" aria-label="任务记录">
        <header className="history-toolbar">
          <h1 ref={listHeading} tabIndex={-1}>最近任务</h1>
          {desktop && (
            <div className="history-actions">
              <button
                disabled={busy}
                onClick={(event) => setDialog({ mode: 'lookup', trigger: event.currentTarget })}
              >
                按编号找回
              </button>
              <button
                className="primary"
                disabled={busy}
                onClick={(event) => setDialog({ mode: 'new', trigger: event.currentTarget })}
              >
                新建工作簿
              </button>
            </div>
          )}
        </header>
        <div className="history-filters">
          {(desktop || extra) && (
            <div role="group" aria-label="任务来源">
              {[
                ['', '全部'],
                [local, desktop ? '本机聊天' : '本机'],
                ...(desktop ? [[localTaskSource, '本机成果']] : []),
                ...(extra ? [[extra.id, extra.label]] : []),
              ].map(([key, title]) => (
                <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
                  {title}
                </button>
              ))}
            </div>
          )}
          <button
            className="mini"
            title="刷新任务记录"
            aria-label="刷新任务记录"
            disabled={busy}
            onClick={() => void load()}
          >
            <RefreshCw />
          </button>
        </div>
        {failure && (
          <div className="history-read-failure">
            <p role="alert" className="error">{failure.message}</p>
            {failure.retry === 'list' ? (
              <button type="button" className="sub" disabled={busy} onClick={() => void load()}>
                重新读取任务记录
              </button>
            ) : failure.retry && (
              <button type="button" className="sub" disabled={busy} onClick={() => {
                if (failure.retry && failure.retry !== 'list')
                  void open(failure.retry.ref, failure.retry.node)
              }}>
                重新查询任务详情
              </button>
            )}
          </div>
        )}
        {!items.length && !failure && <p role="status">{busy ? '正在读取任务…' : '暂无任务记录'}</p>}
        {items.map((item) => {
          const native = item.origin !== 'legacy'
          const own = item.sourceId === local
          const thread = own ? visible.get(item.threadId) : undefined
          const index = thread?.turns.findIndex((r) => r.id === item.taskId) ?? -1
          const turn = thread?.turns[index]
          const outcome = turn && turnOutcome(turn)
          const state = outcome?.state ?? item.state
          const stamp = new Date(item.createdAtMs)
          const edition = turn?.file === 'excel' && turn.fileDigest
            ? ('Excel 工作簿 · ' + (turn.fileRevision ? '追改版' : '原版'))
            : undefined
          return (
            <button
              key={historyKey(item)}
              className="history-entry"
              title={native ? '查看本机成果' : '查看原会话'}
              aria-disabled={busy}
              onClick={(event) => {
                if (!busy) void open(item, event.currentTarget)
              }}
            >
              <span>{native ? '本机成果' : own ? '本机' : extra?.label}</span>
              <span>
                <strong>
                  {native
                    ? (item.presentation?.title ?? 'Excel 工作簿')
                    : edition || thread?.title || (own ? '本机任务' : extra?.label + '任务')}
                </strong>
                <small>
                  {edition && thread?.title && thread.title + ' · '}
                  {native
                    ? item.presentation?.revisionOf
                      ? '追改版 · '
                      : '原版 · '
                    : turn && '第 ' + (index + 1) + ' 轮 · '}
                  <time dateTime={stamp.toISOString()}>
                    {stamp.toLocaleString('zh-CN', { hour12: false })}
                  </time>{' '}
                  {!native && ' · ' + item.taskId}
                </small>
              </span>
              <span data-state={state} className={outcome?.attention ? 'attention' : undefined}>
                {outcome?.label && (state === 'completed' || (state === 'failed' && turn?.fileError) || (state === 'waiting_input' && turn?.fileSaveRequired)) ? outcome.label : taskStateLabel(state)}
                {state !== 'completed' && outcome?.summary && <small>{outcome.summary}</small>}
              </span>
              <ChevronRight />
            </button>
          )
        })}
        {dialog && (
          <ExcelTasks
            productId={productId}
            reviewModelRef={reviewModelRef}
            mode={dialog.mode}
            selected={dialog.task}
            returnFocusTo={dialog.trigger}
            draft={draft}
            onDraft={setDraft}
            close={close}
            onSubmitted={() => setDirty(true)}
          />
        )}
        {cursor && (
          <button className="secondary" disabled={busy} onClick={() => void load(cursor)}>
            加载更多
          </button>
        )}
      </section>
    </>
  )
}
