import { useEffect, useRef, useState } from 'react'
import { Download, FileJson, ShieldCheck, Trash2 } from 'lucide-react'
import { Dialog } from '../Dialog'
import {
  importMediaAdapter,
  listMediaAdapters,
  removeMediaAdapter,
  setMediaAdapterEnabled,
  type MediaAdapterBook,
  type MediaAdapterRecord,
} from './mediaAdapterApi'
import { message } from '../run'

const example = {
  schema_version: 'agent-workbench.media-adapter/v1',
  id: 'example.video',
  name: '示例视频协议',
  version: '1.0.0',
  protocol: 'example-video-v1',
  auth: 'bearer',
  auth_header: 'authorization',
  capabilities: {
    video: {
      modes: { generate: ['text-to-video'], first_frame: ['image-to-video'] },
      parameter_targets: { size: 'resolution', duration: 'duration', ratio: 'aspect_ratio' },
      default_parameter_target: 'provider_options.{name}',
      request_targets: { model: 'model', prompt: 'prompt' },
      reference_roles: ['reference', 'first_frame'],
      reference_targets: { reference: 'inputs.references', first_frame: 'inputs.first_frame' },
      endpoints: {
        submit: { method: 'POST', path: '/v1/videos' },
        status: { method: 'GET', path: '/v1/videos/{task_id}' },
        cancel: { method: 'DELETE', path: '/v1/videos/{task_id}' },
        download: { method: 'GET', path: '/v1/videos/{task_id}/content' },
      },
      response: {
        task_id: ['/id', '/data/task_id'],
        status: ['/status', '/data/status'],
        progress: ['/progress'],
        download_url: ['/output/url'],
        error: ['/error/message'],
        status_values: {
          in_progress: 'running',
          completed: 'succeeded',
          canceled: 'cancelled',
        },
      },
    },
  },
}

