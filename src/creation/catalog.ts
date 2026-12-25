import type { Agent, Skill } from '../core/runtime.ts'
import { documents, fileKinds, type FileKind } from './office.ts'
export { officeSkills, officeActions } from './office.ts'
export const media = [
  { id: 'image', title: '图片生成', description: '根据提示词与参考图创作图片和视觉方案，也可本机排版封面。' },
  { id: 'video', title: '视频生成', description: '根据提示词与参考图创作视频，也可本机制作短片片头。' },
  { id: 'audio', title: '音频制作', description: '本机或 MiniMax 配音、实录乐器编曲、独立音效，导出 WAV。' },
] as const
export const creation = [
  ...fileKinds.map((id) => ({
    id,
    title: documents[id].workflow.title,
    description: documents[id].description,
  })),
  ...media,
]
export type Creation = (typeof creation)[number]
export const suite: Agent = {
  id: 'office-suite',
  name: '办公套件',
  description:
    '用 Word 写文档、Excel 整理数据、PPT 做演示，或把材料设计成 HTML 网页。可导入自己的模板。',
  skills: ['text-reply', ...fileKinds.map((k) => documents[k].workflow.id)],
  workflow: 'text-reply/answer',
  model: 'default',
  instructions:
    '按用户指定的格式交付文件。未指定时根据材料选择 Word、Excel、PPT 或 HTML。讨论或澄清时直接回答。',
}
export const isOfficeSkill = (id: string) => fileKinds.some((k) => documents[k].workflow.id === id)
// This grouping is for discovery only. Each registered workflow keeps its own identity.
export function skillGroups(skills: readonly Skill[]) {
  const formats = skills.filter((s) => isOfficeSkill(s.id))
  if (!formats.length) return skills.slice()
  return [
    {
      id: suite.id,
      title: suite.name,
      category: formats[0].category,
      version: '',
      workflows: Object.fromEntries(formats.map((s) => [s.id, s.workflows.make])),
    },
    ...skills.filter((s) => !isOfficeSkill(s.id)),
  ]
}
export const officeKind = (id?: string) => fileKinds.find((k) => id === 'office-' + k)
export const formatChoices: FileKind[] = ['word', 'excel', 'ppt', 'html']
export const inferKind = (prompt: string) =>
  formatChoices.find((k) => new RegExp(k + '|' + documents[k].extension, 'i').test(prompt)) ??
  fileKinds.find((k) => documents[k].matches?.(prompt))
export function officePlaceholder(agent?: Agent) {
  if (agent?.id === suite.id) return '粘贴材料或选择模板，说明想交付什么…'
  const kind = officeKind(agent?.id)
  return kind && documents[kind].placeholder
}
export function officeAgent(kind: FileKind): Agent {
  const tool = documents[kind]
  return {
    id: 'office-' + kind,
    name: tool.workflow.title,
    description: tool.description,
    model: 'default',
    skills: ['text-reply', tool.workflow.id],
    workflow: 'text-reply/answer',
    instructions:
      '你擅长制作' +
      tool.workflow.title +
      '。用户提供材料并要求交付时，以该格式为默认。讨论或澄清时直接回答。',
  }
}
