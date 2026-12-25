import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { SubmittedTask, TaskResult } from '../core/tasks'
import { LocalStop } from './LocalStop'
import { LocalTaskInput } from './LocalTaskInput'
import { TaskContextSummary } from './TaskContextSummary'
import { taskStateLabel } from './taskPresentation'
import './taskHistory.css'

/** Same task and stop action as history, in a window scoped by the native host. */
export function TaskControlWindow({ productId }: { productId: string }) {
  const [task, setTask] = useState<SubmittedTask>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const generation = useRef(0)
  async function refresh() {
    const request = ++generation.current
    setBusy(true)
    setFailure('')
    try {
      const result = await invoke<TaskResult<SubmittedTask>>('task_control_snapshot')
      if (request !== generation.current) return
      if (result.ok) setTask(result.value)
      else {
        if (result.code === 'denied' || result.code === 'not_found') setTask(undefined)
        setFailure(result.message)
      }
    } catch {
      if (request === generation.current) setFailure('暂时无法读取原任务，没有重新提交。')
    } finally {
      if (request === generation.current) setBusy(false)
    }
  }
  useEffect(() => {
    void refresh()
    return () => { generation.current++ }
  }, [])
  return (
    <main className="task-history" aria-label="独立任务窗口">
      <header>
        <h1>{task?.presentation?.title || '任务详情'}</h1>
        <button type="button" disabled={busy} onClick={() => void refresh()}>
          刷新任务状态
        </button>
      </header>
      {failure && <p role="alert">{failure}</p>}
      {busy && !task && <p role="status">正在读取原任务…</p>}
      {task && (
        <>
          <p role="status">任务状态：{taskStateLabel(task.state)}</p>
          <LocalTaskInput task={task} />
            <TaskContextSummary task={task} />
          <LocalStop
            productId={productId}
            task={task}
            disabled={busy || !!failure}
            onApplied={(stopped) => {
              generation.current++
              setBusy(false)
              setFailure('')
              setTask(stopped)
            }}
          />
        </>
      )}
    </main>
  )
}
