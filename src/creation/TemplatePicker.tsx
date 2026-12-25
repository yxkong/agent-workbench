import { documents, type FileKind } from './office.ts'
import { formatChoices } from './catalog.ts'
import { useEffect, useState, useMemo, useRef } from 'react'
import { PanelsTopLeft, X } from 'lucide-react'
import { Dialog } from '../Dialog'
import type { DraftFiles } from '../chat/attachments'
import type { Template, TemplateLibrary } from './office'
import { PagePreview } from './Attachment'
import './templates.css'
import { nativeMemory } from '../core/nativeMemory'

export function TemplatePicker({
  files,
  disabled,
  show,
  useDefault,
  personalMemory = false,
  memoryProject,
}: {
  files: DraftFiles
  disabled: boolean
  show: boolean
  useDefault: boolean
  personalMemory?: boolean
  memoryProject?: string
}) {
  const [kind, tab] = useState(files.kind!)
  const multiple = (files.available?.length ?? 0) > 1
  const load = documents[kind].templates!
  const label = documents[kind].workflow.title
  const note =
    kind === 'excel'
      ? '发送时附带可填写单元格，公式保留并在 Excel 打开后重算。'
      : kind === 'html'
        ? '仅支持静态网页，发送时附带可编辑文字。'
        : '发送时附带模板段落，未替换的图文保持原样。'
  const selected = files.template
  const [opened, open] = useState(false)
  const [library, ready] = useState<TemplateLibrary>()
  const [list, items] = useState<Template[]>([])
  const [active, select] = useState<Template>()
  const [preferred, prefer] = useState<Template>()
  const [error, fail] = useState('')
  const [pending, wait] = useState(false)
  const [remembered, setRemembered] = useState<{ id: string; revision: number; before: Template['mode'] }>()
  const picker = useRef<HTMLInputElement>(null)
  const selectedRow = useRef(0)
  function close() {
    selectedRow.current += 1
    setRemembered(undefined)
    open(false)
  }
  async function selectRow(item: Template) {
    const key = ++selectedRow.current
    select(item)
    setRemembered(undefined)
    if (!personalMemory || preferred?.id === item.id) return
    try {
      const result = await nativeMemory('memoryTemplateRead', { format: item.kind, ...(memoryProject ? { projectPath: memoryProject } : {}) })
      if (selectedRow.current !== key || !result.ok || !result.value) return
      select({ ...item, mode: result.value.reuseLayout ? 'fill' : 'style' })
      setRemembered({ id: result.value.id, revision: result.value.revision, before: item.mode })
    } catch {
      // A broken read must not prevent manual template selection.
    }
  }
  function useMode(active: Template, mode: Template['mode']) {
    selectedRow.current += 1
    setRemembered(undefined)
    fail('')
    select({ ...active, mode })
  }
  async function accept(item: Template) {
    if (!remembered) {
      files.chooseTemplate(item)
      close()
      return
    }
    const key = ++selectedRow.current
    wait(true)
    try {
      const fresh = await nativeMemory('memoryTemplateRead', { format: item.kind, ...(memoryProject ? { projectPath: memoryProject } : {}) })
      if (selectedRow.current !== key) return
      if (fresh.ok && fresh.value?.id === remembered.id && fresh.value.revision === remembered.revision) {
        files.chooseTemplate(item)
        close()
        return
      }
    } catch {
      // An unavailable memory is never applied as though still confirmed.
    } finally {
      wait(false)
    }
    if (selectedRow.current === key) {
      select({ ...item, mode: remembered.before })
      setRemembered(undefined)
      fail('本机偏好已改变或无法确认。请选择本次模板用法后继续。')
    }
  }
  const shouldDefault = useDefault && !selected && !files.skipDefault && !files.reading && !disabled
  const report = (e: unknown) => fail(e instanceof Error ? e.message : '模板读取失败')
  useEffect(() => {
    if (!shouldDefault) return
    let live = true
    load()
      .then((l) => l.preferred())
      .then((item) => {
        if (live && item) files.chooseTemplate(item)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [load, shouldDefault])
  async function browse(target: FileKind = files.kind!) {
    selectedRow.current += 1
    setRemembered(undefined)
    tab(target)
    ready(undefined)
    items([])
    prefer(undefined)
    select(undefined)
    open(true)
    fail('')
    wait(true)
    try {
      const lib = await documents[target].templates!()
      const [rows, defaultItem] = await Promise.all([lib.list(), lib.preferred()])
      ready(lib)
      items(rows)
      prefer(defaultItem)
      select(selected?.kind === target ? selected : (defaultItem ?? rows[0]))
    } catch (e) {
      report(e)
    } finally {
      wait(false)
    }
  }
  const preview = useMemo(() => () => library!.preview(active!), [library, active?.id])
  async function modify(action: (lib: TemplateLibrary) => Promise<void>) {
    if (!library || pending) return
    wait(true)
    fail('')
    try {
      await action(library)
      items(await library.list())
      prefer(await library.preferred())
    } catch (e) {
      report(e)
    } finally {
      wait(false)
    }
  }
  if (!show && !selected && !opened) return null
  return (
    <>
      <div className="template-choice">
        <button
          className="sub"
          disabled={disabled || files.reading}
          onClick={() => void browse()}
          aria-label="选择模板"
        >
          <PanelsTopLeft />
          {selected ? (
            <span>
              {selected.name} · {selected.mode === 'fill' ? '沿用原版' : '参考配色字体'}
            </span>
          ) : multiple ? (
            '选择模板'
          ) : (
            '选择模板 · ' + label
          )}
        </button>
        {selected && (
          <button
            className="icon"
            disabled={disabled}
            aria-label="取消使用模板"
            onClick={() => files.chooseTemplate()}
          >
            <X />
          </button>
        )}
        {selected && (
          <small>{selected.mode === 'fill' ? note : '仅在本机提取配色字体，重新排版。'}</small>
        )}
      </div>
      {opened && (
        <Dialog title="选择模板" close={close}>
          {multiple && (
            <div className="office-formats library-formats" role="group" aria-label="模板格式">
              {formatChoices.map((k) => (
                <button
                  key={k}
                  disabled={pending}
                  aria-pressed={k === kind}
                  onClick={() => void browse(k)}
                >
                  {documents[k].workflow.title}
                </button>
              ))}
            </div>
          )}
          <div className="template-library">
            <div className="template-list">
              <input
                type="file"
                hidden
                accept={documents[kind].templateFormats?.join(',')}
                aria-label="导入模板文件"
                ref={picker}
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (file) void modify(async (lib) => select(await lib.importFile(file)))
                }}
              />
              <button
                className="sub"
                disabled={!library || pending}
                onClick={() => picker.current?.click()}
              >
                导入本机模板
              </button>
              <small>{documents[kind].templateFormats?.join(' / ')} · 导入后保存在本机</small>
              {list.map((item) => (
                <button
                  key={item.id}
                  disabled={pending}
                  aria-pressed={item.id === active?.id}
                  onClick={() => void selectRow(item)}
                >
                  <span>{item.name}</span>
                  <small>
                    {kind === 'word'
                      ? '文档'
                      : item.pages +
                        (kind === 'excel' ? ' 张工作表' : kind === 'html' ? ' 屏' : ' 页')}{' '}
                    {item.id === preferred?.id ? ' · 默认' : ''}
                  </small>
                </button>
              ))}
            </div>
            <section>
              {active && library && (
                <>
                  <PagePreview key={active.id} kind={active.kind} pages={active.pages} bytes={preview} />
                  <label>
                    <input
                      type="radio"
                      name="reuse"
                      checked={active.mode === 'fill'}
                      onChange={() => useMode(active, 'fill')}
                    />
                    {kind === 'excel' ? '沿用原版，填写指定单元格' : '沿用原版，替换指定文字'}
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="reuse"
                      checked={active.mode === 'style'}
                      onChange={() => useMode(active, 'style')}
                    />
                    参考配色字体，重新排版
                  </label>
                  {remembered && <small role="status">{memoryProject ? '已按当前项目偏好预选，可为本次改选。' : '已按本机个人偏好预选，可为本次改选。'}</small>}
                  <small>
                    {active.mode === 'fill'
                      ? note + '请复核样例数据。'
                      : '原文和图片不发送，按新材料排版。'}
                  </small>
                  <div className="template-tools">
                    <button
                      className="link"
                      disabled={pending}
                      onClick={() =>
                        void modify((lib) =>
                          lib.prefer(
                            preferred?.id === active.id && active.mode === preferred.mode
                              ? undefined
                              : active,
                          ),
                        )
                      }
                    >
                      {preferred?.id === active.id && active.mode === preferred.mode
                        ? '取消默认'
                        : '设为默认'}
                    </button>
                    {active.id.length === 36 && (
                      <button
                        className="link"
                        disabled={pending}
                        title="移出列表，保留历史文件的原件"
                        onClick={() =>
                          void modify(async (lib) => {
                            await lib.remove(active)
                            if (active.kind === selected?.kind && active.id === selected?.id)
                              files.chooseTemplate()
                            select(list.find((t) => t.id !== active.id))
                          })
                        }
                      >
                        移出列表
                      </button>
                    )}
                    <button
                      className="primary"
                      disabled={pending}
                      onClick={() => void accept(active)}
                    >
                      使用模板
                    </button>
                  </div>
                </>
              )}
              {pending && <p role="status">正在读取模板…</p>}
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
            </section>
          </div>
        </Dialog>
      )}
    </>
  )
}
