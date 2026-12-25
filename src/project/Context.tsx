import { policies, testsAllowed, type Policy } from './modes'
import { neighbors } from './links'
import { useState, useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { FileText, ShieldCheck, Search } from 'lucide-react'
import { Dialog } from '../Dialog'
import { message } from '../run'
import { protocols, type Service } from '../models/services'
import { indexProject, release } from './explore'
import { sensitive, pack, rank, sections, type Selection, type Index, type ProjectMode } from './tasks'

type Props = {
  policy: Policy
  grant?: string
  thread: string
  root: string
  mode: ProjectMode
  prompt: string
  attachments?: string[]
  service: Service
  history: number
  role: string
  send: (selection: Selection) => void
  cancel: () => void
}
export function Context({
  policy,
  grant,
  thread,
  root,
  mode,
  prompt,
  attachments,
  service,
  history,
  role,
  send,
  cancel,
}: Props) {
  const [index, load] = useState<Index>()
  const [paths, pick] = useState<string[]>([])
  const [query, search] = useState('')
  const [focus, locate] = useState('')
  const [files, preview] = useState<Record<string, string>>({})
  const [problem, fail] = useState('')
  const [waiting, wait] = useState(true)
  const handedOff = useRef('')
  useEffect(() => {
    let active = true
    let token = ''
    void indexProject({
      path: root,
      mode,
      policy,
      grant,
      thread,
    })
      .then((data) => {
        if (!active) {
          release(data.token)
          return
        }
        token = data.token
        const paths = rank(data.paths, prompt, mode)
        load({ ...data, paths })
        pick(paths.slice(0, mode === 'plan' ? 5 : 3))
        if (!paths.length) {
          fail('没有可预览的源码。请选择包含支持文件的目录。')
          wait(false)
        }
      })
      .catch((e) => {
        if (active) {
          fail(message(e))
          wait(false)
        }
      })
    return () => {
      active = false
      if (token && token !== handedOff.current) release(token)
    }
  }, [root, mode, prompt, grant, thread, policy])
  useEffect(() => {
    if (!index || !paths.length) return
    let active = true
    wait(true)
    void invoke<Record<string, string>>('project_read', { token: index.token, paths })
      .then((result) => {
        if (active) preview(Object.fromEntries(paths.map((p) => [p, result[p]])))
      })
      .catch((e) => {
        if (active) fail(message(e))
      })
      .finally(() => {
        if (active) wait(false)
      })
    return () => {
      active = false
    }
  }, [index, paths])
  function close() {
    cancel()
  }
  function select(next: string[]) {
    pick(next)
    preview({})
    fail('')
    wait(!!next.length)
  }
  let selected: Selection['sections'] = []
  let error = problem
  if (paths.length && paths.every((p) => Object.hasOwn(files, p))) {
    try {
      selected = sections(files, prompt, focus)
    } catch (e) {
      error = message(e)
    }
  }
  const suggested = neighbors(selected, index?.paths ?? [])
  const text = pack(prompt, selected)
  if (selected.length && sensitive(text)) error = '选段疑似包含密钥，请取消该文件或调整选段。'
  const listed = index?.paths.filter((p) => p.toLowerCase().includes(query.trim().toLowerCase())) ?? []
  return (
    <Dialog title="手选项目文件" close={close}>
      <div className="scope-head">
        <b>
          <ShieldCheck />
          {role} · {policies[policy].title}
          {testsAllowed(policy) ? ' · 测试另批' : ''}
        </b>
        <span title={root}>{root}</span>
      </div>
      <div className="scope-layout">
        <div className="scope-files">
          <div className="find">
            <Search />
            <input
              value={query}
              aria-label="查找项目文件"
              placeholder="按路径筛选"
              onChange={(e) => search(e.target.value)}
            />
          </div>
          <div className="scope-count">
            已选 {paths.length} / 12 · 共 {index?.paths.length ?? 0} 项{' '}
            {index?.partial ? '· 部分目录' : ''}
            <button className="link" onClick={() => select([])} disabled={!paths.length}>
              清空
            </button>
          </div>
          {!!suggested.length && (
            <button
              className="link add-deps"
              title={suggested.join(' · ')}
              onClick={() => select([...paths, ...suggested])}
            >
              加入直接依赖 · {suggested.length}
            </button>
          )}
          <div className="file-list">
            {index && !listed.length && (
              <div className="no-files">
                {query ? (
                  <>
                    <p>没有匹配的文件</p>
                    <button className="link" onClick={() => search('')}>
                      清除筛选
                    </button>
                  </>
                ) : (
                  <p>当前目录没有可选的项目文本。</p>
                )}
              </div>
            )}
            {listed.map((path) => (
              <label key={path} title={path}>
                <input
                  type="checkbox"
                  checked={paths.includes(path)}
                  disabled={!paths.includes(path) && paths.length >= 12}
                  onChange={(e) =>
                    select(e.target.checked ? [...paths, path] : paths.filter((p) => p !== path))
                  }
                />
                <span>{path}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="scope-preview">
          <div className="find">
            <Search />
            <input
              value={focus}
              aria-label="定位源码"
              placeholder="输入函数名，将选段定位到匹配行"
              onChange={(e) => locate(e.target.value)}
            />
          </div>
          <div className="excerpts">
            {waiting ? (
              <p>正在本机读取…</p>
            ) : !paths.length ? (
              <p>请选择 1 至 12 个文件</p>
            ) : (
              selected.map((s) => (
                <section key={s.path}>
                  <b>
                    <FileText />
                    {s.path} · L{s.start}–{s.end}
                    {files[s.path] !== s.text ? ' · 节选' : ''}
                  </b>
                  <pre>{s.text}</pre>
                </section>
              ))
            )}
          </div>
        </div>
      </div>
      <div className="destination">
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <b>
          {service.name} / {service.model} · {protocols[service.protocol].label} · {service.baseUrl}
        </b>
        <p>
          {!!attachments?.length && (
            <>
              附件 · {attachments.join('、')}
              <br />
            </>
          )}
          本次发送问题和上方选段，共 {text.length} / 8000 字，另含工作指令
          {history ? '和最近 ' + history + ' 轮对话' : ''}。请检查敏感内容。
        </p>
      </div>
      <footer className="modal-foot">
        <button className="sub" onClick={close}>
          取消
        </button>
        <button
          className="primary"
          disabled={!index || waiting || !selected.length || !!error || text.length > 8000}
          onClick={() => {
            if (!index || handedOff.current) return
            handedOff.current = index.token
            send({ index, files, sections: selected })
          }}
        >
          发送任务
        </button>
      </footer>
    </Dialog>
  )
}
