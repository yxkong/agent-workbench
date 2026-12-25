import { assess, failure, type Assessment, type Check } from './assessment.ts'
import { parseForm, type Form } from './forms.ts'
export type Node = { action: string; label: string } | { call: string }
export type Workflow = { form?: unknown; title: string; entry: boolean; steps: Node[] }
export type Skill = {
  id: string
  version: string
  title: string
  category?: string
  workflows: Record<string, Workflow>
}
export type Agent = {
  steps?: import('./sequence.ts').Stage[]
  id: string
  name: string
  description: string
  model: string | null
  skills: string[]
  workflow: string
  instructions: string
  form?: Form
}
export type Capability = {
  requiredChecks?: readonly string[]
  verify?: (input: unknown, output: unknown, signal: AbortSignal) => Promise<Check[]>
  usesModel?: boolean
  input: string
  output: string
  execute: (data: unknown, signal: AbortSignal) => Promise<unknown>
}
export type Registry = Record<string, Capability>
export type Event = {
  assessment?: Assessment
  index: number
  state: 'running' | 'done' | 'failed' | 'cancelled'
}
type Step = { action: string; label: string }
export type Job = {
  form?: Form
  usesModel: boolean
  id: string
  title: string
  entry: boolean
  skillId: string
  required: readonly string[]
  steps: readonly Step[]
  input: string
  output: string
  run: (data: unknown, signal: AbortSignal, emit: (event: Event) => void) => Promise<unknown>
}
export function isModelRef(value: unknown) {
  return value === 'default' || (typeof value === 'string' && /^model-[0-9a-f-]{36}$/.test(value))
}
const key = /^[a-z][a-z0-9-]*$/
const typeName = /^[a-z][a-z0-9.-]*$/
function nonempty(s: unknown) {
  return typeof s === 'string' && !!s.trim()
}

function compile(id: string, root: Workflow, skills: Map<string, Skill>, registry: Registry): Job {
  const required = new Set<string>()
  const stack = new Set<string>()
  const steps: Step[] = []
  const actions: Capability[] = []
  function expand(path: string) {
    const [skillId, entry, ...extra] = path.split('/')
    if (!key.test(skillId) || !entry || !key.test(entry) || extra.length)
      throw Error('流程引用无效 · ' + path)
    if (stack.has(path) || stack.size >= 8) throw Error('流程嵌套过深或存在循环 · ' + path)
    const skill = skills.get(skillId)
    if (!skill || !Object.hasOwn(skill.workflows, entry)) throw Error('缺少依赖 · ' + path)
    const flow = skill.workflows[entry]
    if (
      !flow ||
      typeof flow.entry !== 'boolean' ||
      !nonempty(flow.title) ||
      !Array.isArray(flow.steps) ||
      !flow.steps.length
    )
      throw Error('流程缺少步骤或定义无效 · ' + path)
    required.add(skillId)
    stack.add(path)
    for (const node of flow.steps) {
      if (!node || typeof node !== 'object') throw Error('步骤无效 · ' + path)
      if ('call' in node) {
        if (Object.keys(node).length !== 1 || typeof node.call !== 'string')
          throw Error('调用格式无效 · ' + path)
        expand(node.call)
        continue
      }
      if (
        Object.keys(node).length !== 2 ||
        typeof node.action !== 'string' ||
        !typeName.test(node.action) ||
        !nonempty(node.label) ||
        !Object.hasOwn(registry, node.action)
      )
        throw Error('缺少依赖或动作定义无效 · ' + path)
      const action = registry[node.action]
      if (action.requiredChecks && (!action.verify ||
        !action.requiredChecks.length ||
        action.requiredChecks.some(id => !/^[a-z][a-z0-9_.-]{1,63}$/.test(id)) ||
        new Set(action.requiredChecks).size !== action.requiredChecks.length))
        throw Error('必检合同无效 · ' + path)
      if (actions.length && actions.at(-1)!.output !== action.input)
        throw Error('步骤类型不匹配 · ' + node.label)
      steps.push({ action: node.action, label: node.label })
      actions.push(action)
      if (steps.length > 32) throw Error('流程步骤过多 · ' + path)
    }
    stack.delete(path)
  }
  expand(id)
  return {
    id,
    title: root.title,
    ...(root.form !== undefined ? { form: parseForm(root.form) } : {}),
    usesModel: actions.some((a) => a.usesModel),
    entry: root.entry,
    skillId: id.split('/')[0],
    required: [...required],
    steps,
    input: actions[0].input,
    output: actions.at(-1)!.output,
    async run(data, signal, emit) {
      let value = data
      for (const [index, action] of actions.entries()) {
        let report: { assessment?: Assessment } = {}
        try {
          signal.throwIfAborted()
          emit({ index, state: 'running' })
          signal.throwIfAborted()
          const input = value
          value = await action.execute(input, signal)
          signal.throwIfAborted()
          if (action.verify) {
            const checks = await action.verify(input, value, signal)
            signal.throwIfAborted()
            const required = action.requiredChecks ?? []
            const assessment = assess(checks, required)
            report = { assessment }
            if (assessment.outcome === 'failed') throw Error(failure(assessment))
            const unchecked = assessment.checks.filter(c => c.id !== undefined && required.includes(c.id) && c.status !== 'passed')
            if (unchecked.length) throw Error('必检未通过核验，未继续执行：' + unchecked.map(c => c.name).join('、'))
          }
          signal.throwIfAborted()
          emit({ index, state: 'done', ...report })
        } catch (error) {
          emit({ index, state: signal.aborted ? 'cancelled' : 'failed', ...report })
          throw error
        }
      }
      return value
    },
  }
}

