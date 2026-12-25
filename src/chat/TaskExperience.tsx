import { useRef, useState } from 'react'
import { nativeMemory } from '../core/nativeMemory'
import type { SubmittedSummary, TaskRef } from '../core/tasks'
import { taskStateLabel } from './taskPresentation'

export function TaskExperience({ reference, open }: { reference: TaskRef; open: (ref: TaskRef) => void }) {
  const [text, setText] = useState('')
  const [rows, setRows] = useState<SubmittedSummary[]>()
  const [limited, setLimited] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const sequence = useRef(0)
  async function search() {
    const seq = ++sequence.current
    setRows(undefined)
    setPending(true)
    setError('')
    try {
      const result = await nativeMemory('memoryTaskRecall', { ...reference, words: text.trim() })
      if (seq !== sequence.current) return
      if (!result.ok) return setError(result.message)
      setRows(result.value.items)
      setLimited(result.value.limited)
    } catch {
      if (seq === sequence.current) setError('任务经历未能读取；仍可按编号查原任务。')
    } finally {
      if (seq === sequence.current) setPending(false)
    }
  }
  return (
    <details className="task-context">
      <summary>查找同会话的任务经历</summary>
      <p>仅查找同一技能的近期任务名称，打开结果会回读原记录，不运行模型。</p>
      <form onSubmit={(event) => { event.preventDefault(); if (!pending && text.trim()) void search() }}>
        <label>任务名称关键词<input value={text} maxLength={80} onChange={(event) => {
          sequence.current++
          setPending(false)
          setRows(undefined)
          setError('')
          setText(event.currentTarget.value)
        }} /></label>
        <button type="submit" disabled={pending || !text.trim()}>查找经历</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {pending && <p role="status">正在查找同会话记录…</p>}
      {rows && (
        <>
          <p role="status">{rows.length ? '匹配 ' + rows.length + ' 条' : '未找到可见任务'}{limited ? '，仅搜索最近 30 项' : ''}</p>
          {rows.map(({ sourceId, threadId, taskId, state, presentation }) =>
            <button key={taskId} type="button" onClick={() => open({ sourceId, threadId, taskId })}>
              {presentation?.title ?? '任务记录'} · {taskStateLabel(state)}
            </button>
          )}
        </>
      )}
    </details>
  )
}
