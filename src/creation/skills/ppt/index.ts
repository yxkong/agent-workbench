import workflow from './workflow.json' with { type: 'json' }
import type { Template } from '../../office.ts'
import { presentationGuide } from './scripts/generate.mjs'
import { describe, prepareSlides, render, unwrapSlides } from './scripts/author.ts'

export const slideInstructions =
  presentationGuide +
  '\n严格遵守总页数，未要求单独封面时从内容页开始。只改一页也要返回完整文稿，保留其余页和主题。不要添加图片、路径或脚本。'

export const templateFormats = ['.pptx', '.potx']
export const ppt = {
  workflow,
  templates: async () => (await import('./scripts/template.ts')).library,
  templateFormats,
  extension: 'pptx',
  icon: 'Presentation',
  placeholder: '粘贴大纲，告诉我给谁看、做几页…',
  description: '用对比、时间线、指标和可编辑图表呈现材料。',
  instructions: slideInstructions,
  stepInstructions: slideInstructions + '\n只返回 JSON，无需围栏。',
  matches: (prompt: string) => /ppt|幻灯|演示稿|演示文稿|投影片|slide|powerpoint/i.test(prompt),
  recover(value: string, prompt: string) {
    if (
      !/做|生成|制作|交付|导出|改|调整|更新|替换|制成|create|generate|revise/i.test(prompt) ||
      /不要生成|不用生成|只讨论|只解释|怎么做|如何做|示例代码|只返回\s*JSON/i.test(prompt)
    )
      return
    const raw = unwrapSlides(value)
    if (raw.startsWith('{') && raw.endsWith('}') && /"(slides|updates)"\s*:\s*\[/.test(raw)) return raw
  },
  async prepare(text: string, prompt: string, previous?: string, template?: Template) {
    if (template?.mode === 'fill') {
      const { prepareChanges } = await import('./scripts/template.ts')
      return prepareChanges(text, previous, prompt, template)
    }
    return prepareSlides(text, prompt, previous)
  },
  render,
  describe(text: string, template?: Template) {
    if (template?.mode !== 'fill') return describe(text)
    const { title, updates } = JSON.parse(text)
    return {
      title,
      pages: template.pages,
      preview: '## 修改内容\n' + updates.map((u: { text: string }) => '- ' + u.text).join('\n'),
    }
  },
  async openPreview(host: HTMLElement, bytes: Uint8Array, signal: AbortSignal) {
    const { openPreview } = await import('./scripts/preview.ts')
    return openPreview(host, bytes, signal)
  },
} as const
