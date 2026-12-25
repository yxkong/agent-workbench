import { currentInstruction, guidanceOnly } from '../chat/currentInstruction.ts'
import { documents, fileKinds, type FileKind } from './office.ts'

export type Guide = { kind: FileKind; skill: string; version: string; title: string; text: string; aliases: string[] }
type Resolution = { blocked: true } | { guide: Guide; consultation: boolean }
const label = (input: string) => input.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu,' ')
const names: Record<FileKind,string[]> = {
  ppt: ['PPT','演示文稿','PPT 设计','幻灯片'],
  word: ['Word','文档'],
  excel: ['Excel','工作簿','电子表格'],
  html: ['HTML','网页'],
}
const records: Guide[] = fileKinds.map((kind) => {
  const doc = documents[kind]
  return { kind, skill:doc.workflow.id, title:doc.workflow.title, version:doc.workflow.version,
    text:doc.consultation ?? doc.description, aliases:[doc.workflow.id,doc.workflow.title,...names[kind]] }
})
/** An alias must identify exactly one compiled, visible guide. No hidden names returned. */
export function makeGuidanceResolver(items: readonly Guide[]) {
  const keys = new Map<string, Guide | null>()
  for (const item of items) {
    for (const alias of new Set(item.aliases.map(label))) {
      if (!alias) continue
      const old = keys.get(alias)
      keys.set(alias, old === undefined || old === item ? item : null)
    }
  }
  return (request: string, allowed?: (guide: Guide) => boolean): Resolution | undefined => {
    const direct=currentInstruction(request)
    const match = direct.match(/^(?:(?:请|帮我)\s*)?(?:使用|用|按)\s*([^，,：:。!?！？\n]{1,160}?)\s*技能/u)
    if (!match) return
    const name=label(match[1])
    const entry=keys.get(name)
    if (!entry || (allowed && !allowed(entry)) || !entry.text.trim() ||
      new TextEncoder().encode(entry.text).length > 4096)
      return {blocked:true}
    return {guide:{...entry,aliases:[]},consultation:guidanceOnly(request)}
  }
}
export const explicitGuidance = makeGuidanceResolver(records)
