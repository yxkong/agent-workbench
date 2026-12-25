import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { submissionView, type MediaAction, type MediaSubmission, type MediaToolRef } from './mediaFlow.ts'
import './creationWorkspace.css'

export type MediaSubmissionListItem = {
  submission: MediaSubmission
  tools?: MediaToolRef[]
  /** Fallback delivery count from turn artifacts when legacy rows lack artifactIds. */
  artifactCount?: number
}

export function mediaSubmissionCopy(item: MediaSubmissionListItem): string {
  const { submission, tools } = item
  const view = submissionView(submission, tools, Date.now())
  return [
    submission.callId && `call_id=${submission.callId}`,
    submission.taskId && `task_id=${submission.taskId}`,
    submission.requestId && `request_id=${submission.requestId}`,
    view.failure ? `category=${view.failure}` : '',
    submission.reason,
  ].filter(Boolean).join('\n')
}

function submittedClock(submittedAt?: number): string {
  if (!submittedAt) return ''
  const ms = submittedAt < 1e11 ? submittedAt * 1000 : submittedAt
  return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

function dotClass(state: MediaSubmission['state']): string {
  if (state === 'blocked' || state === 'failed') return 'state-failed'
  if (state === 'delivered') return 'state-delivered'
  if (state === 'sent' || state === 'accepted') return 'state-accepted'
  if (state === 'unknown') return 'state-unknown'
  return ''
}

/**
 * One shared submission record list for turn cards and creation panels (WB-76).
 * State dot + stage + consistent action buttons + wrapping detail + identifiers.
 */
export function MediaSubmissionList({
  items,
  onAction,
  onCopy,
  label = '媒体提交记录',
  title = '提交记录',
  flat = false,
  hideKind = false,
}: {
  items: MediaSubmissionListItem[]
  onAction?: (submission: MediaSubmission, action: MediaAction) => void
  onCopy?: (text: string) => void | Promise<void>
  label?: string
  title?: string
  flat?: boolean
  hideKind?: boolean
}) {
  const active = items.some(({ submission }) =>
    submission.state === 'sent' ||
    (submission.state === 'accepted' && ['running', 'queued', 'in_progress', 'downloading'].includes(submission.providerStatus || '')))
  const [now, setNow] = useState(() => Date.now())
  const [copiedCallId, setCopiedCallId] = useState<string>()
  const copyTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { if (copyTimer.current) window.clearTimeout(copyTimer.current) }, [])
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])

  async function copy(item: MediaSubmissionListItem) {
    const text = mediaSubmissionCopy(item)
    if (onCopy) await onCopy(text)
    else if (typeof navigator !== 'undefined' && navigator.clipboard) await navigator.clipboard.writeText(text)
    setCopiedCallId(item.submission.callId)
    if (copyTimer.current) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopiedCallId(current => current === item.submission.callId ? undefined : current), 2000)
  }

  return (
    <section className={`mc-sub-list mc-surface${flat ? ' mc-sub-list-flat' : ''}`} role="region" aria-label={label}>
      <div className="mc-sub-head">
        <strong className="mc-sub-title">{title}</strong>
        <span className="mc-sub-count">{items.length}</span>
      </div>
      {items.length ? items.map(({ submission, tools, artifactCount }) => {
        const view = submissionView(submission, tools, now, artifactCount)
        const identifiers = view.identifiers.join(' · ')
        const copied = copiedCallId === submission.callId
        return (
          <article key={submission.callId} className="mc-sub-item" data-state={submission.state}>
            <div className="mc-sub-line">
              <i className={`mc-sub-dot ${dotClass(submission.state)}`} aria-hidden="true" />
              <strong className="mc-sub-stage">{view.stage}</strong>
              {!hideKind ? <span className="mc-sub-kind">{submission.kind === 'video' ? '视频' : '图片'}</span> : null}
              {submittedClock(submission.submittedAt) ? <time className="mc-sub-time">{submittedClock(submission.submittedAt)}</time> : null}
              <div className="mc-sub-actions">
                {view.primary ? (
                  <button type="button" className="mc-btn mc-btn-primary" disabled={!onAction}
                    onClick={() => onAction?.(submission, view.primary!.action)}>{view.primary.label}</button>
                ) : null}
                {view.secondary ? (
                  <button type="button" className={view.secondary.action === 'copy' ? 'mc-btn mc-btn-quiet' : 'mc-btn'} disabled={view.secondary.action !== 'copy' && !onAction}
                    onClick={() => view.secondary!.action === 'copy'
                      ? void copy({ submission, tools })
                      : onAction?.(submission, view.secondary!.action)}>{copied && view.secondary.action === 'copy' ? '已复制' : view.secondary.label}</button>
                ) : null}
                {!view.secondary || view.secondary.action !== 'copy' ? (
                  <button type="button" className="mc-btn mc-btn-quiet mc-btn-icon" title="复制排查信息" aria-label={copied ? '已复制排查信息' : '复制排查信息'}
                    onClick={() => void copy({ submission, tools })}>{copied ? <Check size={12} /> : <Copy size={12} />}</button>
                ) : null}
              </div>
            </div>
            {view.detail ? <p className="mc-sub-detail">{view.detail}</p> : null}
            {identifiers && !view.detail.includes(identifiers) ? <details className="mc-sub-ids"><summary>详情</summary><p className="mc-sub-meta">{identifiers}</p></details> : null}
          </article>
        )
      }) : <p className="mc-sub-empty">还没有提交记录。</p>}
    </section>
  )
}
