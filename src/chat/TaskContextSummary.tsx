import type { SubmittedTask } from '../core/tasks'
import { taskStateLabel } from './taskPresentation'

/** Rebuild from existing authoritative task detail. Never stores chat, grants or copies. */
export function taskContextSummary(task: SubmittedTask) {
  if (!task.goalRevision || task.goalRevision < 1 || task.lastSeq < 1) return
  const hasArtifact = task.artifacts.some((item) => item.checks?.some((check) => check.status === 'passed'))
  const receipt = task.receipts.find((item) => item.attemptId === task.attemptId && item.outcome === 'confirmed')
  const evidence =
    task.state === 'completed' && receipt
      ? hasArtifact ? '已登记可打开的原件和核验回执。' : '本次操作已有确认回执；不据此推断另有成品。'
      : '没有当前尝试的已确认交付证据。'
  const next = task.state === 'outcome_unknown'
    ? '只查原操作，不能重新提交。'
    : task.pendingApproval
      ? '等待本人决定，查看不等于授权。'
      : task.state === 'completed'
        ? '可查询已有证据；查看不执行新任务。'
        : task.state === 'stopped' || task.state === 'failed'
          ? '保留历史；查看不会重做。'
          : '请从此任务核对后续状态。'
  return { revision: task.goalRevision, cursor: task.lastSeq, evidence, next }
}
export function TaskContextSummary({ task }: { task: SubmittedTask }) {
  const context = taskContextSummary(task)
  if (!context) return null
  return (
    <details className="task-context">
      <summary>从原任务恢复的上下文</summary>
      <p>任务状态：{taskStateLabel(task.state)} · 修订 {context.revision} · 记录 {context.cursor}</p>
      <p>{context.evidence} {context.next}</p>
      <small>只读原任务与已确认回执，不读取其他项目，不启动模型或重做。</small>
    </details>
  )
}
