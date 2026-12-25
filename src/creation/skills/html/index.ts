import workflow from './workflow.json' with { type: 'json' }
import { parseStory, screenCount } from './scripts/story.ts'
import type { Template } from '../../office.ts'
import { prepareText, summary } from '../shared/updates.ts'
import { chooseDesign, designStyle } from './scripts/design.ts'
export const templateFormats = ['.html', '.htm']
const instructions =
  '用 Markdown 写网页内容，工作台负责排版为离线 HTML。不要输出 HTML 标签、脚本、URL 或样式。第一行 # 短标题控制在 16 字内，配一句话概括。严格按总屏数输出，# 和 ## 每个都占一屏。每个 ## 标题开启新的一屏，用短句、列表、引用或表格。每屏一个结论，最多五条。可比的同单位数据用两列表格，第二列为纯数字，单位写进表头。正文与标题均须保留证据范围。没有逐项核实的异常不得全部归因于某个环境变化或单一原因。'
export const html = {
  workflow,
  templateFormats,
  templates: async () => (await import('./scripts/template.ts')).library,
  extension: 'html',
  icon: 'PanelsTopLeft',
  placeholder: '说明网页的受众和目的，或粘贴报告、演示材料…',
  description: '制作可离线打开、逐屏浏览和打印的网页简报。',
  instructions,
  stepInstructions: instructions + '只返回 Markdown 正文。',
  matches: (prompt: string) => /html|网页|网站|网[站页]简报|落地页|web\s*page/i.test(prompt),
  acceptsReply: (text: string, prompt: string) =>
    !(
      /示例代码|只讨论|怎么做|如何做|不要生成|只要代码|只要源码|解释|代码示例|snippet/i.test(prompt) &&
      !/^#\s/.test(text)
    ),
  recover(value: string, prompt: string) {
    if (
      !/制作|生成|做|导出|编辑|修改|调整|更新|改成|设计|create|make|build/i.test(prompt) ||
      /示例代码|只讨论|怎么做|如何做|不要生成|只要代码/.test(prompt)
    )
      return
    const body = value.trim().replace(/^\x60{3}(?:markdown|md)\s*\n([\s\S]+)\n\x60{3}$/, '$1')
    if (/^#\s+/.test(body)) return body
  },
  guidance(prompt: string) {
    const count = screenCount(prompt)
    return count
      ? '全文恰好 ' +
          count +
          ' 屏，一个 # 一级标题和 ' +
          (count - 1) +
          ' 个 ## 二级标题。第一屏直接给结论，不另加封面。'
      : chooseDesign(prompt).guide
  },
  prepare(text: string, prompt: string, previous?: string, item?: Template) {
    if (item?.mode === 'fill') return prepareText(text, previous)
    const count = screenCount(prompt)
    const pages = parseStory(text)
    if (count && pages.length !== count)
      throw Error('要求 ' + count + ' 屏，实际 ' + pages.length + ' 屏。请调整标题层级。')
    return text
  },
  describe(text: string, item?: Template) {
    if (item?.mode === 'fill') return summary(text, item.pages)
    const pages = parseStory(text)
    return { title: pages[0].title, pages: pages.length, preview: text }
  },
  async render(text: string, signal: AbortSignal, item?: Template) {
    if (item) return (await import('./scripts/template.ts')).renderTemplate(item, text)
    const { generate } = await import('./scripts/generate.ts')
    signal.throwIfAborted()
    return generate(text, designStyle(chooseDesign(text).id))
  },
  async openPreview(host: HTMLElement, bytes: Uint8Array, signal: AbortSignal) {
    const { open } = await import('./scripts/generate.ts')
    return open(host, bytes, signal)
  },
} as const
