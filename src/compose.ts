import { sequence } from './core/sequence.ts'
import type { ComponentType } from 'react'
import type { LucideIcon } from 'lucide-react'
import { createCatalog, type Agent, type Registry, type Skill, type Job } from './core/runtime.ts'
import { parseForm, type Form } from './core/forms.ts'
import { isAgent } from './core/custom.ts'
import { validateProfile, type Profile } from './core/profile.ts'

export type Workspace = { job: Job; agent: Agent }
export type Module = {
  agents: Agent[]
  skills: Skill[]
  registry: Registry
  workspaces: Record<
    string,
    {
      panel: ComponentType<Workspace>
      icon: LucideIcon
      scopeLabel?: string
      quickStart?: string
      checkForm?: (form: Form) => void
      allowedModel?: (service: import('./models/services').Service) => boolean
    }
  >

}
function combine<T>(parts: Record<string, T>[], label: string) {
  const out: Record<string, T> = Object.create(null)
  for (const part of parts) {
    for (const [name, value] of Object.entries(part)) {
      if (Object.hasOwn(out, name)) throw Error(label + '重复 · ' + name)
      out[name] = value
    }
  }
  return out
}
export function compose(profile: Profile, mark: string, modules: Module[]) {
  validateProfile(profile)
  const agents = modules.flatMap((m) => m.agents)
  const skills = modules.flatMap((m) => m.skills)

  const registry = combine(
    modules.map((m) => m.registry),
    '能力',
  )
  const views = combine(
    modules.map((m) => m.workspaces),
    '界面',
  )
  // A module can call another skill through a declared subflow, never borrow its private actions.
  for (const mod of modules) {
    for (const skill of mod.skills) {
      for (const flow of Object.values(skill.workflows)) {
        for (const step of flow.steps) {
          if ('action' in step && !Object.hasOwn(mod.registry, step.action))
            throw Error('模块未注册动作 · ' + skill.id + ' / ' + step.action)
        }
      }
    }
  }
  const catalog = createCatalog(skills, registry)
  function view(job: Job) {
    const result = views[job.input + '→' + job.output]
    if (!result) throw Error('流程缺少界面 · ' + job.id)
    return result
  }
  function prepare(agent: Agent) {
    const job = sequence(catalog.resolve(agent),agent,registry)
    const panel = view(job)
    if (agent.form && !job.form) throw Error('当前流程不接受自定义表单')
    if (job.form) {const form=parseForm(agent.form ?? job.form);panel.checkForm?.(form)}
    return { job, ...panel }
  }
  if (agents.some((a) => !isAgent(a) || a.id.startsWith('local-'))) throw Error('内置智能体定义无效')
  if (
    !agents.length ||
    new Set(agents.map((a) => a.id)).size !== agents.length ||
    new Set(agents.map((a) => a.name.trim())).size !== agents.length
  )
    throw Error('产品智能体清单无效')
  catalog.entries.forEach(view)
  const shortcuts = new Map<string, { agent: Agent; label: string }>()
  for (const agent of agents) {
    const { job, quickStart } = prepare(agent)
    if (!quickStart) continue
    if (shortcuts.has(job.skillId)) throw Error('技能快捷入口冲突 · ' + job.skillId)
    shortcuts.set(job.skillId, { agent, label: quickStart })
  }
  return {
    ...profile,
    mark,
    agents,
    skills,
    shortcuts,

    prepare,
    view,
    choices: catalog.choices,
    entries: catalog.entries,
  }
}
