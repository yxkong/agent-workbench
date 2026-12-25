import { pageNumber } from '../../shared/text.ts'
export function screenCount(prompt: string) {
  const split = prompt.match(
    /先用\s*([\d一二两三四五六七八九十]+)\s*屏[^。！？\n]*?再用\s*([\d一二两三四五六七八九十]+)\s*屏/,
  )
  if (split) return pageNumber(split[1]) + pageNumber(split[2])
  const total = prompt.match(
    /(?:共|总共|合计|一共|生成|做成|控制在|做|制作|^)\s*([\d一二两三四五六七八九十]+)\s*屏/,
  )
  return total ? pageNumber(total[1]) : 0
}
export function parseStory(text: string) {
  const sections: { title: string; lines: string[] }[] = []
  if (text.length > 60000 || /\0|<\/?(?:html|script|style|body|iframe|head)\b|<!doctype/i.test(text))
    throw Error('请提供 60000 字以内的网页文稿，不包含网页源码或脚本。')
  for (const row of text.trim().split(/\r?\n/)) {
    const match = row.match(/^#{1,2}\s+(.+?)\s*$/)
    if (match) sections.push({ title: match[1], lines: [] })
    else if (!sections.length) throw Error('请用 # 写网页主标题，用 ## 标注各屏标题。')
    else if (!/^---\s*$/.test(row)) sections.at(-1)!.lines.push(row)
  }
  if (!sections.length || sections.length > 50) throw Error('网页简报需包含 1 至 50 屏。')
  return sections
}
