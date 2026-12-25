import {officeKind,officeAgent,skillGroups} from '../creation/catalog'
import { useModels } from '../models/context'
import { connections } from '../models/services'
import { useRef, useState, useEffect } from 'react'
import {
  Archive,
  ArchiveRestore,
  ListChecks,
  Bot,
  Boxes,
  Cable,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderOpen,
  FolderPlus,
  History,
  MessageCircleDashed,
  PanelLeft,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react'
import product from '@product'
import { Dialog } from '../Dialog'
import { caption, pending, type Thread, type Project } from './state'
import type { Controller } from './useDesk'
export function Sidebar({
  c,
  page,
  navigate,
  fold,
  toggle,
  footer,
  recent,
  pin,
}: {
  recent?: React.ReactNode
  footer?: (archived: boolean, toggleArchive: () => void) => React.ReactNode
  pin?: React.ReactNode
  c: Controller
  page: number
  navigate: (i: number) => void
  fold: boolean
  toggle: () => void
}) {
  const { thread, data } = c
  function threadTitle(t: typeof thread) {
    if (!t.title && !t.draft && t.agent) {
      const format=officeKind(t.agent)
      const name = format?officeAgent(format).name:c.agents.find((a) => a.id === t.agent)?.name
      if (name) return name + (t.temporary ? ' · 临时聊天' : ' · 新会话')
    }
    return caption(t)
  }
  const { manage } = useModels()
  const [filter, update] = useState('')
  const [archive, history] = useState(false)
  const [selected, setItem] = useState<Thread | Project>()
  const item = [...data.projects, ...data.threads].find((row) => row.id === selected?.id)
  const [deleting, confirm] = useState(false)
  const [title, rename] = useState('')
  const search = useRef<HTMLInputElement>(null)
  function open(row: Thread | Project) {
    setItem(row)
    rename('path' in row ? row.name : threadTitle(row))
    confirm(false)
  }
  function close() {
    setItem(undefined)
  }
  useEffect(() => {
    update('')
    history(false)
  }, [thread.id])
  function reset() {
    update('')
    history(false)
  }
  function toggleArchive() {
    if (fold) toggle()
    history(!archive)
    update('')
  }
  function addProject() {
    const carry =
      page === -1 && !thread.project && !thread.temporary && !thread.turns.length && !c.approval
    void c.add(undefined, carry ? thread.id : undefined)
  }
  function create(id: string | null = null, temp = false) {
    reset()
    c.create(id, temp)
  }
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || document.querySelector('dialog[open]')) return
      if (e.key === 'n') {
        e.preventDefault()
        create(thread.project)
      }
      if (e.key === 'k') {
        e.preventDefault()
        if (fold || !search.current?.getClientRects().length) toggle()
        requestAnimationFrame(() => search.current?.focus())
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  })
  const q = filter.trim().toLowerCase()
  const rows = data.threads
    .filter(
      (t) =>
        t.archived === archive &&
        (!q ||
          [
            threadTitle(t),
            t.draft,
            data.projects.find((p) => p.id === t.project)?.name,
            ...t.turns.flatMap((r) => [r.prompt, r.reply]),
          ].some((v) => v?.toLowerCase().includes(q))),
    )
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated)
  function row(t: Thread) {
    const title = threadTitle(t)
    return (
      <div key={t.id} className={'tree-row ' + (page === -1 && thread.id === t.id ? 'current' : '')}>
        <button
          className="row-name"
          title={title}
          onClick={() => {
            if (t.archived) open(t)
            else {
              reset()
              c.select(t.id)
            }
          }}
        >
          {t.pinned ? <Pin /> : t.temporary ? <MessageCircleDashed /> : null}
          <span>{title}</span>
          {pending(t) ? <i className="live-dot" title="正在运行" /> : t.draft ? <em>草稿</em> : null}
        </button>
        <button className="mini" aria-label={'管理聊天 ' + title} onClick={() => open(t)}>
          <Ellipsis />
        </button>
      </div>
    )
  }
  const plain = rows.filter(
    (t) => !t.project && (t.turns.length || t.title || t.draft || t.pinned || t.temporary),
  )
  return (
    <aside className="rail">
      <div className="brand">
        <img src={product.mark} alt="" />
        <b>{product.name}</b>
        {pin ?? (
          <button
            className="mini"
            title={fold ? '展开导航' : '收起导航'}
            aria-label={fold ? '展开导航' : '收起导航'}
            onClick={toggle}
          >
            <PanelLeft />
          </button>
        )}
      </div>
      <div className="creation">
        <button
          className="new"
          title="新任务"
          aria-label="新任务"
          onClick={() => create(thread.project)}
        >
          <SquarePen />
          <span>新任务</span>
        </button>
        <button
          className="mini"
          title="临时聊天 · 仅当前窗口"
          aria-label="新建临时聊天"
          onClick={() => create(null, true)}
        >
          <MessageCircleDashed />
        </button>
      </div>
      {!fold && (
        <>
          <div className="find">
            <Search />
            <input
              ref={search}
              type="search"
              aria-label="搜索聊天"
              placeholder="搜索会话"
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Escape') {
                  reset()
                  c.focus()
                }
                if (e.key === 'Enter' && q && rows.length) {
                  if (archive) open(rows[0])
                  else {
                    reset()
                    c.select(rows[0].id)
                  }
                }
              }}
              value={filter}
              onChange={(e) => update(e.target.value)}
            />
            {!filter && <kbd>{navigator.userAgent.includes('Mac') ? '⌘' : 'Ctrl+'}K</kbd>}
            {filter && (
              <button className="mini" aria-label="清空搜索" onClick={() => update('')}>
                <X />
              </button>
            )}
          </div>
          <section className="tree">
            <div className="group-title">
              <span>{archive ? '已归档' : q ? '搜索结果' : '项目'}</span>
              {!archive && !q && data.projects.length > 0 && (
                <button className="mini" title="添加项目" aria-label="添加项目" onClick={addProject}>
                  <FolderPlus />
                </button>
              )}
            </div>
            {q || archive ? (
              rows.length ? (
                rows.map(row)
              ) : (
                <p>暂无匹配的聊天</p>
              )
            ) : (
              <>
                {data.projects.length === 0 && (
                  <button className="add-folder" aria-label="添加项目" onClick={addProject}>
                    <FolderPlus />
                    添加目录
                  </button>
                )}
                {data.projects.map((p) => {
                  const group = rows.filter(
                    (t) =>
                      t.project === p.id &&
                      (t.title || t.turns.length || t.draft || t.pinned || t.id === thread.id),
                  )
                  return (
                    <div className="folder" key={p.id}>
                      <div className="tree-row">
                        <button
                          className="row-name"
                          aria-expanded={!p.collapsed}
                          title={p.path}
                          onClick={() => c.collapse(p.id)}
                        >
                          {p.collapsed ? <Folder /> : <FolderOpen />}
                          <span>{p.name}</span>
                        </button>
                        <button
                          className="mini"
                          aria-label={'管理项目 ' + p.name}
                          onClick={() => open(p)}
                        >
                          <Ellipsis />
                        </button>
                        <button
                          className="mini"
                          title="在项目中新建任务"
                          aria-label={'新聊天 ' + p.name}
                          onClick={() => create(p.id)}
                        >
                          <Plus />
                        </button>
                      </div>
                      {!p.collapsed && (
                        <div className="branch">
                          {group.map(row)}
                          {!group.length && <button onClick={() => create(p.id)}>新建任务</button>}
                        </div>
                      )}
                    </div>
                  )
                })}
                <div className="group-title">
                  <span>会话</span>
                  <button
                    className="mini"
                    title="新建独立聊天"
                    aria-label="新建独立聊天"
                    onClick={() => create()}
                  >
                    <Plus />
                  </button>
                </div>
                {recent}
                {plain.map(row)}
                {!plain.length && !recent && <p className="tree-empty">对话会保存在这里</p>}
              </>
            )}
          </section>
        </>
      )}
      {footer ? (
        footer(archive, toggleArchive)
      ) : (
        <nav>
          <button
            aria-label="任务记录"
            title="任务记录"
            className={page === 3 ? 'selected' : ''}
            onClick={() => navigate(3)}
          >
            <ListChecks />
            <span>任务记录</span>
          </button>
          <button
            className={archive ? 'selected' : ''}
            aria-label={archive ? '返回聊天' : '已归档'}
            title={archive ? '返回聊天' : '已归档'}
            onClick={toggleArchive}
          >
            {archive ? <ChevronRight /> : <History />}
            <span>{archive ? '返回聊天' : '已归档'}</span>
          </button>
          <button
            aria-label="智能体"
            title="智能体"
            className={page === 1 ? 'selected' : ''}
            onClick={() => navigate(1)}
          >
            <Bot />
            <span>智能体</span>
            <em>{c.agents.length}</em>
          </button>
          <button
            aria-label="技能库"
            title="技能库"
            className={page === 2 ? 'selected' : ''}
            onClick={() => navigate(2)}
          >
            <Boxes />
            <span>技能库</span>
            <em>{skillGroups(product.skills).length + product.media.length}</em>
          </button>
          <button title="模型服务" aria-label="模型服务" onClick={c.manage}>
            <Cable />
            <span>模型服务</span>
            <em>{connections(c.book).length || '未设置'}</em>
          </button>
          <button aria-label="设置" title="设置" onClick={() => manage('reminder')}>
            <Settings />
            <span>设置</span>
          </button>
        </nav>
      )}
      {item && (
        <Dialog title={'path' in item ? '管理项目' : '管理聊天'} close={close}>
          <section className="modal-body">
            {deleting ? (
              <p>
                {'path' in item
                  ? '移除项目后，聊天会保留在独立列表中，磁盘文件不受影响。'
                  : '删除后将无法恢复该聊天和草稿。'}
              </p>
            ) : (
              <>
                <label>
                  名称
                  <input
                    autoFocus
                    value={title}
                    maxLength={64}
                    onChange={(e) => rename(e.target.value)}
                  />
                </label>
                {'path' in item ? (
                  <>
                    <p>{item.path}</p>
                    <button
                      className="sub"
                      onClick={() => {
                        close()
                        void c.add(item.id)
                      }}
                    >
                      <FolderOpen />
                      重新关联目录
                    </button>
                  </>
                ) : (
                  <div className="wrap">
                    <button
                      className="sub"
                      onClick={() => {
                        c.patch({ pinned: !item.pinned }, item.id)
                        close()
                      }}
                    >
                      {item.pinned ? <PinOff /> : <Pin />}
                      {item.pinned ? '取消置顶' : '置顶'}
                    </button>
                    {!item.temporary && (
                      <button
                        className="sub"
                        disabled={pending(item)}
                        onClick={() => {
                          c.archive(item)
                          if (item.archived) reset()
                          close()
                        }}
                      >
                        {item.archived ? <ArchiveRestore /> : <Archive />}
                        {item.archived ? '恢复聊天' : '归档'}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </section>
          <footer className="modal-foot">
            {deleting ? (
              <>
                <button className="sub" onClick={close}>
                  取消
                </button>
                <button
                  className="sub danger"
                  onClick={() => {
                    c.remove(item.id)
                    close()
                  }}
                >
                  确认{'path' in item ? '移除' : '删除'}
                </button>
              </>
            ) : (
              <>
                <button
                  className="sub danger"
                  disabled={'turns' in item && pending(item)}
                  onClick={() => confirm(true)}
                >
                  <Trash2 />
                  {'path' in item ? '移除项目' : '删除聊天'}
                </button>
                <button
                  className="primary"
                  disabled={!title.trim()}
                  onClick={() => {
                    c.rename(item.id, title)
                    close()
                  }}
                >
                  保存名称
                </button>
              </>
            )}
          </footer>
        </Dialog>
      )}
    </aside>
  )
}
