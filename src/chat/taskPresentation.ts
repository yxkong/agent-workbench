import type { TaskState } from '../core/tasks'

const labels: Record<TaskState, string> = {
  completed: '已完成',
  failed: '失败',
  queued: '排队中',
  running: '进行中',
  interrupted: '已中断',
  waiting_tool: '等待工具',
  waiting_input: '等待输入',
  waiting_approval: '等待审批',
  stopping: '停止中',
  stopped: '已停止',
  outcome_unknown: '结果待确认',
}
export function taskStateLabel(state: TaskState) {
  return labels[state]
}
