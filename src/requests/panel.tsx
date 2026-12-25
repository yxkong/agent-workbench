import { useState } from 'react'
import { ListFilter, Search, FileJson, ShieldCheck } from 'lucide-react'
import type { Module, Workspace } from '../compose'
import { WorkspaceLayout } from '../workspace'
import { useJob } from '../run'
import agent from './agent.json'
import skill from './workflow.json'
import { type Format, type Field, type Report, keys, requestRegistry, maxRows, maxKiB } from './records'
import './panel.css'

function Logs({ job, formats }: { formats: readonly Format[] } & Workspace) {
  const [format, change] = useState(formats[0])
  const [field, setField] = useState<Field>('requestId')
  const [id, setId] = useState('')
  const [text, setText] = useState('')
  const { run, reset, busy, error, result, states } = useJob<Report>(job)
  const example = JSON.stringify(format.example, null, 2)
  function clear() {
    reset()
    setId('')
    setText('')
  }
  return (
    <WorkspaceLayout
      className="request"
      job={job}
      states={states}
      title="查询条件"
      tag="只读"
      controls={
        <form
          className="parameters"
          id="query"
          onSubmit={(e) => {
            e.preventDefault()
            if (!busy && text.trim() && id.trim()) void run({ format: format.id, field, id, text })
          }}
        >
          <label>
            记录格式
            <select
              value={format.id}
              onChange={(e) => {
                const item = formats.find((f) => f.id === e.target.value)
                if (item) {
                  clear()
                  change(item)
                }
              }}
            >
              {formats.map((f) => (
                <option value={f.id} key={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            查询字段
            <select
              value={field}
              onChange={(e) => {
                reset()
                setField(e.target.value as Field)
              }}
            >
              {Object.entries(keys).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            完整{keys[field]}
            <input
              value={id}
              spellCheck={false}
              autoComplete="off"
              maxLength={200}
              placeholder="保留前导零，按原值匹配"
              onChange={(e) => {
                reset()
                setId(e.target.value)
              }}
            />
          </label>
          <p>只在当前页按所选字段精确匹配。</p>
        </form>
      }
      actions={
        <>
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
          <div className="note privacy">
            <ShieldCheck />
            不会上传或保存日志，离开即清空。
          </div>
          <button className="primary" form="query" disabled={busy || !id.trim() || !text.trim()}>
            <Search />
            查找记录
          </button>
        </>
      }
    >
      <section className="card document">
        <header>
          <h3>
            <FileJson />
            脱敏记录
          </h3>
          <div className="line">
            <button className="link" onClick={clear}>
              清空
            </button>
            <button
              className="sub"
              disabled={!!text || !!id}
              onClick={() => {
                reset()
                setField('requestId')
                setId('0012')
                setText(example)
              }}
            >
              填入示例
            </button>
          </div>
        </header>
        <textarea
          aria-label="脱敏记录"
          rows={7}
          value={text}
          spellCheck={false}
          onChange={(e) => {
            reset()
            setText(e.target.value)
          }}
          placeholder={example}
        />
        <p>
          最多 {maxRows} 条、{maxKiB} KiB。请先移除密钥、个人信息和请求正文。
        </p>
        <div className="response" aria-live="polite">
          <header>
            <h3>
              <ListFilter />
              本页结果
            </h3>
            <small>{format.name}</small>
          </header>
          {result ? (
            <>
              <h2>
                {!result.total
                  ? '本页为空'
                  : result.missing === result.total
                    ? '本页缺少所选字段'
                    : '匹配 ' + result.rows.length + ' / ' + (result.total - result.missing) + ' 条'}
              </h2>
              {!!result.missing && (
                <p className="warning">
                  共有 {result.total} 条，{result.missing} 条缺少{keys[field]}，未纳入匹配。
                </p>
              )}
              {result.rows.map((r, i) => (
                <div className="record" key={i}>
                  <b>{new Date(r.occurredAtMs).toLocaleString()}</b>
                  <span>类型码 {r.typeCode ?? '未知'}</span>
                </div>
              ))}
              <p>结果仅覆盖所提供的一页。未命中时请核对查询字段、时间和分页。</p>
            </>
          ) : (
            <p>
              {error
                ? '查询失败，请检查输入后重试。'
                : '粘贴记录或填入示例，结果按发生时间从新到旧排列。'}
            </p>
          )}
        </div>
      </section>
    </WorkspaceLayout>
  )
}
export function requestModule(formats: readonly Format[]): Module {
  return {
    agents: [agent],
    skills: [skill],
    registry: requestRegistry(formats),
    workspaces: {
      'log-page→report': { panel: (props) => <Logs {...props} formats={formats} />, icon: ListFilter },
    },
  }
}
