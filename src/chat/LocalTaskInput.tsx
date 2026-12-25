import type { SubmittedTask } from '../core/tasks'
import './localTaskInput.css'

/** Show only the task-owned submitted input, never a pending control or editor draft. */
export function LocalTaskInput({ task }: { task: SubmittedTask }) {
  if (!task.input.text.trim()) return null
  return (
    <details className="local-task-input">
      <summary>查看提交时的表格</summary>
      <pre aria-label="提交时的表格">{task.input.text}</pre>
    </details>
  )
}