export function MediaAdapters({
  close,
  usedBy = {},
}: {
  close: () => void
  usedBy?: Record<string, string[]>
}) {
  const [book, setBook] = useState<MediaAdapterBook>()
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirming, setConfirming] = useState('')
  const picker = useRef<HTMLInputElement>(null)

  async function refresh() {
    try {
      setBook(await listMediaAdapters())
      setError('')
    } catch (caught) {
      setError(message(caught))
    }
  }
  useEffect(() => {
    void refresh()
  }, [])

  const rows = [...(book?.builtin ?? []), ...(book?.custom ?? [])]
  useEffect(() => {
    if (!book) return
    setSelected((current) =>
      rows.some((record) => record.manifest.id === current)
        ? current
        : rows[0]?.manifest.id ?? '',
    )
  }, [book])

  async function choose(file?: File) {
    if (!file) return
    if (file.size > 256 * 1024) {
      setError('媒体适配器清单超过 256 KiB')
      return
    }
    setBusy('import')
    setError('')
    setNotice('')
    try {
      const record = await importMediaAdapter(await file.text())
      await refresh()
      setNotice(`已导入 ${record.manifest.name} ${record.manifest.version}`)
    } catch (caught) {
      setError(message(caught))
    } finally {
      setBusy('')
      if (picker.current) picker.current.value = ''
    }
  }

  async function toggle(record: MediaAdapterRecord) {
    setBusy(record.manifest.id)
    setError('')
    setNotice('')
    try {
      await setMediaAdapterEnabled(record.manifest.id, !record.enabled)
      await refresh()
      setNotice(record.enabled ? '已停用适配器' : '已启用适配器')
    } catch (caught) {
      setError(message(caught))
    } finally {
      setBusy('')
    }
  }

  async function remove(record: MediaAdapterRecord) {
    const referenced = usedBy[record.manifest.id] ?? []
    if (referenced.length) {
      setError(`仍被 ${referenced.join('、')} 使用，请先在模型服务中解除绑定`)
      setConfirming('')
      return
    }
    if (confirming !== record.manifest.id) {
      setConfirming(record.manifest.id)
      return
    }
    setBusy(record.manifest.id)
    setError('')
    setNotice('')
    try {
      await removeMediaAdapter(record.manifest.id)
      setConfirming('')
      await refresh()
      setNotice('已移除适配器')
    } catch (caught) {
      setError(message(caught))
    } finally {
      setBusy('')
    }
  }

  function saveExample() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(example, null, 2) + '\n'], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'media-adapter-example.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  const record = rows.find((item) => item.manifest.id === selected)
  const builtinIds = new Set(book?.builtin.map((item) => item.manifest.id) ?? [])
  const builtin = record ? builtinIds.has(record.manifest.id) : false
  const referenced = record ? usedBy[record.manifest.id] ?? [] : []
  return (
    <Dialog title="媒体适配器" close={close}>
      <div className="service-settings">
        <div className="service-list">
          <button className="sub" onClick={() => picker.current?.click()} disabled={!!busy}>
            <FileJson size={16} />导入清单
          </button>
          <button className="sub" onClick={saveExample} disabled={!!busy}>
            <Download size={16} />下载示例
          </button>
          <input
            ref={picker}
            hidden
            type="file"
            accept="application/json,.json"
            aria-label="选择媒体适配器清单"
            onChange={(event) => void choose(event.target.files?.[0])}
          />
          <p>已安装适配器</p>
          {rows.map((item) => {
            const fixed = builtinIds.has(item.manifest.id)
            return (
              <button
                key={item.manifest.id}
                aria-pressed={item.manifest.id === selected}
                disabled={!!busy}
                onClick={() => {
                  setSelected(item.manifest.id)
                  setConfirming('')
                  setError('')
                  setNotice('')
                }}
              >
                <span>
                  <b>{item.manifest.name}</b>
                  {fixed ? <ShieldCheck aria-label="内置" /> : null}
                </span>
                <span>
                  {fixed ? '内置' : item.enabled ? '已启用' : '已停用'} · v{item.manifest.version}
                </span>
              </button>
            )
          })}
          {book && !book.custom.length ? <p>可导入自定义图片或视频协议。</p> : null}
        </div>
        <div className="service-detail">
          {record ? (
            <>
              <header>
                <h3>
                  {record.manifest.name}{' '}
                  <small>{builtin ? '内置' : record.enabled ? '已启用' : '已停用'}</small>
                </h3>
                {!builtin ? (
                  <button
                    className="link danger"
                    disabled={busy === record.manifest.id || referenced.length > 0}
                    title={referenced.length ? '请先在模型服务中解除绑定' : '移除适配器'}
                    onClick={() => void remove(record)}
                  >
                    <Trash2 />
                    移除
                  </button>
                ) : null}
              </header>
              <div className="service-fields">
                <dl className="facts">
                  <dt>适配器</dt>
                  <dd>{record.manifest.id}</dd>
                  <dt>协议</dt>
                  <dd>{record.manifest.protocol}</dd>
                  <dt>能力</dt>
                  <dd>{Object.keys(record.manifest.capabilities).join('、')}</dd>
                  <dt>摘要</dt>
                  <dd>{record.digest}</dd>
                </dl>
                <p>
                  适配器定义请求与响应协议，不保存密钥、地址或连接。连接仍在模型服务中管理。
                </p>
                {referenced.length ? (
                  <p>正在被 {referenced.length} 个模型服务使用：{referenced.join('、')}</p>
                ) : null}
                {error ? <p className="error" role="alert">{error}</p> : null}
                {notice ? <p className="success" role="status">{notice}</p> : null}
              </div>
              {confirming === record.manifest.id ? (
                <div className="confirm">
                  <p>确定移除“{record.manifest.name}”吗？使用它的连接将无法继续生成。</p>
                  <footer>
                    <button className="sub" onClick={() => setConfirming('')}>
                      取消
                    </button>
                    <button className="sub danger" disabled={!!busy} onClick={() => void remove(record)}>
                      确认移除
                    </button>
                  </footer>
                </div>
              ) : (
                <footer>
                  <span>{builtin ? '内置协议随应用更新' : '更改会影响使用此适配器的连接'}</span>
                  {!builtin ? (
                    <button className="sub" disabled={!!busy} onClick={() => void toggle(record)}>
                      {busy === record.manifest.id ? '处理中…' : record.enabled ? '停用' : '启用'}
                    </button>
                  ) : null}
                </footer>
              )}
            </>
          ) : (
            <div className="service-fields">
              <p>{book ? '还没有可用的媒体适配器。' : '正在读取媒体适配器…'}</p>
              {error ? <p className="error" role="alert">{error}</p> : null}
            </div>
          )}
        </div>
      </div>
    </Dialog>
  )
}
