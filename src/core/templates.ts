import {validateSequence} from './sequence.ts'
import { parseForm } from './forms.ts'
import { isAgent } from './custom.ts'
import type { Agent, Skill } from './runtime.ts'

// Transfer declarations only. Never transport a credential, service identifier or action body.
export function exportTemplate(a: Agent, skills: Skill[]) {
  validateSequence(a)
  const { name, description, workflow, instructions } = a
  const required = a.skills.map((id) => {
    const found = skills.find((s) => s.id === id)
    if (!found) throw Error('缺少依赖技能 · ' + id)
    return { id, version: found.version }
  })
  const form =
    a.form ??
    skills.find((s) => s.id === workflow.split('/')[0])?.workflows[workflow.split('/')[1]]?.form
  return JSON.stringify(
    {
      version: a.steps ? 3 : form ? 2 : 1,
      ...(a.steps?{steps:a.steps}:{}),
      ...(form ? { form: parseForm(form) } : {}),
      name,
      description,
      workflow,
      instructions,
      required,
      model: a.model ? 'default' : null,
    },
    null,
    2,
  )
}
export function importTemplate(text: string, skills: Skill[]): Agent {
  if (text.length > 131072) throw Error('模板过大')
  const data = JSON.parse(text)
  if (
    ![1, 2,3].includes(data?.version) ||
    (data.version===3?!Array.isArray(data.steps):'steps' in data) ||
    (data.version === 1 && 'form' in data) ||
    !Array.isArray(data.required) ||
    ![null, 'default'].includes(data.model)
  )
    throw Error('不支持的智能体模板')
  const ids = data.required.map((dep: { id: string; version: string }) => {
    if (!skills.some((s) => s.id === dep?.id && s.version === dep?.version))
      throw Error('请先安装模板所需的同版本技能')
    return dep.id
  })
  const { name, description, workflow, instructions, model } = data
  const candidate = {
    id: 'local-' + crypto.randomUUID(),
    name,
    description,
    workflow,
    instructions,
    model,
    skills: ids,
    ...(data.version >= 2 ? { form: parseForm(data.form) } : {}),
    ...(data.version===3?{steps:data.steps}:{}),
  }
  if (!isAgent(candidate)) throw Error('请检查智能体模板内容')
  return candidate
}
