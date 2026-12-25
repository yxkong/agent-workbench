import { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'react'
import { ChevronLeft, ChevronRight, Download, Maximize2 } from 'lucide-react'
import { Dialog } from '../Dialog'
import { invoke } from '@tauri-apps/api/core'
import { documents, type FileKind, type PageView, type Template } from './office'
import { documentIcon } from './icons'
import { Formatted } from '../chat/Live'
import { message } from '../run'
import { readOfficeOriginal } from './officeOriginal'

export function PagePreview({
  kind,
  bytes,
  pages,
}: {
  kind: FileKind
  bytes: () => Promise<Uint8Array>
  pages: number
}) {
  const host = useRef<HTMLDivElement>(null)
  const large = useRef<HTMLDivElement>(null)
  const [wide, enlarge] = useState(false)
  const [mount] = useState(() => document.createElement('div'))
  // Keep one viewer and the current page when moving between preview sizes.
  useLayoutEffect(() => {
    const target = wide ? large : host
    target.current!.append(mount)
  }, [mount, wide])
  const view = useRef<PageView | undefined>(undefined)
  const [index, select] = useState(0)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const container = document.createElement('div')
    mount.append(container)
    const controller = new AbortController()
    const signal = controller.signal
    const open = documents[kind].openPreview!
    setLoading(true)
    setFailed(false)
    select(0)
    bytes()
      .then((data) => open(container, data, signal))
      .then((result) => {
        if (signal.aborted) {
          result.close()
          return
        }
        view.current = result
        setLoading(false)
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true)
      })
    return () => {
      controller.abort()
      view.current?.close()
      view.current = undefined
      container.remove()
    }
  }, [kind, bytes, mount])
  async function go(page: number) {
    const current = view.current
    if (!current || loading || page < 0 || page >= pages) return
    setLoading(true)
    try {
      await current.show(page)
      if (view.current === current) select(page)
    } catch {
      if (view.current === current) setFailed(true)
    } finally {
      if (view.current === current) setLoading(false)
    }
  }
  const controls = failed ? (
    <p>页面预览暂不可用。可查看下方大纲或另存文件。</p>
  ) : (
    <div className="file-nav">
      <button
        className="sub"
        aria-label="上一页"
        disabled={loading || !index}
        onClick={() => void go(index - 1)}
      >
        <ChevronLeft />
      </button>
      <span aria-live="polite">{loading ? '正在排版…' : index + 1 + ' / ' + pages}</span>
      <button
        className="sub"
        aria-label="下一页"
        disabled={loading || index >= pages - 1}
        onClick={() => void go(index + 1)}
      >
        <ChevronRight />
      </button>
    </div>
  )
  const label = '第 ' + (index + 1) + ' 页预览'
  return (
    <div
      className="file-pages"
      onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return
        e.preventDefault()
        e.stopPropagation()
        void go(index + (e.key === 'ArrowRight' ? 1 : -1))
      }}
    >
      <div
        className="file-page"
        ref={host}
        hidden={failed}
        aria-hidden={wide}
        aria-label={wide ? undefined : label}
        aria-busy={loading}
      />
      <div className="file-actions">
        {!wide && pages > 1 && controls}
        {!failed && (
          <button className="sub" disabled={loading} onClick={() => enlarge(true)}>
            <Maximize2 />
            放大查看
          </button>
        )}
      </div>
      {wide && (
        <Dialog title="页面预览" close={() => enlarge(false)}>
          <div
            className="file-page"
            ref={large}
            aria-label={label}
            aria-busy={loading}
            hidden={failed}
          />
          {controls}
        </Dialog>
      )}
    </div>
  )
}

export function Attachment({
  kind,
  body,
  template,
  productId,
  turnId,
  digest,
  transient,
  savedAs,
  onSaved,
}: {
  kind: FileKind
  body: string
  template?: Template
  productId: string
  turnId: string
  digest?: string
  transient?: Uint8Array
  savedAs?: string
  onSaved?: (name: string) => void
}) {
  const skill = documents[kind]
  const Icon = documentIcon(kind)
  const [busy, setBusy] = useState(false)
  const [expanded, expand] = useState(false)
  const [status, setStatus] = useState(savedAs ? '已保存 ' + savedAs : '')
  const details = useMemo(() => {
    try {
      return skill.describe?.(body, template)
    } catch {
      return undefined
    }
  }, [skill, body, template])
  const title =
    details?.title ||
    body
      .split('\n')
      .find((l) => l.trim())
      ?.replace(/^#+\s*|[|#*]/g, ' ')
      .trim()
      .slice(0, 46) ||
    '工作文档'
  const pages = details?.pages
  const hasOriginal = !!digest || !!transient
  const bytes = useMemo(() => () => {
    if (transient) return Promise.resolve(transient.slice())
    if (digest) return readOfficeOriginal({ product: productId, turn: turnId }, kind, digest)
    return Promise.reject(new Error('旧记录没有保留原文件。'))
  }, [productId, turnId, kind, digest, transient])
  async function save() {
    if (busy) return
    setBusy(true)
    setStatus('')
    try {
      const name = await invoke<string | null>('export_office', await bytes())
      if (name) onSaved?.(name)
      setStatus(name ? '已保存 ' + name : '已取消另存，原文件未变。')
    } catch (e) {
      setStatus(message(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="chat-file">
      <div>
        <Icon />
        <strong>{title}</strong>
        <small>{skill.extension.toUpperCase()}</small>
        <button className="sub" disabled={busy || !hasOriginal} onClick={save}>
          <Download />
          {busy ? '正在导出' : '另存为'}
        </button>
      </div>
      {status && <p role="status">{status}</p>}
      {!hasOriginal && <p>旧记录没有保留原文件，可查看正文。不会重新制作。</p>}
      {template && (
        <p>
          {template.mode === 'fill' ? '沿用原版' : '参考配色字体'} · {template.name}
          {template.mode === 'fill' && ' · 请核对未替换的样例内容。'}
        </p>
      )}
      <details
        onToggle={(e) => {
          const node = e.currentTarget
          expand(node.open)
          if (node.open)
            requestAnimationFrame(() => node.parentElement?.scrollIntoView({ block: 'nearest' }))
        }}
      >
        <summary>
          预览内容
          {pages && kind !== 'word'
            ? ' · ' + pages + (kind === 'excel' ? ' 张工作表' : kind === 'html' ? ' 屏' : ' 页')
            : ''}
        </summary>
        <div className="file-content">
          {hasOriginal && expanded && pages && skill.openPreview && (
            <PagePreview kind={kind} bytes={bytes} pages={pages} />
          )}
          <Formatted text={details?.preview ?? body} />
        </div>
      </details>
    </section>
  )
}
