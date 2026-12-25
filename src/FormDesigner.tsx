import { useState } from 'react'
import { ArrowUp, ArrowDown, Plus, Trash2 } from 'lucide-react'
import { controls, parseForm, type Form, type Field, type Dictionary, type Values } from './core/forms'
import { FormFields, Input } from './FormFields'
import { message } from './run'
import './studio.css'

function fresh(prefix: string, rows: { key: string }[]) {
  let n = 1
  while (rows.some((f) => f.key === prefix + n)) n++
  return prefix + n
}
function Preview({ form }: { form: Form }) {
  const [values, set] = useState<Values>({})
  return (
    <aside className="studio-preview">
      <h4>表单预览</h4>
      {!form.fields.length && <p>添加字段后可在这里试填。</p>}
      <FormFields form={form} values={values} change={set} />
    </aside>
  )
}
export function FormDesigner({
  form,
  base,
  check,
  change,
  json,
  setJson,
}: {
  form: Form
  base: Form
  check: (f: Form) => void
  change: (form: Form) => void
  json?: string
  setJson: (v?: string) => void
}) {
  const [tab, go] = useState('字段')
  const [focus, select] = useState(0)
  const [error, show] = useState('')
  let issue = ''
  try {
    check(parseForm(form))
  } catch (e) {
    issue = message(e)
  }
  const { fields, dictionaries } = form
  const n = base.fields.length
  function edit(i: number, next: Partial<Field>) {
    const item = { ...fields[i], ...next }
    if (item.default === undefined) delete item.default
    if (item.when === undefined) delete item.when
    if (item.type !== 'select') delete item.dictionary
    change({ ...form, fields: fields.map((f, j) => (i === j ? item : f)) })
  }
  function move(i: number, step: number) {
    const list = fields.slice()
    list.splice(i + step, 0, ...list.splice(i, 1))
    select(i + step)
    change({ ...form, fields: list })
  }
  function dictionary(i: number, next: Partial<Dictionary>) {
    change({ ...form, dictionaries: dictionaries.map((d, j) => (i === j ? { ...d, ...next } : d)) })
  }
  function addDict() {
    if (dictionaries.length >= 10) return
    const key = fresh('list', dictionaries)
    change({
      ...form,
      dictionaries: [
        ...dictionaries,
        {
          key,
          name: '选项组 ' + (dictionaries.length + 1),
          options: [{ label: '选项 1', value: 'one' }],
        },
      ],
    })
    go('数据字典')
  }
  const source = json ?? JSON.stringify(form, null, 2)
  return (
    <div className="studio">
      <div className="line">
        <div className="segments">
          {['字段', '数据字典', 'JSON'].map((t) => (
            <button
              key={t}
              disabled={json !== undefined && t !== 'JSON'}
              aria-pressed={t === tab}
              onClick={() => {
                show('')
                go(t)
              }}
            >
              {t}
            </button>
          ))}
        </div>
        {tab === '字段' && (
          <button
            className="sub"
            disabled={fields.length >= 20}
            onClick={() => {
              select(fields.length)
              change({
                ...form,
                fields: [
                  ...fields,
                  { key: fresh('field', fields), label: '字段 ' + (fields.length + 1), type: 'text' },
                ],
              })
            }}
          >
            <Plus />
            添加字段
          </button>
        )}
        {tab === '数据字典' && (
          <button className="sub" disabled={dictionaries.length >= 10} onClick={addDict}>
            <Plus />
            添加字典
          </button>
        )}
      </div>
      {(issue || error) && (
        <p role="alert" className="error">
          {error || issue}
        </p>
      )}
      <div className="studio-body">
        <div>
          {tab === 'JSON' ? (
            <>
              <textarea
                rows={16}
                spellCheck={false}
                aria-label="表单 JSON"
                value={source}
                maxLength={131073}
                onChange={(e) => {
                  show('')
                  setJson(e.target.value)
                }}
              />
              <div className="line">
                <button
                  className="sub"
                  onClick={() => {
                    show('')
                    setJson(undefined)
                  }}
                >
                  还原 JSON
                </button>
                <button
                  className="sub"
                  onClick={() => {
                    try {
                      const next = parseForm(JSON.parse(source))
                      check(next)
                      change(next)
                      show('')
                      setJson(undefined)
                      go('字段')
                      select(0)
                    } catch (e) {
                      show(e instanceof SyntaxError ? '请输入有效的 JSON' : message(e))
                    }
                  }}
                >
                  应用 JSON
                </button>
              </div>
            </>
          ) : tab === '字段' ? (
            <>
              {!fields.length && <p>可添加文本、下拉选择、数字、日期和开关。</p>}
              {fields.map((f, i) => {
                const fixed = i < n
                const other = fields.slice(0, i).find((x) => x.key === f.when?.field)
                return (
                  <section className="studio-block" key={i}>
                    <div className="line">
                      <button
                        className="link"
                        aria-expanded={focus === i}
                        onClick={() => select(focus === i ? -1 : i)}
                      >
                        {i + 1} · {f.label || f.key} · {controls[f.type]}
                      </button>
                      {fixed ? (
                        <small>流程参数</small>
                      ) : (
                        <>
                          <button
                            className="icon"
                            aria-label="上移字段"
                            disabled={i === n}
                            onClick={() => move(i, -1)}
                          >
                            <ArrowUp />
                          </button>
                          <button
                            className="icon"
                            aria-label="下移字段"
                            disabled={i === fields.length - 1}
                            onClick={() => move(i, 1)}
                          >
                            <ArrowDown />
                          </button>
                          <button
                            className="icon"
                            aria-label="删除字段"
                            onClick={() => change({ ...form, fields: fields.filter((_, j) => j !== i) })}
                          >
                            <Trash2 />
                          </button>
                        </>
                      )}
                    </div>
                    {focus === i && (
                      <>
                        {!fixed && (
                          <>
                            <div className="studio-pair">
                              <label>
                                字段名称
                                <input
                                  maxLength={60}
                                  value={f.label}
                                  onChange={(e) => edit(i, { label: e.target.value })}
                                />
                              </label>
                              <label>
                                字段键
                                <input
                                  maxLength={32}
                                  value={f.key}
                                  onChange={(e) => edit(i, { key: e.target.value })}
                                />
                              </label>
                            </div>
                            <div className="studio-pair">
                              <label>
                                控件类型
                                <select
                                  value={f.type}
                                  onChange={(e) =>
                                    edit(i, {
                                      type: e.target.value as Field['type'],
                                      dictionary: dictionaries[base.dictionaries.length]?.key ?? '',
                                      default: undefined,
                                    })
                                  }
                                >
                                  {Object.entries(controls).map(([k, v]) => (
                                    <option key={k} value={k}>
                                      {v}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="check">
                                <input
                                  type="checkbox"
                                  checked={!!f.required}
                                  onChange={(e) => edit(i, { required: e.target.checked })}
                                />
                                必填
                              </label>
                            </div>
                            {f.type === 'select' && (
                              <div className="line">
                                <label>
                                  选项字典
                                  <select
                                    value={f.dictionary ?? ''}
                                    onChange={(e) =>
                                      edit(i, { dictionary: e.target.value, default: undefined })
                                    }
                                  >
                                    <option value="">选择字典</option>
                                    {dictionaries.slice(base.dictionaries.length).map((d, k) => (
                                      <option value={d.key} key={k}>
                                        {d.name}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                                <button
                                  className="link"
                                  disabled={dictionaries.length >= 10}
                                  onClick={addDict}
                                >
                                  新建字典
                                </button>
                              </div>
                            )}
                            {(i > n || f.when) && (
                              <div className="studio-pair">
                                <label>
                                  显示条件
                                  <select
                                    value={f.when?.field ?? ''}
                                    onChange={(e) =>
                                      edit(i, {
                                        when: e.target.value
                                          ? { field: e.target.value, equals: '' }
                                          : undefined,
                                      })
                                    }
                                  >
                                    <option value="">始终显示</option>
                                    {fields.slice(n, i).map((v, j) => (
                                      <option value={v.key} key={j}>
                                        {v.label}
                                      </option>
                                    ))}
                                    {f.when && !other && <option value={f.when.field}>引用失效</option>}
                                  </select>
                                </label>
                                {other && (
                                  <label>
                                    等于
                                    <Input
                                      optional
                                      form={form}
                                      field={other}
                                      value={f.when?.equals}
                                      change={(v) => edit(i, { when: { field: other.key, equals: v } })}
                                    />
                                  </label>
                                )}
                              </div>
                            )}
                          </>
                        )}
                        {(!fixed || base.fields[i].default !== undefined) && (
                          <label>
                            默认值
                            <Input
                              optional
                              form={form}
                              field={f}
                              value={f.default}
                              change={(v) => edit(i, { default: v === '' ? undefined : v })}
                            />
                          </label>
                        )}
                      </>
                    )}
                  </section>
                )
              })}
            </>
          ) : (
            <>
              {!dictionaries.length && <p>定义一组选项，可供多个下拉字段使用。</p>}
              {dictionaries.map((d, i) => (
                <fieldset className="studio-block" key={i} disabled={i < base.dictionaries.length}>
                  <div className="studio-pair">
                    <label>
                      字典名称
                      <input value={d.name} onChange={(e) => dictionary(i, { name: e.target.value })} />
                    </label>
                    <label>
                      字典键
                      <input value={d.key} onChange={(e) => dictionary(i, { key: e.target.value })} />
                    </label>
                  </div>
                  {d.options.map((o, k) => (
                    <div key={k} className="line">
                      {(['label', 'value'] as const).map((prop) => (
                        <label key={prop}>
                          {prop === 'label' ? '选项名称' : '选项值'}
                          <input
                            value={o[prop]}
                            onChange={(e) =>
                              dictionary(i, {
                                options: d.options.map((item, j) =>
                                  j === k ? { ...o, [prop]: e.target.value } : item,
                                ),
                              })
                            }
                          />
                        </label>
                      ))}
                      {i >= base.dictionaries.length && (
                        <button
                          className="icon"
                          aria-label="删除选项"
                          onClick={() => dictionary(i, { options: d.options.filter((_, j) => j !== k) })}
                        >
                          <Trash2 />
                        </button>
                      )}
                    </div>
                  ))}
                  {i >= base.dictionaries.length && (
                    <div className="line">
                      <button
                        className="link"
                        disabled={d.options.length >= 40}
                        onClick={() =>
                          dictionary(i, { options: [...d.options, { label: '', value: '' }] })
                        }
                      >
                        添加选项
                      </button>
                      <button
                        className="link"
                        onClick={() =>
                          change({ ...form, dictionaries: dictionaries.filter((_, j) => i !== j) })
                        }
                      >
                        删除字典
                      </button>
                    </div>
                  )}
                </fieldset>
              ))}
            </>
          )}
        </div>
        {!issue && json === undefined ? (
          <Preview form={form} key={JSON.stringify(form)} />
        ) : (
          <p>校验后可试填预览。</p>
        )}
      </div>
    </div>
  )
}
