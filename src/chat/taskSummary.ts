import { legacyTaskSummary, type TaskState, type TaskSummary } from '../core/tasks.ts'
import { projectReceipt, type Thread, type Turn } from './state.ts'

const states = {
  running: 'running',
  done: 'completed',
  stopped: 'stopped',
  failed: 'failed',
  interrupted: 'interrupted',
} satisfies Record<Turn['state'], TaskState>
export const missingOfficeFile = '未生成文件。已保留原始请求和未验证的回复，可编辑后重试。'

// The legacy turn may finish rendering before the selected original is inspected.
export function localReviewOutcome(turn: Turn) {
  if (!turn.mediaId || !turn.mediaDigest || !turn.mediaReview)
    return { state: 'waiting_input' as const, label: '等待选择并检查原件，尚未出具报告。' }
  // Keep the stored receipt intact. The card already identifies the skill.
  const parts = turn.mediaReview.split(' · ')
  const summary = parts.length >= 3 ? parts.slice(2).join('。') : turn.mediaReview
  return { state: 'completed' as const, label: '复核报告已完成，作品结论见下方。', summary }
}
// Presentation only. A finished reply and the outcome of its operations are distinct.
export function turnOutcome(turn: Turn) {
  const state = states[turn.state]
  if (turn.privateTask || turn.state === 'running') return { state }
  if (turn.localVisual && !turn.mediaDigest) return {
    state:'waiting_input' as const,label:'待开始本机制作',summary:'仅准备了本机制作草稿，没有生成文件。',attention:false,commandIssue:false,
  }
  if (turn.localMediaReview) return { ...localReviewOutcome(turn), attention: false, commandIssue: false }
  if (turn.state === 'done' && turn.file && !turn.fileError && turn.fileSaveRequired && !turn.fileSavedAs)
    return { state: 'waiting_input' as const, label: '待另存', summary: '文件已生成，尚未保存到您选择的位置。', attention: false, commandIssue: false }
  const { receipt } = turn
  const commandIssue = turn.actions?.some(
    (x) => x.startsWith('终端未完成') || (x.startsWith('终端 · ') && !x.endsWith(' · 退出码 0')),
  )
  const limited = turn.notice?.includes('仅保留已有分析')
  let issue = ''
  if (turn.fileError) issue = turn.fileError === missingOfficeFile ? '未生成文件' : '文件制作失败'
  else if (receipt?.test === 'unknown') issue = '测试结果待核对'
  else if (receipt?.test === 'failed') issue = '测试失败'
  else if (commandIssue) issue = '有命令未完成'
  else if (limited) issue = '补查未完成'
  else if (turn.verify && (!receipt || (receipt.test === 'idle' && receipt.edit === 'none')))
    issue = '尚未验证'

  let label = issue
  if (!label && receipt) {
    if (receipt.edit === 'proposed') label = '提案未写入'
    else if (receipt.edit === 'undone') label = '已撤销'
    else if (receipt.test === 'passed') label = '测试命令成功'
    else if (receipt.edit === 'applied') label = '已写入 · 待验证'
  }
  if (!label && turn.file && turn.fileSavedAs) label = '已保存'
  const summary = [
    receipt && projectReceipt(receipt),
    turn.verify && !receipt?.test && '没有收到测试回执',
    turn.verify && receipt?.test === 'idle' && receipt.edit === 'none' && '没有收到写入和测试回执',
    commandIssue && '有命令未完成，请查看执行记录',
    limited && '补查未完成，结论仅基于已获取的内容',
  ]
    .filter(Boolean)
    .join(' · ')
  return { state: turn.state === 'done' && turn.fileError ? 'failed' as const : state, label, summary, commandIssue, attention: !!issue }
}

// The caller selects a visible thread in the current workspace. Project only durable metadata.
export function chatTaskSummaries(sourceId: string, thread: Thread): TaskSummary[] {
  if (thread.temporary) return []
  return thread.turns.map((turn) =>
    legacyTaskSummary({ sourceId, threadId: thread.id, taskId: turn.id }, turnOutcome(turn).state, turn.at),
  )
}
