import { useRef } from 'react'
import { ArrowUp, ArrowDown, Trash2, Plus } from 'lucide-react'
import { baseStage, documentType, kinds, type Kind, type Stage } from './core/sequence'
import type { Form } from './core/forms'

export function SequenceEditor({
  steps,
  form,
  change,
}: {
  steps: Stage[]
  form?: Form
  change: (v: Stage[]) => void
}) {
  const inputs = useRef<(HTMLTextAreaElement | null)[]>([])
  function swap(i: number, j: number) {
    const next = steps.slice()
    ;[next[i], next[j]] = [next[j], next[i]]
    change(next)
  }
  return (
    <div className="studio sequence">
      <p>
        第一步接收原始输入，后续步骤接收上一步的结果。共调用模型{' '}
        {steps.filter((s) => s.kind === 'model').length} 次。
      </p>
      {steps.map((s, i) => {
        const update = (patch: Partial<Stage>) =>
          change(steps.map((old, n) => (i === n ? { ...old, ...patch } : old)))
        return (
          <section className="studio-block" key={i}>
            <div className="stage-head">
              <strong aria-label={'第 ' + (i + 1) + ' 步'}>{i + 1}</strong>
              <label>
                <span>步骤类型</span>
                <select
                  value={s.kind}
                  onChange={(e) => {
                    const kind = e.target.value as Kind
                    update({
                      kind,
                      label: kinds[kind],
                      instruction: documentType(kind)
                        ? ''
                        : kind === 'template'
                          ? i
                            ? '{{previous}}'
                            : '{{input}}'
                          : kind === 'lookup'
                            ? ''
                            : baseStage().instruction,
                    })
                  }}
                >
                  {(Object.keys(kinds) as Kind[]).map((k) => (
                    <option key={k} value={k}>
                      {kinds[k]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>步骤名称</span>
                <input
                  maxLength={40}
                  value={s.label}
                  onChange={(e) => update({ label: e.target.value })}
                />
              </label>
              <div className="stage-actions">
                <button className="mini" title="上移步骤" disabled={!i} onClick={() => swap(i, i - 1)}>
                  <ArrowUp />
                </button>
                <button
                  className="mini"
                  title="下移步骤"
                  disabled={i === steps.length - 1}
                  onClick={() => swap(i, i + 1)}
                >
                  <ArrowDown />
                </button>
                <button
                  className="mini"
                  title="删除步骤"
                  disabled={steps.length === 1}
                  onClick={() => change(steps.filter((_, n) => i !== n))}
                >
                  <Trash2 />
                </button>
              </div>
            </div>
            {!documentType(s.kind) && (
              <>
                <label>
                  {s.kind === 'template'
                    ? '文本模板'
                    : s.kind === 'lookup'
                      ? '搜索词（空格分隔）'
                      : '步骤指令'}
                  <textarea
                    ref={(el) => {
                      inputs.current[i] = el
                    }}
                    rows={2}
                    maxLength={1000}
                    value={s.instruction}
                    onChange={(e) => update({ instruction: e.target.value })}
                  />
                </label>
                <div className="stage-vars">
                  <span>插入变量</span>
                  {i === 0 && s.instruction.includes('{{previous}}') && (
                    <span>首步中的上一步结果等同于原始输入</span>
                  )}
                  {[
                    ['input', '原始输入'],
                    ...(i ? [['previous', '上一步结果']] : []),
                    ...(form?.fields.map((f) => [f.key, f.label]) ?? []),
                  ].map(([key, name]) => {
                    const token = '{{' + key + '}}'
                    const used =
                      s.instruction.includes(token) ||
                      (!i && key === 'input' && s.instruction.includes('{{previous}}'))
                    return (
                      <button
                        type="button"
                        className="link"
                        key={key}
                        disabled={used || s.instruction.length + token.length > 1000}
                        title={used ? '已插入，可在指令中编辑' : token}
                        onClick={() => {
                          const field = inputs.current[i]
                          if (!field) return
                          const start =
                            field.selectionStart || field.selectionEnd
                              ? field.selectionStart
                              : s.instruction.length
                          const end = field.selectionEnd || start
                          const pad = start > 0 && !/\s$/.test(s.instruction.slice(0, start)) ? ' ' : ''
                          const value =
                            s.instruction.slice(0, start) + pad + token + s.instruction.slice(end)
                          if (value.length > 1000) return
                          update({ instruction: value })
                          requestAnimationFrame(() => {
                            field.focus()
                            field.setSelectionRange(
                              start + pad.length + token.length,
                              start + pad.length + token.length,
                            )
                          })
                        }}
                      >
                        {used ? '已插入 ' : '＋ '}
                        {name}
                      </button>
                    )
                  })}
                </div>
              </>
            )}
          </section>
        )
      })}
      <button
        className="sub"
        disabled={steps.length >= 8}
        onClick={() => change([...steps, baseStage()])}
      >
        <Plus />
        添加步骤
      </button>
    </div>
  )
}
