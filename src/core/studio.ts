import { fileKinds } from '../creation/office.ts'
import { dependencies, validateSteps } from './sequence.ts'
import { closed, parseForm, parseReply, type Form } from './forms.ts'
import { isCustom } from './custom.ts'
import type { Agent, Job } from './runtime.ts'

export function requiresPanel(a: Agent) {
  return (
    !!a.steps?.some((s) => s.kind === 'lookup') ||
    !!a.form?.fields.length ||
    (a.workflow !== 'text-reply/answer' && !a.workflow.startsWith('project/'))
  )
}
export function upgrade(a: Agent, entries: Job[]) {
  const job = entries.find((j) => j.id === a.workflow)
  return a.model === null && job?.usesModel && job.form?.fields.length ? { ...a, model: 'default' } : a
}
export function studioTask(goal: string, jobs: Job[]) {
  if (!goal.trim() || !jobs.length) throw Error('请填写目标并选择有权使用的模型')
  return {
    instructions:
      '你是智能体编排助手。仅返回一个 JSON 对象，不要代码围栏。选择清单内最合适的 workflow 标识。产出可直接使用的工作指令和简体中文字段，无需用户补充参数时省略 form。仅 text-reply/answer 允许自建 steps 步骤数组，kind 可选 model、template、lookup、' + fileKinds.join('、') + '。至少一个 model，文件仅末步且 instruction 留空。不能增加脚本、密钥、地址或查询权限。字段仅用于补充用户输入，已有固定参数不得重复。若没有匹配的流程，返回空对象。',
    prompt: JSON.stringify({
      goal,
      workflows: jobs.map((j) => ({
        id: j.id,
        title: j.title,
        existing: j.form?.fields.map((f) => f.key),
      })),
      format: {
        name: '短名称，最多32字',
        description: '用途，最多100字',
        instructions: '具体工作指令，最多2000字',
        workflow: '从 workflows 选择 id',
        steps: [{ kind: 'model', label: '提炼要点', instruction: '从输入中提取可核实的要点' }],
        form: {
          version: 1,
          fields: [
            {
              key: 'audience',
              label: '读者',
              type: 'select',
              dictionary: 'readers',
              required: true,
              default: 'team',
            },
          ],
          dictionaries: [{ key: 'readers', name: '受众', options: [{ value: 'team', label: '团队' }] }],
        },
      },
      rules:
        'format 是示例。多步目标请设计实际步骤。steps 仅用于 text-reply/answer，其他流程省略此键。最多8步，至少一步 model。model 用上一步结果作输入，template 用 {{previous}}、{{input}} 或 {{字段键}} 整理文本，lookup 用明确关键词查项目，只在用户要求查项目时使用。末步可用 ' + fileKinds.join('、') + '，文件步骤 instruction 为空字符串。名称 label 最长40，其他指令1-1000字符。fields 最多 20 个，key 为英文标识符。type 为 text、textarea、select、date、number 或 checkbox。仅 select 必须带 dictionary。字典选项的值均为非空字符串。required、default 和 when 均可省略，when 如 {"field":"audience","equals":"team"} 只能引用之前的字段。没有字典时 dictionaries 为 []。',
    }),
  }
}
export function candidate(text: string, id: string, model: string, jobs: Job[]): Agent {
  const data = parseReply(text)
  closed(data, ['name', 'description', 'instructions', 'workflow', 'form', 'steps'], '编排草稿')
  const job = jobs.find((j) => j.usesModel && j.entry && j.id === data.workflow)
  if (!job?.form) throw Error('没有匹配的可用流程')
  const additions = data.form === undefined ? { fields: [], dictionaries: [] } : parseForm(data.form)
  const form = parseForm({
    version: 1,
    fields: [...job.form.fields, ...additions.fields],
    dictionaries: [...job.form.dictionaries, ...additions.dictionaries],
  })
  const steps = data.steps === undefined ? undefined : validateSteps(data.steps, form)
  const result = { ...data, id, model, form, skills: steps ? dependencies(steps) : [...job.required] }
  if (!isCustom(result)) throw Error('请检查模型生成的名称、说明和工作指令')
  return result
}

export function verifyBase(base: Form, form: Form) {
  for (const field of form.fields.slice(base.fields.length)) {
    if (
      base.fields.some((f) => f.key === field.when?.field) ||
      base.dictionaries.some((d) => d.key === field.dictionary)
    )
      throw Error('附加字段不能依赖受保护的流程参数 · ' + field.label)
  }
  // Compare against the installed contract, independent of JSON property order.
  for (const [i, f] of base.fields.entries()) {
    const other = form.fields[i]
    if (
      !other ||
      other.key !== f.key ||
      other.label !== f.label ||
      other.type !== f.type ||
      other.required !== f.required ||
      other.dictionary !== f.dictionary ||
      other.when?.field !== f.when?.field ||
      other.when?.equals !== f.when?.equals ||
      (f.default === undefined ? other.default !== undefined : other.default === undefined)
    )
      throw Error('请保留流程字段 · ' + f.label)
  }
  for (const [i, d] of base.dictionaries.entries()) {
    const other = form.dictionaries[i]
    if (
      other?.key !== d.key ||
      other.name !== d.name ||
      other.options.length !== d.options.length ||
      other.options.some((o, n) => o.value !== d.options[n].value || o.label !== d.options[n].label)
    )
      throw Error('请保留流程字典 · ' + d.name)
  }
}
