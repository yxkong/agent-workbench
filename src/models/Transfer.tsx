import { useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Download, Upload, LockKeyhole } from 'lucide-react'
import { Dialog } from '../Dialog'
import { message } from '../run'
import { encodeServices, connections, type Services } from './services'
import { importArchive } from './credentials'

export function Transfer({
  book,
  save,
  back,
}: {
  book: Services
  save: (b: Services) => void
  back: (receipt?: string, next?: Services, id?: string) => void
}) {
  const list = connections(book)
  const [writing, write] = useState(list.length > 0)
  const [passphrase, enter] = useState('')
  const [confirm, repeat] = useState('')
  const [busy, working] = useState(false)
  const [error, fail] = useState('')
  const saved = list.filter((c) => c.credentialId).length
  const temporary = list.filter((c) => c.needsKey && !c.credentialId).length
  function select(mode: boolean) {
    if (mode === writing) return
    write(mode)
    enter('')
    repeat('')
    fail('')
  }
  async function transfer() {
    if (busy) return
    fail('')
    if (Array.from(passphrase.trim()).length < 12) return fail('迁移口令至少需要 12 个字符。')
    if (writing && confirm !== passphrase) return fail('两次输入的口令不一致。')
    working(true)
    try {
      if (writing) {
        const ok = await invoke<boolean>('export_connections', {
          catalog: JSON.parse(encodeServices(book)),
          passphrase,
        })
        if (ok) back('已导出 ' + list.length + ' 个服务和 ' + saved + ' 份已保存的密钥。')
      } else {
        const result = await importArchive(book, passphrase, save)
        if (result)
          back(
            '已导入 ' + result.count + ' 个服务，请核对地址和模型后再使用。',
            result.next,
            result.first,
          )
      }
    } catch (e) {
      fail(message(e))
    } finally {
      working(false)
    }
  }
  return (
    <Dialog
      title="迁移模型服务"
      close={() => {
        if (!busy) back()
      }}
    >
      <div className="model-transfer modal-body">
        <div className="line">
          <button
            className="sub"
            aria-pressed={writing}
            disabled={busy || !list.length}
            onClick={() => select(true)}
          >
            <Download />
            加密导出
          </button>
          <button className="sub" aria-pressed={!writing} disabled={busy} onClick={() => select(false)}>
            <Upload />
            从备份导入
          </button>
        </div>
        {writing ? (
          <p>
            导出 {list.length} 个服务、{book.items.length} 个模型和 {saved} 份已保存的密钥。
            {temporary > 0 ? '另有 ' + temporary + ' 个服务需在新设备重新填写密钥。' : ''}
            不含聊天、项目、权限或临时密钥。
          </p>
        ) : (
          <p>
            仅导入你信任的 .age
            备份。已保存的密钥将写入本机系统凭据库。已有服务和默认选择会保留，同名服务自动重命名。
          </p>
        )}
        <label>
          迁移口令
          <input
            type="password"
            value={passphrase}
            disabled={busy}
            placeholder="至少 12 个字符"
            autoComplete="off"
            maxLength={256}
            onChange={(e) => enter(e.target.value)}
          />
        </label>
        {writing && (
          <label>
            确认口令
            <input
              type="password"
              value={confirm}
              disabled={busy}
              autoComplete="off"
              maxLength={256}
              onChange={(e) => repeat(e.target.value)}
            />
          </label>
        )}
        <p className="line">
          <LockKeyhole />
          {writing
            ? '请将口令与备份分开保管。丢失口令将无法恢复。'
            : '输入导出时设置的口令，全程在本机解密。'}
        </p>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </div>
      <footer className="modal-foot">
        <button className="sub" disabled={busy} onClick={() => back()}>
          返回
        </button>
        <button className="primary" disabled={busy} onClick={() => void transfer()}>
          {busy ? '处理中…' : writing ? '选择位置并导出' : '选择备份并导入'}
        </button>
      </footer>
    </Dialog>
  )
}
