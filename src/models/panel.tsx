import { mediaActions, mediaSkills } from '../creation/media.ts'
import { officeActions, officeSkills, suite } from '../creation/catalog'
import { extension, type FileKind } from '../creation/office'
import { invoke } from '@tauri-apps/api/core'
import { useContext } from 'react'
import { ActiveProject, ProjectSelect } from '../project/ActiveProject'
import { locate } from '../project/locate'
import { createFeed, Live, Reasoning, Formatted } from '../chat/Live'
import { FormFields } from '../FormFields'
import { submitValues, type Values } from '../core/forms'
import { ModelSelect } from './Picker'
import { useEffect, useState } from 'react'
import { Bot, Send, SlidersHorizontal, Text, RotateCcw } from 'lucide-react'
import type { Module, Workspace } from '../compose'
import { useJob } from '../run'
import { WorkspaceLayout } from '../workspace'
import { useModels } from './context'
import { hasKey, protocols } from './services'
import { modelActions } from './transport'
import agent from './agent.json'
import skill from './workflow.json'

function TextPanel({ job, agent }: Workspace) {
  const { manager, manage } = useModels()
  const [feed, stream] = useState(() => createFeed())
  const [prompt, input] = useState('')
  const [values, set] = useState<Values>({})
  const form = agent.form ?? job.form
  let task = prompt,
    issue = ''
  if (form?.fields.length) {
    try {
      const data = submitValues(form, values)
      const inputs = form.fields
        .filter((f) => Object.hasOwn(data, f.key))
        .map((f) => ({ key: f.key, label: f.label, value: data[f.key] }))
      task = [prompt, inputs.length ? JSON.stringify({ inputs }) : ''].filter(Boolean).join('\n')
      if (task.length > 8000) issue = '输入和参数合计超出 8000 字符'
    } catch (e) {
      issue = (e as Error).message
    }
  }
  const [override, pick] = useState('')
  const service = manager.resolve(override || agent.model)
  const {
    run,
    reset,
    cancel,
    result: output,
    states,
    busy,
    error,
  } = useJob<string | { kind: FileKind; bytes: Uint8Array; text: string }>(job)
  const file = output && typeof output !== 'string' ? output : null
  const result = typeof output === 'string' ? output : file?.text
  const [saved, setSaved] = useState('')
  const [saving, save] = useState(false)
  const projects = useContext(ActiveProject)
  const [projectId, pickProject] = useState(projects.current?.id ?? '')
  const project = projects.projects.find((p) => p.id === projectId)
  const lookup = agent.steps?.some((s) => s.kind === 'lookup')
  async function saveFile() {
    if (!file || saving) return
    save(true)
    try {
      const name = await invoke<string | null>('export_office', file.bytes)
      setSaved(name ? '已保存 ' + name : '')
    } catch (e) {
      setSaved(String(e))
    } finally {
      save(false)
    }
  }
  const [attempted, attempt] = useState(false)
  const missingKey = service?.needsKey && !hasKey(service)
  const modelProblem = !service
    ? !override && agent.model === 'default'
      ? '请先设置默认模型。'
      : '指定的模型服务已移除，请重新选择。'
    : missingKey
      ? '当前连接不可用，请选择其他模型或管理连接。'
      : ''
  const engineProblem = !projects.engine ? '请先在聊天中选择执行器。'
    : projects.engineReason ? '当前执行器不可用：' + projects.engineReason + '。请返回聊天重新检测或改选。'
      : ''
  const problem = engineProblem || modelProblem
  useEffect(() => {
    reset()
    attempt(false)
  }, [service, agent, projects.engine, projects.engineReason])
  return (
    <WorkspaceLayout
      job={job}
      states={states}
      title={form?.fields.length ? '任务参数' : '运行选项'}
      tag={agent.steps ? '模型 × ' + agent.steps.filter((s) => s.kind === 'model').length : '单轮'}
      controls={
        <div className="parameters">
          {lookup && (
            <ProjectSelect
              value={projectId}
              onChange={(v) => {
                pickProject(v)
                reset()
              }}
              disabled={busy}
            />
          )}
          {form && (
            <fieldset disabled={busy}>
              <FormFields
                form={form}
                values={values}
                change={(v) => {
                  set(v)
                  reset()
                }}
              />
            </fieldset>
          )}
          {issue && <p className="warning">{issue}</p>}
          <ModelSelect
            value={override}
            inherited={agent.model}
            disabled={busy}
            onChange={(id) => {
              pick(id)
              reset()
            }}
          />
          {service && (
            <dl className="facts">
              <dt>协议</dt>
              <dd>{protocols[service.protocol].label}</dd>
              <dt>模型</dt>
              <dd>{service.model}</dd>
              <dt>发送至</dt>
              <dd>{service.baseUrl + protocols[service.protocol].path}</dd>
            </dl>
          )}

          {service && !missingKey && (
            <button className="link" disabled={busy} onClick={() => manage(override || agent.model)}>
              <SlidersHorizontal />
              管理模型服务
            </button>
          )}
          <details>
            <summary>工作指令</summary>
            <p>{agent.instructions}</p>
          </details>
        </div>
      }
      actions={
        <>
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
          <div className="note">
            {lookup ? '将本地命中的路径、行号和相关代码片段带入后续步骤。' : ''}
            {agent.steps
              ? '本次调用模型 ' +
                agent.steps.filter((s) => s.kind === 'model').length +
                ' 次，可能计费。'
              : '只发送工作指令和本次输入（含表单），服务可能计费。'}
          </div>
          {busy ? (
            <button className="sub" onClick={cancel}>
              停止等待
            </button>
          ) : problem && attempted ? (
            <div role="status">
              <p className="warning">{problem}</p>
              {!engineProblem && (
                <button className="sub" onClick={() => manage(override || agent.model)}>
                  管理模型服务
                </button>
              )}
            </div>
          ) : (
            <button
              className="primary"
              disabled={!task.trim() || !!issue || (!!lookup && !project) || saving}
              onClick={() => {
                if (problem || !projects.engine) {
                  attempt(true)
                  return
                }
                const next = createFeed()
                stream(next)
                setSaved('')
                void run({
                  engine: projects.engine,
                  fields: form ? submitValues(form, values) : {},
                  lookup:
                    lookup && project
                      ? async (query: string, signal: AbortSignal) => {
                          const { places } = await locate(
                            project.path,
                            projects.thread,
                            query.split(/\s+/),
                            signal,
                          )
                          if (!places.length) throw Error('本地项目未命中检索词，未继续发送')
                          return places.map((p) => p.path + ':' + p.line + '\n' + p.context).join('\n')
                        }
                      : undefined,
                  onDelta: next.push,
                  manager,
                  modelRef: override || agent.model,
                  prompt: task,
                  instructions: agent.instructions,
                })
              }}
            >
              <Send />
              {agent.steps ? '运行流程' : '发送给模型'}
            </button>
          )}
        </>
      }
    >
      <section className="card document">
        <header>
          <h3>
            <Text />
            本次输入
          </h3>
          <button
            className="link"
            disabled={busy || !prompt}
            onClick={() => {
              reset()
              input('')
            }}
          >
            <RotateCcw />
            清空
          </button>
        </header>
        <textarea
          aria-label="本次输入"
          disabled={busy}
          maxLength={8000}
          value={prompt}
          onChange={(e) => {
            reset()
            input(e.target.value)
          }}
          placeholder="输入问题，或粘贴需要整理的文字…"
          rows={5}
        />
        <div className="response" aria-live="polite">
          <header>
            <h3>
              <Bot />
              模型回复
            </h3>
            {result && <small>{service?.model}</small>}
          </header>
          {file && (
            <div className="wrap">
              <button className="primary" onClick={() => void saveFile()} disabled={saving}>
                另存为 .{extension[file.kind]}
              </button>
              <span role="status">{saved}</span>
            </div>
          )}
          {busy ? <Live feed={feed} /> : result && <Reasoning trace={feed.trace()} />}
          {busy ? null : result ? (
            <Formatted className="reply" text={result} />
          ) : (
            <p>
              {busy
                ? '正在等待模型回复…'
                : error
                  ? '本次未获得完整回复，输入已保留。'
                  : '发送后在这里查看本次回复。'}
            </p>
          )}
        </div>
      </section>
    </WorkspaceLayout>
  )
}
export const textModule: Module = {
  agents: [{ ...agent, skills: [...agent.skills, ...Object.values(mediaSkills).map(s=>s.id)] }, suite],
  skills: [skill, ...officeSkills, ...Object.values(mediaSkills)],
  registry: { ...modelActions, ...officeActions, ...mediaActions },
  workspaces: { 'prompt→reply': { panel: TextPanel, icon: Bot } },
}
