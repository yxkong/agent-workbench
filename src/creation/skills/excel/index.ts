import workflow from './workflow.json' with { type: 'json' }
import type { Template } from '../../office.ts'
import { summary } from '../shared/updates.ts'
const driver = () => import('./scripts/template.ts')
export const templateFormats = ['.xlsx']
export const excel = {
  workflow,
  extension: 'xlsx',
  icon: 'FileSpreadsheet',
  placeholder: '粘贴数据，说明要整理的列或统计项…',
  description: '提取数据，生成可筛选的工作簿。',
  consultation: '建议先说明每行代表什么，再选可唯一识别的列；人数、金额等分列使用数值类型，注明单位与统计口径，空缺和零分开。',
  matches: (prompt: string) => /excel|xlsx|表格|工作簿|明细表|数据表|统计表|电子表/i.test(prompt),
  instructions:
    '输出一张 Markdown 表格。包含表头，各行列数相同。保留原始数值和编号，不虚构数据，不输出说明。',

  templates: async () => (await driver()).library,
  templateFormats,
  async prepare(raw: string, _prompt: string, previous?: string, item?: Template) {
    if (item?.mode !== 'fill') return raw
    return (await driver()).prepareCells(raw, previous)
  },
  describe(text: string, item?: Template) {
    if (item?.mode === 'fill') return summary(text, item.pages)
    return { pages: 1, preview: text }
  },
  async render(text: string, signal: AbortSignal, item?: Template) {
    signal.throwIfAborted()
    if (!item) return (await import('./scripts/author.ts')).render(text)
    const api = await driver()
    if (item.mode === 'fill') return api.fill(item, text)
    return (await import('./scripts/author.ts')).render(text, await api.styleFor(item))
  },
  async openPreview(host: HTMLElement, bytes: Uint8Array, signal: AbortSignal) {
    return (await driver()).openPreview(host, bytes, signal)
  },
} as const

export type NumberChange = { label: string; from: number; to: number }

export function explicitNumberChange(text: string): NumberChange | undefined {
  const match = text.normalize('NFKC').match(/(?:^|[。；;]\s*)(?:请|帮我)?\s*(?:把|将)\s*(?:(?:刚才|上次|刚刚|前面|原表)(?:那份表|的)?\s*)?((?:'(?:[^'\r\n]|''){1,64}'|[^。；;，,\s!]{1,31})![A-Z]{1,3}[1-9]\d{0,6}|[^。；;，,\s]{1,31}?)\s*(?:从|由)\s*(-?\d+(?:\.\d+)?)\s*(?:改成|改为|调整为|变成|换成)\s*(-?\d+(?:\.\d+)?)(?![\d.])/iu)
  if (!match) return
  const from = Number(match[2]), to = Number(match[3])
  if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) return
  return { label: match[1], from, to }
}