// Compile the whole static catalog once. The UI and dispatcher check the same plan.
export function createCatalog(skills: Skill[], registry: Registry) {
  const byId = new Map<string, Skill>()
  for (const skill of skills) {
    if (byId.has(skill.id)) throw Error('技能标识冲突 · ' + skill.id)
    if (
      !key.test(skill.id) ||
      !nonempty(skill.title) ||
      !/^\d+\.\d+\.\d+$/.test(skill.version) ||
      !Object.keys(skill.workflows).length
    )
      throw Error('技能定义无效 · ' + skill.id)
    byId.set(skill.id, skill)
  }
  for (const [name, action] of Object.entries(registry)) {
    if (
      !typeName.test(name) ||
      !nonempty(action.input) ||
      !typeName.test(action.input) ||
      !nonempty(action.output) ||
      !typeName.test(action.output) ||
      (action.verify !== undefined && typeof action.verify !== 'function') ||
      typeof action.execute !== 'function'
    )
      throw Error('能力定义无效 · ' + name)
  }
  const jobs = new Map<string, Job>()
  for (const skill of skills) {
    for (const [entry, def] of Object.entries(skill.workflows)) {
      const id = skill.id + '/' + entry
      jobs.set(id, compile(id, def, byId, registry))
    }
  }
  function missing(job: Job, ids: string[]) {
    return job.required.filter((id) => !ids.includes(id)).map((id) => byId.get(id)!.title)
  }
  const entries = [...jobs.values()].filter((job) => job.entry)
  function choices(ids: string[]) {
    return entries
      .filter((job) => ids.includes(job.skillId))
      .map((job) => ({
        id: job.id,
        name: job.title,
        usesModel: job.usesModel,
        missing: missing(job, ids),
      }))
  }
  function resolve(agent: Pick<Agent, 'model' | 'skills' | 'workflow'>) {
    if (new Set(agent.skills).size !== agent.skills.length) throw Error('依赖技能重复')
    for (const id of agent.skills) if (!byId.has(id)) throw Error('缺少技能 · ' + id)
    const job = jobs.get(agent.workflow)
    if (!job) throw Error('请选择有效的主流程')
    if (!job.entry) throw Error('该步骤仅供流程调用')
    if (job.usesModel ? !isModelRef(agent.model) : agent.model !== null)
      throw Error(job.usesModel ? '请选择默认模型或指定服务' : '本机流程不使用模型')
    const absent = missing(job, agent.skills)
    if (absent.length) throw Error('请先勾选依赖技能 · ' + absent.join('、'))
    return job
  }
  function subflow(id: string, dependencies: string[]) {
    const job = jobs.get(id)
    if (!job || job.entry || job.usesModel || missing(job, dependencies).length)
      throw Error('当前步骤缺少可用的本地子流程')
    return job
  }
  return { entries, choices, resolve, subflow }
}
