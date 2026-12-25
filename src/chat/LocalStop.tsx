import { useLayoutEffect, useRef, useState } from 'react'
import { nativeTask } from '../core/nativeTasks'
import type { SubmittedTask } from '../core/tasks'

/** Local work only. No optimistic stopped status or replacement submission. */
export function LocalStop({
  task,
  productId,
  disabled,
  onApplied,
}: {
  task: SubmittedTask
  productId: string
  disabled: boolean
  onApplied: (task: SubmittedTask) => void
}) {
  const storage = JSON.stringify([productId, 'local-stop', task.sourceId, task.threadId, task.taskId])
  const [pending, setPending] = useState(() => readPending(storage))
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [info, setInfo] = useState('')
  const returnButton = useRef<HTMLButtonElement>(null)
  const stopButton = useRef<HTMLButtonElement>(null)
  const restoreStopFocus = useRef(false)
  useLayoutEffect(() => {
    if (confirm) returnButton.current?.focus({ preventScroll: true })
    else if (restoreStopFocus.current) {
      restoreStopFocus.current = false
      stopButton.current?.focus({ preventScroll: true })
    }
  }, [confirm])
  const ref = { sourceId: task.sourceId, threadId: task.threadId, taskId: task.taskId }

  async function readStop(key: string) {
    const result = await nativeTask('controlStatus', { ...ref, clientRequestId: key })
    if (!result.ok || result.value.status === 'unknown') {
      setInfo('还不能确认是否已停止。请只查询原停止请求，不要重复提交。')
      return
    }
    if (result.value.status === 'rejected') {
      localStorage.removeItem(storage)
      setPending('')
      setInfo(result.value.reason === 'dispatch_claimed'
        ? '任务已开始处理，这次没有停止。可继续查看原任务。'
        : '这次没有停止，请重新读取原任务。')
      return
    }
    const current = await nativeTask('get', ref)
    if (!current.ok || current.value.origin === 'legacy' ||
      current.value.taskId !== task.taskId || current.value.threadId !== task.threadId ||
      current.value.sourceId !== task.sourceId || current.value.state !== 'stopped' ||
      current.value.attemptId !== result.value.attemptId || current.value.lastSeq !== result.value.lastSeq) {
      setInfo('停止凭据与当前任务状态未核对，请只查询原停止请求。')
      return
    }
    localStorage.removeItem(storage)
    setPending('')
    setInfo('已停止，没有重新提交。')
    onApplied(current.value)
  }
  async function checkStop() {
    if (busy || !pending) return
    setBusy(true)
    try {
      await readStop(pending)
    } catch {
      setInfo('暂时无法核对原停止请求。')
    } finally {
      setBusy(false)
    }
  }
  async function stop() {
    if (busy || disabled || !confirm || pending || !task.actions.includes('cancel')) return
    const existing = readPending(storage)
    if (existing) {
      setPending(existing)
      setConfirm(false)
      return
    }
    const key = crypto.randomUUID()
    try {
      localStorage.setItem(storage, key)
    } catch {
      setInfo('无法保存停止请求编号，因此没有发送停止请求。')
      setConfirm(false)
      return
    }
    setPending(key)
    setConfirm(false)
    setBusy(true)
    setInfo('')
    try {
      await nativeTask('cancel', { ...ref, attemptId: task.attemptId, clientRequestId: key })
    } catch {
      // The command may already be durable. Only query the original key below.
    }
    try {
      await readStop(key)
    } catch {
      setInfo('暂时无法核对原停止请求。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {pending ? (
        <div className="excel-actions">
          <span role="status">{info || '停止结果待确认。'}</span>
          <button type="button" disabled={busy || disabled} onClick={() => void checkStop()}>
            核对原停止请求
          </button>
        </div>
      ) : (
        <>
          {info && <p role="status">{info}</p>}
          {task.actions.includes('cancel') && (confirm ? (
            <div className="excel-actions">
              <span>仅在任务还没开始处理时停止，不删除任务记录。</span>
              <button
                ref={returnButton}
                type="button"
                disabled={busy || disabled}
                onClick={() => {
                  restoreStopFocus.current = true
                  setConfirm(false)
                }}
              >
                返回
              </button>
              <button type="button" className="sub danger" disabled={busy || disabled} onClick={() => void stop()}>
                确认停止任务
              </button>
            </div>
          ) : (
            <button ref={stopButton} type="button" disabled={busy || disabled} onClick={() => setConfirm(true)}>
              停止任务
            </button>
          ))}
        </>
      )}
    </>
  )
}
function readPending(storage: string) {
  try {
    const key = localStorage.getItem(storage) ?? ''
    return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key) ? key : ''
  } catch {
    return ''
  }
}
