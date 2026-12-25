import workflow from './workflow.json' with { type: 'json' }
import type { Template } from '../../office.ts'
import { prepareText, summary } from '../shared/updates.ts'
import { render } from './scripts/author.ts'
const driver = () => import('./scripts/template.ts')
export const templateFormats = ['.docx', '.dotx']
export const word = {
  workflow,
  extension: 'docx',
  icon: 'FileText',
  placeholder: '粘贴素材，说明文档用途和格式要求…',
  description: '把材料整理成有标题和段落的 Word 文件。',
  matches: (prompt: string) => /\b(?:word|docx)\b|文档|公文|报告|纪要|说明书/i.test(prompt),
  instructions: '整理为结构完整的文档。用 # 标题、## 章节和自然段，保留原始事实。只输出正文。',

  templates: async () => (await driver()).library,
  templateFormats,
  async prepare(raw: string, _prompt: string, previous?: string, item?: Template) {
    if (item?.mode !== 'fill') return raw
    return prepareText(raw, previous)
  },
  describe(text: string, item?: Template) {
    if (item?.mode === 'fill') return summary(text, item.pages)
    return { pages: 1, preview: text }
  },
  async render(text: string, signal: AbortSignal, item?: Template) {
    signal.throwIfAborted()
    if (!item) return render(text)
    const api = await driver()
    return item.mode === 'fill' ? api.fill(item, text) : render(text, await api.styleFor(item))
  },
  async openPreview(host: HTMLElement, bytes: Uint8Array, signal: AbortSignal) {
    return (await driver()).openPreview(host, bytes, signal)
  },
} as const
