import { useState } from 'react'
import { nativeTask } from '../core/nativeTasks'
import type { SubmittedTask } from '../core/tasks'

/** Only the negotiated Excel title delta; revisions never grant new actions. */
export function LocalRevision({ task, productId, enabled, onApplied }: {
  task: SubmittedTask
  productId: string
  enabled: boolean
  onApplied: (task: SubmittedTask) => void
}) {
  const reference = { sourceId: task.sourceId, threadId: task.threadId, taskId: task.taskId }
  const storage = JSON.stringify([productId, 'task-title-revision', ...Object.values(reference)])
  const [draft, setDraft] = useState<{ text: string; before: string; revision: number; attempt: string; kind: 'title' | 'rows' | 'resume'; limit?: number }>()
  function saved() {
    const raw = localStorage.getItem(storage)
    if (!raw) return undefined
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && 'key' in parsed && typeof parsed.key === 'string' &&
          'kind' in parsed && (parsed.kind === 'rows' || parsed.kind === 'title' || parsed.kind === 'resume'))
        return { key: parsed.key, kind: parsed.kind }
    } catch { /* A pre-scope build persisted only the original title control key. */ }
    return { key: raw, kind: 'title' as const }
  }
  const [pending, setPending] = useState(() => saved()?.key ?? '')
  const [busy, setBusy] = useState(false)
  const [info, setInfo] = useState('')
  const revision = task.goalRevision
  const title = task.presentation?.title ?? ''
  const maxRows = task.presentation?.maxRows
  const count = Number(draft?.text)
  const canResume = task.actions.includes('resume')
  const actionable = task.actions.includes('steer') || canResume
  const valid = !!draft && (draft.kind === 'resume' ? canResume : draft.kind === 'title'
    ? !!draft.text.trim() && draft.before !== draft.text.trim()
    : /^[1-9]\d*$/.test(draft.text) && count <= 5000 && (draft.limit === undefined || count < draft.limit))
  async function read(key: string) {
    const receipt = await nativeTask('controlStatus', { ...reference, clientRequestId: key })
    if (!receipt.ok || receipt.value.status === 'unknown') {
      setInfo(saved()?.kind === 'resume' ? '继续结果尚未确认。只核对原请求，不要再次提交。' : '本次更正尚未确认。只核对原请求，不要再次提交。')
      return
    }
    if (receipt.value.status === 'rejected') {
      localStorage.removeItem(storage)
      setPending('')
      setInfo('任务目标已变更或已开始处理。本次操作没有生效，请刷新核对。')
      return
    }
    const result = await nativeTask('get', reference)
    if (!result.ok || result.value.origin === 'legacy' ||
        result.value.taskId !== reference.taskId || result.value.threadId !== reference.threadId ||
        result.value.sourceId !== reference.sourceId || result.value.attemptId !== receipt.value.attemptId ||
        result.value.goalRevision !== receipt.value.goalRevision || result.value.lastSeq < receipt.value.lastSeq) {
      setInfo('无法核对这次更正对应的任务版本。未将其他窗口的更新算作本次生效。')
      return
    }
    const kind = saved()?.kind
    localStorage.removeItem(storage)
    setPending('')
    setDraft(undefined)
    setInfo(kind === 'resume' ? '已确认原范围并继续；没有创建新任务。' : kind === 'rows' ? '本次数据行范围已更新，授权不变。' : '任务标题已更正；数据、范围和权限不变。')
    onApplied(result.value)
  }
  async function submit() {
    if (!enabled || busy || revision === undefined || !actionable || pending ||
        !valid || !draft || (draft.kind === 'resume' ? !canResume : !task.actions.includes('steer'))) return
    const existing = saved()
    if (existing) { setPending(existing.key); return }
    const key = crypto.randomUUID()
    try { localStorage.setItem(storage, JSON.stringify({ key, kind: draft.kind })) }
    catch { setInfo('无法保存请求编号，因此未发送更正。'); return }
    setPending(key)
    setBusy(true)
    try {
      try {
        const control={...reference,attemptId:draft.attempt,clientRequestId:key,expectedRevision:draft.revision}
        if (draft.kind === 'resume') await nativeTask('resume',control)
        else await nativeTask('steer', { ...control, delta: draft.kind === 'title' ? { outputTitle: draft.text.trim() } : { maxRows: count } })
      } catch { /* Possible response loss: do not repeat the control. */ }
      await read(key)
    } catch { setInfo('暂时无法核对原操作。') }
    finally { setBusy(false) }
  }
  if (!pending && !info && (!enabled || revision === undefined || !actionable)) return null
  return (
    <div className="excel-actions">
      {info && <span role="status">{info}</span>}
      {maxRows && <span>交付范围：前 {maxRows} 个数据行</span>}
      {pending ? <button disabled={busy} onClick={async () => {
        if (busy) return
        setBusy(true)
        try { await read(pending) }
        catch { setInfo('暂时无法核对原操作。') }
        finally { setBusy(false) }
      }}>{saved()?.kind === 'resume' ? '核对原继续请求' : '核对原更正请求'}</button> : enabled && revision !== undefined && actionable &&
        (draft === undefined ? canResume
          ? <button onClick={() => setDraft({text:'',before:'',revision,attempt:task.attemptId,kind:'resume'})}>核对原范围并继续</button> : <>
          <button onClick={() => setDraft({ text: title, before: title, revision, attempt: task.attemptId, kind:'title' })}>更正任务标题</button>
          {maxRows !== 1 && <button onClick={() => setDraft({text:'',before:'',revision,attempt:task.attemptId,kind:'rows',limit:maxRows})}>收窄数据行范围</button>}
        </> : <>
          {draft.kind !== 'resume' && <label>{draft.kind === 'title' ? '新任务标题' : '最多保留的数据行数（不含表头）'}<input autoFocus
            inputMode={draft.kind === 'rows' ? 'numeric' : undefined}
            maxLength={draft.kind === 'rows' ? 4 : 80} value={draft.text}
            onChange={(event) => setDraft({ ...draft, text: event.target.value })} /></label>}
          {draft.kind === 'resume' ? <span>只继续原任务第 {draft.revision} 版，不改变输入与授权。结果未知的操作不能通过此入口重做。</span>
            : draft.kind === 'title' ? <span>仅更正第 {draft.revision} 版的任务标题，不会改变数据、授权或启动额外任务。</span>
              : <span>第 {draft.revision} 版{draft.limit ? '当前最多 ' + draft.limit + ' 行' : '当前保留所有数据行'}。只保留现有数据的前 N 行和表头，不修改原始输入。</span>}
          <button onClick={() => setDraft(undefined)}>返回</button>
          <button disabled={busy || !valid} onClick={() => void submit()}>{draft.kind==='resume'?'确认继续':'确认更正'}</button>
        </>)}
    </div>
  )
}
