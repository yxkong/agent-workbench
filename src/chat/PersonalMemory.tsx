import { useEffect, useRef, useState } from 'react'
import { Dialog } from '../Dialog'
import { nativeMemory, type TemplatePreference } from '../core/nativeMemory'
import type { FileKind } from '../creation/office'

const formatLabels = { ppt: '演示文稿', word: 'Word 文档', excel: 'Excel 工作簿', html: 'HTML 网页' } as const

export function PersonalMemory({ close, returnFocusTo, proposed, proposedFormat, project, projectPreferred, paused, pause }: {
  close: () => void; returnFocusTo?: HTMLElement; proposed?: boolean; proposedFormat?: FileKind; project?: { path: string; name: string }; projectPreferred?: boolean
  paused: boolean; pause: (paused:boolean)=>void
}) {
  const [format, setFormat] = useState<FileKind>(proposedFormat ?? 'ppt')
  const [localScope, setScope] = useState(projectPreferred && project ? 'project' : 'personal')
  return <Dialog title="本机记忆" close={close} returnFocusTo={returnFocusTo}>
    <div className="modal-body overview">
      <label><input type="checkbox" checked={paused} onChange={(event)=>pause(event.currentTarget.checked)} />暂停此聊天使用记忆</label>
      <small>暂停后不预选模板用法，也不沿用其他回合的复核结论。原任务与其回执仍可打开。</small>
      {project && <label>偏好作用范围<select value={localScope} onChange={(event)=>setScope(event.target.value)}>
        <option value="personal">本机个人</option>
        <option value="project">当前项目 · {project.name}</option>
      </select></label>}
      <label>偏好适用的内容<select value={format} onChange={(event) => setFormat(event.target.value as FileKind)}>
        {Object.entries(formatLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
    </div>
    <TemplateMemory key={localScope+':'+format} format={format} close={close}
      projectPath={localScope === 'project' ? project?.path : undefined}
      proposed={format === proposedFormat && (localScope === 'project') === !!projectPreferred ? proposed : undefined} />
  </Dialog>
}

function TemplateMemory({ close, format, proposed, projectPath }: { close: () => void; format: FileKind; proposed?: boolean; projectPath?: string }) {
  const [source, setSource] = useState<TemplatePreference | null>()
  const [choice, setChoice] = useState<boolean>()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const intent = useRef('')
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    let listening = true
    void nativeMemory('memoryTemplateRead', { format, ...(projectPath ? { projectPath } : {}) }).then((answer) => {
      if (!listening) return
      if (!answer.ok) return setProblem(answer.message)
      setSource(answer.value)
      setChoice(proposed ?? answer.value?.reuseLayout)
    }).catch(() => { if (listening) setProblem('无法读取本机偏好，没有改动。') })
    return () => { listening = false; alive.current = false }
  }, [proposed, format, projectPath])
  async function save() {
    if (busy || source === undefined || choice === undefined) return
    setBusy(true)
    setProblem('')
    setNotice('')
    if (!intent.current) intent.current = crypto.randomUUID()
    try {
      const result = await nativeMemory('memoryTemplateSave', {
        format, ...(projectPath ? { projectPath } : {}), intent: intent.current, approved: true, reuseLayout: choice,
        ...(source ? { id: source.id, revision: source.revision } : {}),
      })
      if (!alive.current) return
      if (!result.ok) return setProblem(result.message)
      setSource(result.value)
      setNotice(projectPath ? '已保存，只用于当前项目。' : format === 'ppt' ? '已保存，只用于本机演示文稿模板。' : '已保存，只用于本机' + formatLabels[format] + '模板。')
      intent.current = ''
    } catch {
      if (alive.current) setProblem('没有收到保存回执。可重试同一次保存，或重新打开查看。')
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  async function withdraw() {
    if (!source || busy) return
    setBusy(true)
    setProblem('')
    setNotice('')
    try {
      const result = await nativeMemory('memoryTemplateDelete', { format, ...(projectPath ? { projectPath } : {}), id: source.id, revision: source.revision })
      if (!alive.current) return
      if (!result.ok) return setProblem(result.message)
      setSource(null)
      setChoice(undefined)
      intent.current = ''
      setNotice('已撤回。以后不再按这条偏好预选，已有成品不变。')
    } catch {
      if (alive.current) setProblem('没有收到撤回回执。请重新打开核对。')
    } finally {
      if (alive.current) setBusy(false)
    }
  }
  return (
    <>
      <div className="modal-body overview">
        {proposed !== undefined && <p>从当前草稿识别到一条偏好。只有确认保存才会生效，草稿未发送。</p>}
        <p>这里只保存你明确确认的个人偏好，不保存聊天内容，也不授权模型读取或外发资料。需要恢复每次手动选择时，撤回已保存的偏好。</p>
        {source === undefined && !problem ? <p role="status">正在读取本机偏好…</p> : (
          <label>
            选择{formatLabels[format]}模板时
            <select value={choice === undefined ? '' : String(choice)} disabled={source === undefined || busy} onChange={(event) => {
              const value = event.currentTarget.value
              setChoice(value === '' ? undefined : value === 'true')
              setNotice('')
              // Retain the nonce on a lost receipt until the original save is reconciled.
            }}>
              <option value="">请选择偏好</option>
              <option value="true">{format === 'ppt' ? '默认保留模板母版' : '默认沿用模板原版'}</option>
              <option value="false">默认只参考配色和字体</option>
            </select>
          </label>
        )}
        {source && <small>来源：{source.provenance} · 范围：{source.scope === 'project' ? '当前项目' : '本机个人'}</small>}
        {problem && <p role="alert">{problem}</p>}
        {notice && <p role="status">{notice}</p>}
      </div>
      <footer className="modal-foot">
        {source && <button className="sub" disabled={busy} onClick={() => void withdraw()}>撤回偏好</button>}
        <button className="sub" onClick={close}>关闭</button>
        <button className="primary" disabled={busy || source === undefined || choice === undefined || choice === source?.reuseLayout}
          onClick={() => void save()}>确认保存偏好</button>
      </footer>
    </>
  )
}
