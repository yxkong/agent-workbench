import { ActiveProject } from './project/ActiveProject'
import { engines } from './chat/state'
import { useContext, useEffect, useRef, useState } from 'react'
import { Sparkles } from 'lucide-react'
import product from '@product'
import type { Agent } from './core/runtime'
import { candidate, studioTask } from './core/studio'
import { useModels } from './models/context'
import { ModelSelect } from './models/Picker'
import { message, Steps } from './run'

export function Architect({ agent, apply }: { agent: Agent; apply: (a: Agent) => void }) {
  const { manager, manage } = useModels()
  const { engine, engineReason } = useContext(ActiveProject)
  const catalog = product.useCatalog()
  const [model, pick] = useState(agent.model ?? 'default')
  const service = manager.resolve(model)
  const [goal, input] = useState('')
  const [draft, preview] = useState<Agent>()
  const [error, show] = useState('')
  const [pending, wait] = useState(false)
  const token = useRef<AbortController | null>(null)
  function clear() {
    token.current?.abort()
    token.current = null
    wait(false)
    preview(undefined)
    show('')
  }
  useEffect(() => {
    clear()
    return () => token.current?.abort()
  }, [catalog, manager, agent])
  const jobs = catalog.entries.filter(
    (j) => j.form && j.usesModel && service && (catalog.view(j).allowedModel?.(service) ?? true),
  )
  async function generate() {
    if (!service || token.current) return
    if (!engine || engineReason) {
      show(engine ? engines[engine] + ' 不可用：' + engineReason + '。请返回聊天重新检测或更换执行器。' : '请先在聊天中选择执行器。')
      return
    }
    const controller = new AbortController()
    token.current = controller
    wait(true)
    preview(undefined)
    show('')
    try {
      const task = studioTask(goal, jobs)
      const text = await manager.run(
        service.id,
        { ...task, engine },
        controller.signal,
      )
      controller.signal.throwIfAborted()
      const next = candidate(text, agent.id, model, jobs)
      catalog.prepare(next)
      preview(next)
    } catch (e) {
      if (!controller.signal.aborted) show(message(e))
    } finally {
      if (token.current === controller) {
        token.current = null
        wait(false)
      }
    }
  }
  return (
    <section className="architect">
      <ModelSelect
        label="模型"
        value={model}
        onChange={(id) => {
          clear()
          pick(id)
        }}
        disabled={pending}
      />
      <label>
        希望智能体完成什么？
        <textarea
          placeholder="例如，做一个周报助手，可选汇报对象、周期和关注重点。"
          rows={3}
          value={goal}
          disabled={pending}
          maxLength={2000}
          onChange={(e) => {
            clear()
            input(e.target.value)
          }}
        />
      </label>
      <p>
        {service
          ? '仅发送本次需求和可用流程定义至 ' + service.model + ' · ' + service.baseUrl
          : '需要模型时可在下方连接，也可以在「执行步骤」中手动编排。'}
      </p>
      {!service && (
        <button className="link" onClick={() => manage()}>
          配置模型服务
        </button>
      )}
      {pending ? (
        <button className="sub" onClick={clear}>
          停止生成
        </button>
      ) : (
        <button className="sub" disabled={!goal.trim() || !jobs.length} onClick={() => void generate()}>
          <Sparkles />
          生成编排草稿
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {draft && jobs.some((j) => j.id === draft.workflow) && (
        <div className="studio-block">
          <h3>{draft.name}</h3>
          <p>{draft.description}</p>
          <Steps job={catalog.prepare(draft).job} />
          <p>表单字段 · {draft.form?.fields.map((f) => f.label).join('、') || '无'}</p>
          <p>{draft.instructions}</p>
          <button className="sub" onClick={() => apply(draft)}>
            采用草稿并编辑
          </button>
        </div>
      )}
    </section>
  )
}
