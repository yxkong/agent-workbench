import { useEffect, useRef, useState } from 'react'
import { proposal } from './skills/shared/proposal.ts'
import { MediaStudio } from './MediaStudio.tsx'
import { mediaSkills, type RecordItem } from './media.ts'
export function MediaProposal({
  value,
  receipt,
  id,
  report,
  local,
  localOnly,
}: {
  value: string
  receipt?: string
  id?: string
  localOnly?: boolean
  local?: { request: string; temporary: boolean; digest?: string; status: string }
  report: (id: string, text: string, digest?: string) => void
}) {
  const [open, show] = useState(false)
  const [mounted, mount] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    let inner = 0
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'start' }))
    })
    return () => {
      cancelAnimationFrame(outer)
      cancelAnimationFrame(inner)
    }
  }, [open])
  useEffect(() => {
    if (!open) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return
      show(false)
    }
    window.addEventListener('keydown', dismiss)
    return () => window.removeEventListener('keydown', dismiss)
  }, [open])
  let plan
  try {
    plan = proposal(value)
  } catch {
    /* previous skill version */
  }
  if (!plan || (local && !plan.review)) return <p>当前技能无法打开此方案。可按原要求重新拟定。</p>
  function record(item: RecordItem) {
    const result = local && !local.temporary
      ? item.reviews?.find((r) => r.request === local.request) : item.reviews?.at(-1)
    if (local && (!result || !item.digest)) return
    const status =
      result?.outcome === 'failed' || !item.blob
        ? '未通过'
        : result?.outcome === 'review'
          ? '仍需人工复核'
          : '已通过检查'
    // Never copy names, paths, content, raw exceptions, request identifiers or service data to the model.
    const summary = result?.checks
      .map(
        (c) =>
          c.name +
          ' ' +
          (c.status === 'failed' ? '失败' : c.status === 'passed' ? '通过' : '待复核') +
          ' ' +
          c.evidence +
          (c.next ? ' ' + c.next : ''),
      )
      .join('。')
    report(
      item.id,
      [mediaSkills[item.kind].title, item.input.action, status, summary]
        .filter(Boolean)
        .join(' · ')
        .slice(0, 1400),
      item.digest,
    )
  }
  return (
    <div className="media-proposal">
      <strong>
        {plan.reviewLabel ?? mediaSkills[plan.kind].title} ·{' '}
        {plan.review ? '复核原件' : receipt ? '原方案' : '待制作'}
      </strong>
      {(!local || !receipt) && <p>{plan.summary}</p>}
      {local && <p role="status">{local.status}</p>}
      {local && receipt && <p className="local-review-report">{receipt}</p>}
      {!local && receipt && (
        <details>
          <summary>{receipt.split(' · ')[2]} · 查看检查依据</summary>
          <p>{receipt}</p>
        </details>
      )}
      <button
        className="sub"
        aria-expanded={open}
        onClick={() => {
          mount(true)
          show(true)
        }}
      >
        {id ? '查看作品与复核记录' : plan.review ? '选择本机作品' : '查看和调整方案'}
      </button>
      {mounted && (
        <div ref={panel} hidden={!open}>
          <MediaStudio
            kind={plan.kind}
            surface="session"
            seed={plan.input}
            reviewOnly={plan.review}
            linked={id}
            localReview={local}
            localOnly={localOnly}
            close={() => show(false)}
            report={record}
          />
        </div>
      )}
    </div>
  )
}
