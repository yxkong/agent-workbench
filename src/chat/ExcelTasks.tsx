import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import './excelTasks.css'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { excelTask, localTaskSource, nativeTask } from '../core/nativeTasks'
import { previewExcel } from '../creation/skills/excel/scripts/desktopReader'
import type { SubmittedTask, TaskRef, TaskResult, TaskSubmission } from '../core/tasks'
import { Dialog } from '../Dialog'
import { taskStateLabel } from './taskPresentation'
import { LocalStop } from './LocalStop'
import { LocalRevision } from './LocalRevision'
import { LocalTaskInput } from './LocalTaskInput'
import { TaskContextSummary } from './TaskContextSummary'
import { TaskExperience } from './TaskExperience'
import { useModels } from '../models/context'
import { sameTarget, type Service } from '../models/services'

const unreadable = '本机任务暂不可用，请保留当前请求编号，稍后查询。'
type Original = NonNullable<TaskSubmission['artifactRefs']>[number]

export function ExcelTasks({
  productId,
  mode,
  selected,
  returnFocusTo,
  draft,
  onDraft,
  close,
  onSubmitted,
  reviewModelRef,
}: {
  productId: string
  mode: 'new' | 'lookup' | 'detail'
  selected?: SubmittedTask
  returnFocusTo: HTMLElement
  draft: { title: string; text: string }
  onDraft: (draft: { title: string; text: string }) => void
  close: () => void
  onSubmitted: () => void
  reviewModelRef?: string
}) {
  const { manager } = useModels()
  const [reviewOffer, setReviewOffer] = useState<Service>()
  const keyName = productId + '.wb66-excel-pending-key'
  const enabled = isTauri()
  const [key, setKey] = useState(() => (isTauri() ? (localStorage.getItem(keyName) ?? '') : ''))
  const [lookupKey, setLookupKey] = useState('')
  const [available, setAvailable] = useState(false)
  const [revisionControl, setRevisionControl] = useState(false)
  const [detail, setDetail] = useState(selected)
  const [base, setBase] = useState<Original>()
  const [revision, setRevision] = useState('')
  const editor = useRef<HTMLTextAreaElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const restoreEditFocus = useRef(false)
  const body = base ? revision : draft.text
  const [message, setMessage] = useState('')
  const [verifiedOperation, setVerifiedOperation] = useState('')
  const [preview, setPreview] = useState<string[][]>()
  const [data, setData] = useState<Uint8Array>()
  const [busy, setBusy] = useState(false)
  const [linked, setLinked] = useState('')
  const selectedReviewModel = manager.resolve(reviewModelRef ?? null)
  async function confirmModelReview() {
    const artifact = detail?.artifacts[0]
    if (busy || !reviewOffer || !selectedReviewModel || selectedReviewModel.managed || !detail ||
      !artifact || artifact.format !== 'xlsx') return
    if (!sameTarget(reviewOffer, selectedReviewModel)) {
      setReviewOffer(undefined)
      setMessage('模型配置已变化，请重新核对后确认；未发送。')
      return
    }
    const pendingName = productId + '.workbench-excel-review.pending.' + artifact.artifactId
    let requestKey: string
    try {
      const existing = localStorage.getItem(pendingName)
      if (existing) {
        setReviewOffer(undefined)
        setMessage('上次核验尚待确认。请按编号 ' + existing + ' 查原任务；未重复请求。')
        return
      }
      requestKey = crypto.randomUUID()
      localStorage.setItem(pendingName, requestKey)
    } catch {
      setMessage('不能保留本轮核验编号；未发送模型请求。')
      return
    }
    setBusy(true)
    setReviewOffer(undefined)
    setMessage('')
    try {
      const response = await manager.verifyExcelOriginal(selectedReviewModel.id, {
        sourceId: detail.sourceId, threadId: detail.threadId, taskId: detail.taskId,
        artifactId: artifact.artifactId, sha256: artifact.sha256,
      }, true, requestKey, new AbortController().signal)
      try { localStorage.removeItem(pendingName) } catch { /* preserve the lookup key on write failure */ }
      setMessage(response)
      onSubmitted()
    } catch (error) {
      setMessage((error instanceof Error ? error.message : '未能确认原件核验。') +
        ' 请按编号 ' + requestKey + ' 核对原任务，不要重复提交。')
    } finally { setBusy(false) }
  }
  const openingWindow = useRef(false)
  async function openTaskWindow(task: TaskRef) {
    if (openingWindow.current) return
    openingWindow.current = true
    setMessage('')
    try {
      const { sourceId, threadId, taskId } = task
      const result = await invoke<TaskResult<null>>('task_control_open', { task: { sourceId, threadId, taskId } })
      if (!result.ok) setMessage(result.message)
    } catch {
      setMessage('暂时无法打开任务窗口，原任务未变。')
    } finally {
      openingWindow.current = false
    }
  }

  useEffect(() => {
    if (!enabled) return
    let active = true
    async function read() {
      try {
        const caps = await nativeTask('capabilities', {})
        if (active) {
          const capability = caps.ok ? caps.value.items.find((item) => item.capabilityId === excelTask.capabilityId) : undefined
          setAvailable(!!capability)
          setRevisionControl(capability?.revisionControl === 1)
        }
      } catch {
        if (active) { setAvailable(false); setRevisionControl(false) }
      }
    }
    void read()
    const timer = window.setInterval(() => void read(), 1300)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [enabled])

  useLayoutEffect(() => {
    if (base) editor.current?.focus()
    else if (restoreEditFocus.current) {
      restoreEditFocus.current = false
      editButton.current?.focus()
    }
  }, [base])

  function keep(value: string) {
    // Save the id before the host receives the request, even if the response is lost.
    if (value) localStorage.setItem(keyName, value)
    else localStorage.removeItem(keyName)
    setKey(value)
  }
  async function get(ref: TaskRef | { sourceId: string; clientRequestId: string }) {
    setBusy(true)
    setMessage('')
    try {
      const result = await nativeTask(
        'get',
        'clientRequestId' in ref
          ? { sourceId: ref.sourceId, clientRequestId: ref.clientRequestId }
          : { sourceId: ref.sourceId, threadId: ref.threadId, taskId: ref.taskId },
      )
      if (!result.ok) {
        setMessage(result.message)
        return
      }
      if (result.value.origin === 'legacy') return
      if (
        result.value.taskId !== detail?.taskId ||
        result.value.artifacts[0]?.sha256 !== detail.artifacts[0]?.sha256
      ) {
        setPreview(undefined)
        setData(undefined)
      }
      setDetail(result.value)
      if (result.value.clientRequestId === key) {
        keep('')
        if (base) {
          setBase(undefined)
          setRevision('')
        }
      }
    } catch {
      setMessage(unreadable)
    } finally {
      setBusy(false)
    }
  }
  async function submit() {
    if (!available || busy || !body.trim() || key) return
    if (new TextEncoder().encode(body).length > 24 * 1024) {
      setMessage('表格内容超过 24 KiB，请拆分后提交。')
      return
    }
    const title = (base ? detail?.presentation?.title : draft.title)?.trim()
    const clientRequestId = crypto.randomUUID()
    setBusy(true)
    setMessage('')
    setPreview(undefined)
    setData(undefined)
    try {
      keep(clientRequestId)
      const result = await nativeTask('submit', {
        sourceId: localTaskSource,
        clientRequestId,
        ...excelTask,
        text: body,
        ...(title ? { parameters: { title } } : {}),
        target: base
          ? { thread: { sourceId: base.sourceId, threadId: base.threadId }, afterTaskId: base.taskId }
          : { newThread: true },
        ...(base ? { artifactRefs: [base] } : {}),
      })
      if (!result.ok) {
        if (['invalid', 'unsupported', 'conflict', 'denied', 'not_found'].includes(result.code)) keep('')
        setMessage(result.message)
        return
      }
      setDetail(result.value)
      onSubmitted()
      keep('')
      if (base) {
        setBase(undefined)
        setRevision('')
      } else onDraft({ title: '', text: '' })
    } catch {
      setMessage(unreadable)
    } finally {
      setBusy(false)
    }
  }
  async function open() {
    const artifact = detail?.artifacts[0]
    if (!detail || !artifact) return
    setBusy(true)
    setMessage('')
    setData(undefined)
    setPreview(undefined)
    try {
      const result = await invoke<TaskResult<string>>('task_preview', {
        artifact: {
          sourceId: detail.sourceId,
          threadId: detail.threadId,
          taskId: detail.taskId,
          artifactId: artifact.artifactId,
          sha256: artifact.sha256,
        },
      })
      if (!result.ok) {
        setMessage(result.message)
        return
      }
      const bytes = Uint8Array.from(atob(result.value), (char) => char.charCodeAt(0))
      setPreview(await previewExcel(bytes))
      setData(bytes)
      setLinked(artifact.sha256)
    } catch {
      setMessage('原件无法复核，未打开。')
    } finally {
      setBusy(false)
    }
  }
  async function reconcile() {
    const receipt = detail?.receipts?.find((item) => item.outcome === 'confirmed' || item.outcome === 'unknown')
    if (!detail?.actions?.includes('reconcile') || !receipt || busy) return
    const { sourceId, threadId, taskId } = detail
    setBusy(true)
    setMessage('')
    setVerifiedOperation('')
    try {
      const result = await nativeTask('reconcile', {
        sourceId,
        threadId,
        taskId,
        operationId: receipt.operationId,
      })
      if (!result.ok) {
        setMessage(result.message)
        return
      }
      const returned = result.value
      if (
        returned.taskId !== taskId ||
        returned.threadId !== threadId ||
        returned.sourceId !== sourceId ||
        !returned.receipts.some(
          (item) => item.operationId === receipt.operationId && item.outcome === receipt.outcome,
        ) ||
        returned.artifacts[0]?.sha256 !== detail.artifacts[0]?.sha256
      ) {
        setMessage('未能核对原交付；没有重新生成。')
        return
      }
      if (receipt.outcome === 'unknown') {
        setMessage('原操作仍缺少可确认的交付凭据。状态保持未知，没有再次派发。')
        return
      }
      setVerifiedOperation(receipt.operationId)
    } catch {
      setMessage('暂时无法核对原交付；没有重新生成。')
    } finally {
      setBusy(false)
    }
  }
  async function download() {
    if (!data) return
    try {
      await invoke('export_office', data)
    } catch {
      setMessage('未能另存工作簿；已交付原件未改变。')
    }
  }
  function cancelRevision() {
    restoreEditFocus.current = true
    setBase(undefined)
    setRevision('')
  }
  if (!enabled) return null
  const creating = mode === 'new' && !detail
  return (
    <Dialog
      returnFocusTo={returnFocusTo}
      title={
        detail?.presentation?.title ??
        (detail ? 'Excel 工作簿' : mode === 'lookup' ? '找回任务' : '新建工作簿')
      }
      close={() => {
        if (busy) return
        if (base && !key) cancelRevision()
        else close()
      }}
    >
      <section className="excel-tasks modal-body" aria-label="本机 Excel 任务">
        {key && (
          <div role="status" className="excel-actions">
            <span>上一次提交结果待确认，先查原任务，避免重复生成。</span>
            <button
              disabled={busy}
              onClick={() => void get({ sourceId: localTaskSource, clientRequestId: key })}
            >
              查上一次提交
            </button>
          </div>
        )}
        {mode === 'lookup' && !detail && (
          <form
            className="excel-actions"
            onSubmit={(event) => {
              event.preventDefault()
              if (!busy && lookupKey.trim())
                void get({ sourceId: localTaskSource, clientRequestId: lookupKey.trim() })
            }}
          >
            <label>
              请求编号
              <input
                type="search"
                value={lookupKey}
                onChange={(event) => setLookupKey(event.target.value)}
                maxLength={256}
              />
            </label>
            <button disabled={busy || !lookupKey.trim()}>按编号查找</button>
          </form>
        )}
        {(creating || base) && (
          <div className="excel-editor">
            {creating && (
              <label>
                工作簿名称（选填）
                <input
                  value={draft.title}
                  maxLength={80}
                  onChange={(event) => onDraft({ ...draft, title: event.target.value })}
                  disabled={busy || !!key}
                />
              </label>
            )}
            <label>
              {base ? '修改后的完整表格' : '表格内容'}
              <textarea
                ref={editor}
                value={body}
                onChange={(event) =>
                  base
                    ? setRevision(event.target.value)
                    : onDraft({ ...draft, text: event.target.value })
                }
                placeholder={'商品编码 | 数量\n0052 | 4'}
                disabled={busy || !!key}
              />
            </label>
            <div className="excel-actions">
              <button
                className="primary"
                disabled={!available || busy || !body.trim() || !!key}
                onClick={() => void submit()}
              >
                {base ? '制作新版本' : '提交 Excel 任务'}
              </button>
              {base && (
                <button disabled={busy || !!key} onClick={cancelRevision}>
                  取消追改
                </button>
              )}
              <span>
                {available ? (base ? '保留原版，另建新版本' : '仅在本机处理') : '本机暂不可制作'}
              </span>
            </div>
          </div>
        )}
        {message && <p role="alert">{message}</p>}
        {detail && (
          <div aria-label="Excel 任务详情" data-task-id={detail.taskId}>
            {verifiedOperation &&
              detail.receipts?.some((item) => item.operationId === verifiedOperation) && (
                <p role="status">已重新核对原件，未重新生成。</p>
              )}
            <p role="status">
              {detail.presentation?.revisionOf ? '追改版' : '原版'} · {taskStateLabel(detail.state)}
            </p>
            <LocalTaskInput task={detail} />
            <TaskContextSummary task={detail} />
            {!!detail.goalRevision && !base && <TaskExperience key={detail.taskId}
              reference={{ sourceId: detail.sourceId, threadId: detail.threadId, taskId: detail.taskId }}
              open={(ref) => { void get(ref) }} />}
            {detail.error && <p>{detail.error.message}</p>}
            <div className="excel-actions excel-detail-actions">
              <button type="button" disabled={busy || !!base} onClick={() => void openTaskWindow(detail)}>
                在新窗口查看
              </button>
              {!['completed', 'stopped', 'failed'].includes(detail.state) && (
                <button
                  disabled={busy || !!base}
                  onClick={() =>
                    void get({
                      sourceId: detail.sourceId,
                      threadId: detail.threadId,
                      taskId: detail.taskId,
                    })
                  }
                >
                  核对状态
                </button>
              )}
              {!!detail.artifacts.length && (
                <>
                  <button disabled={busy} onClick={() => void open()}>
                    打开原件
                  </button>
                  <button
                    ref={editButton}
                    disabled={busy || !!base || !!key}
                    onClick={() => {
                      const item = detail.artifacts[0]
                      setBase({
                        sourceId: detail.sourceId,
                        threadId: detail.threadId,
                        taskId: detail.taskId,
                        artifactId: item.artifactId,
                        sha256: item.sha256,
                      })
                      setRevision(detail.input.text)
                    }}
                  >
                    基于此版追改
                  </button>
                  {detail.state === 'completed' && detail.artifacts[0].format === 'xlsx' &&
                    selectedReviewModel && !selectedReviewModel.managed && (
                      <button disabled={busy || !!base || !!reviewOffer} onClick={() => setReviewOffer(selectedReviewModel)}>
                        用 Workbench 核验原件
                      </button>
                    )}
                </>
              )}
              {detail.actions?.includes('reconcile') &&
                detail.receipts?.some((item) => item.outcome === 'confirmed' || item.outcome === 'unknown') && (
                  <button disabled={busy || !!base} onClick={() => void reconcile()}>
                    {detail.state === 'outcome_unknown' ? '核对原操作（不重做）' : '核对交付凭据'}
                  </button>
                )}
            </div>
            {reviewOffer && (
              <div role="group" aria-label="确认用模型选择核验" className="excel-actions">
                <p>Workbench 引擎使用 {reviewOffer.name}，预计一次模型请求。只发送固定核验说明和不透明原件标识；工作簿内容不发送，也不会修改。</p>
                <button onClick={() => void confirmModelReview()}>确认发送一次</button>
                <button onClick={() => setReviewOffer(undefined)}>取消</button>
              </div>
            )}
            <LocalRevision
              key={JSON.stringify([detail.sourceId, detail.threadId, detail.taskId, 'title'])}
              task={detail}
              productId={productId}
              enabled={revisionControl && !busy && !base}
              onApplied={(updated) => { setDetail(updated); onSubmitted() }}
            />
            <LocalStop
              key={JSON.stringify([detail.sourceId, detail.threadId, detail.taskId])}
              productId={productId}
              task={detail}
              disabled={busy || !!base}
              onApplied={(stopped) => {
                setDetail(stopped)
                onSubmitted()
              }}
            />
            {preview && (
              <>
                <div className="excel-original">
                  <table aria-label="工作簿原件">
                    <tbody>
                      {preview.map((row, r) => (
                        <tr key={r}>
                          {row.map((value, c) =>
                            r === 0 ? <th key={c}>{value}</th> : <td key={c}>{value}</td>,
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <button disabled={busy} onClick={() => void download()}>
                  另存工作簿
                </button>
              </>
            )}
            <details className="excel-evidence">
              <summary>任务编号与凭据</summary>
              {detail.receipts
                ?.filter((item) => item.outcome === 'confirmed')
                .map((item) => (
                  <p key={item.operationId}>
                    本机交付操作 <code>{item.operationId}</code>
                  </p>
                ))}

              <p>
                请求编号 <code>{detail.clientRequestId}</code>
              </p>
              {preview && (
                <p>
                  原件摘要 <code>{linked}</code>
                </p>
              )}
            </details>
          </div>
        )}
      </section>
    </Dialog>
  )
}
