import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Channel, invoke, isTauri } from '@tauri-apps/api/core'
import { FolderClosed, ShieldCheck } from 'lucide-react'
import { Dialog } from '../Dialog'

type Request = {
  title: string
  root: string
  detail: string
  risk: string
  action: string
  patches: { path: string; find: string; replace: string }[]
}
export function ApprovalShade() {
  const [id, setId] = useState<string | null>(null)
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (!isTauri()) return
    const shade = new Channel<string | null>(setId)
    void invoke('approval_host', { shade }).catch(() => setId(null))
  }, [])
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.showModal()
    return () => el.close()
  }, [id])
  function cancel() {
    if (id) void invoke('approval_cancel', { id }).catch(() => setId(null))
  }
  return id ? (
    <dialog
      ref={ref}
      className="approval-shade"
      aria-label="等待项目审批"
      onClick={cancel}
      onCancel={(e) => {
        e.preventDefault()
        cancel()
      }}
    />
  ) : null
}
export function Approval() {
  const [view, show] = useState<Request>()
  const [error, fail] = useState('')
  const [busy, wait] = useState(false)
  const submitted = useRef(false)
  useEffect(() => {
    void invoke<Request>('approval_view').then(show, () => fail('本次审批已失效，请关闭窗口。'))
  }, [])
  const cancel = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (view) cancel.current?.focus({ preventScroll: true })
  }, [view])
  function decide(approved: boolean) {
    if (submitted.current || (approved && !view)) return
    submitted.current = true
    wait(true)
    void invoke('approval_decide', { approved }).catch(() => {
      fail('审批已失效，请关闭窗口并重新发起。')
    })
  }
  return (
    <Dialog title={view?.title ?? '操作审批'} close={() => decide(false)}>
      <section className="modal-body approval-content">
        {view && (
          <>
            {view.root && (
              <div className="approval-root">
                <FolderClosed />
                {view.root}
              </div>
            )}
            <code>{view.detail}</code>
            {view.patches.map((p) => (
              <details key={p.path}>
                <summary>{p.path}</summary>
                <pre>
                  <del>− {p.find}</del>
                  <ins>+ {p.replace}</ins>
                </pre>
              </details>
            ))}
            <div className="approval-risk">
              <ShieldCheck />
              {view.risk}
            </div>
          </>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>
      <footer className="modal-foot">
        <button className="sub" ref={cancel} disabled={busy} onClick={() => decide(false)}>
          取消
        </button>
        <button className="primary" disabled={busy || !view} onClick={() => decide(true)}>
          {view?.action ?? '等待审批'}
        </button>
      </footer>
    </Dialog>
  )
}
