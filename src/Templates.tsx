import { useState } from 'react'
import { Dialog } from './Dialog'
import { exportTemplate, importTemplate } from './core/templates'
import { message } from './run'
import type { Agent, Skill } from './core/runtime'

type Action = { mode: 'import' } | { mode: 'delete' | 'export'; agent: Agent }
type Props = {
  action: Action
  close: () => void
  preview: (a: Agent) => void
  remove: (a: Agent) => void
  skills: Skill[]
}
export function Templates({ action, close, preview, remove, skills }: Props) {
  const [text, update] = useState(() =>
    action.mode === 'export' ? exportTemplate(action.agent, skills) : '',
  )
  const [error, fail] = useState('')
  const [copied, set] = useState(false)
  async function apply() {
    try {
      if (action.mode === 'export') {
        await navigator.clipboard.writeText(text)
        set(true)
        return
      }
      if (action.mode === 'import') preview(importTemplate(text, skills))
      else remove(action.agent)
      close()
    } catch (e) {
      fail(e instanceof SyntaxError ? '请输入有效的 JSON 模板' : message(e))
    }
  }
  return (
    <Dialog
      title={
        action.mode === 'delete' ? '删除智能体' : action.mode === 'export' ? '导出模板' : '导入模板'
      }
      close={close}
    >
      <section className="modal-body">
        {action.mode === 'delete' ? (
          <p>确认删除「{action.agent.name}」？历史消息保留，关联会话须重新选择智能体。</p>
        ) : (
          <>
            <p>
              模板包含工作指令、表单默认值和技能版本。请核对指令中的敏感信息。导入后需要模型的流程会跟随当前默认模型，可在保存前改选。
            </p>
            <textarea
              aria-label="智能体模板"
              rows={10}
              value={text}
              readOnly={action.mode === 'export'}
              maxLength={131073}
              onChange={(e) => {
                update(e.target.value)
                fail('')
              }}
            />
          </>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </section>
      <footer className="modal-foot">
        <button className="sub" onClick={close}>
          取消
        </button>
        <button
          className="primary"
          disabled={action.mode === 'import' && !text.trim()}
          onClick={() => void apply()}
        >
          {action.mode === 'export'
            ? copied
              ? '已复制'
              : '复制模板'
            : action.mode === 'import'
              ? '预览并编辑'
              : '确认删除'}
        </button>
      </footer>
    </Dialog>
  )
}
export type TemplateAction = Action
