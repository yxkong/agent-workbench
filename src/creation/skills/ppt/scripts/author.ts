import { lines, pageNumber } from '../../shared/text.ts'
import { structuredSlides, outline, type Presentation } from './schema.ts'
import { buildPresentation } from './generate.mjs'
import type { Template } from '../../../office.ts'
// Preserve the physical pages of older Markdown attachments, including their original overflow rule.
function presentation(text: string): Presentation {
  const body = lines(text)
  const structured = structuredSlides(text)
  if (structured) return structured
  let title = '内容概览',
    points: string[] = []
  const pages: { title: string; points: string[] }[] = []
  function flush() {
    while (points.length) pages.push({ title, points: points.splice(0, 5) })
  }
  for (const s of body) {
    if (/^#{1,6} /.test(s)) {
      if (!points.length && title !== '内容概览' && pages.length === 0) pages.push({ title, points: [] })
      flush()
      title = s.replace(/^#+ /, '')
    } else points.push(...(s.replace(/^[-*] /, '').match(/.{1,65}/gu) ?? []))
  }
  if (!points.length) points.push(title)
  flush()
  if (!pages.length || pages.length > 50) throw Error('请把演示文稿控制在 1 至 50 页')
  return {
    title: pages[0].title,
    slides: pages.map(({ title, points }) =>
      points.length
        ? { layout: 'bullets' as const, title, bullets: points }
        : { layout: 'cover' as const, title },
    ),
  }
}

export function slideCount(text: string) {
  return presentation(text).slides.length
}

export function unwrapSlides(value: string) {
  const text = value.trim()
  return text.match(/^\x60{3}json[ \t]*\r?\n([\s\S]+?)\r?\n\x60{3}$/i)?.[1].trim() ?? text
}

// Count the same physical slides as export, including automatic point overflow.
export function prepareSlides(text: string, prompt: string, previous?: string) {
  text = unwrapSlides(text)
  const request =
    prompt.match(
      /(?<!第)(?<![\d一二两三四五六七八九十至到~-])([\d一二两三四五六七八九十]+)\s*页\s*的?\s*(?:PPT|幻灯片|演示文稿)/i,
    ) ??
    prompt.match(
      /(?:共|总计|制作|生成|做成|控制在|做|要|^)\s*([\d一二两三四五六七八九十]+)\s*页(?=[，。,.！!\s]|$)/,
    )
  const target = request && pageNumber(request[1])
  const edits = [...prompt.matchAll(/第\s*([\d一二两三四五六七八九十]+)\s*页/g)]
  const singleEdit =
    edits.length === 1 &&
    (/(?:只|仅)[把将]\s*$/.test(prompt.slice(0, edits[0].index)) ||
      /(?:只|仅)(?:修改|改|调整|更新|替换)|(?:其余|其他|其它|剩余).{0,10}(?:不变|别动|不动|保留|原样)/.test(
        prompt,
      ))
  const prior = previous && singleEdit ? presentation(previous) : undefined
  const expected = target || prior?.slides.length
  if (!expected) return text
  const deck = presentation(text)
  const pages = deck.slides
  // A title-only heading is sometimes returned in addition to the requested pages.
  const coverRequest = prompt.replace(
    /(?:不要|不需要|无需|不用|不设|不加|别)\s*(?:单独|独立|另加)?封面页?/g,
    '',
  )
  const mergeTitle =
    pages.length === expected + 1 &&
    pages[0].layout === 'cover' &&
    !pages[0].subtitle &&
    !pages[0].meta &&
    !pages[0].notes &&
    !pages[0].kicker &&
    !/单独封面|独立封面|封面页|另加封面/.test(coverRequest)
  if (mergeTitle) {
    const title = pages.shift()!.title
    if (!pages[0].title.startsWith(title)) pages[0].title = title + '：' + pages[0].title
  }
  if (pages.length !== expected)
    throw Error('要求 ' + expected + ' 页，实际排版为 ' + pages.length + ' 页。请调整大纲后重试。')
  if (prior) {
    const index = pageNumber(edits[0][1]) - 1
    if (index < 0 || index >= prior.slides.length || prior.slides.length !== pages.length)
      throw Error('无法对应原稿页码，请核对修改范围。')
    prior.slides[index] = pages[index]
  }
  if (!mergeTitle && !prior) return text
  const result = prior ?? deck
  if (text.trimStart().startsWith('{') || previous?.trimStart().startsWith('{'))
    return JSON.stringify(result)
  return result.slides
    .map((page) =>
      [
        '## ' + page.title,
        ...(page.layout === 'bullets' ? page.bullets.map((point) => '- ' + point) : []),
      ].join('\n'),
    )
    .join('\n\n')
}

export function describe(text: string) {
  const deck = structuredSlides(text)
  return deck
    ? { title: deck.title, pages: deck.slides.length, preview: outline(deck) }
    : { pages: slideCount(text) }
}
export async function render(text: string, signal: AbortSignal, template?: Template) {
  if (template?.mode === 'fill')
    return (await import('./template.ts')).renderTemplate(template, text, signal)
  const style = template ? await (await import('./template.ts')).styleFor(template) : {}
  const deck = presentation(text)
  const Pptx = (await import('pptxgenjs')).default
  async function generate(adjustments?: Map<number, Map<string, number>>) {
    signal.throwIfAborted()
    const pptx = new Pptx()
    pptx.author = 'Agent Workbench'
    buildPresentation({ ...deck, ...style }, pptx, undefined, adjustments)
    return new Uint8Array((await pptx.write({ outputType: 'arraybuffer' })) as ArrayBuffer)
  }
  const original = await generate()
  if (typeof document === 'undefined') return original
  const { proof } = await import('./preview.ts')
  const adjustments = await proof(original, deck.slides.length, signal)
  if (!adjustments.size) return original
  const revised = await generate(adjustments)
  const remaining = await proof(revised, deck.slides.length, signal)
  if (remaining.size)
    throw Error(
      '第 ' + [...remaining.keys()].map((i) => i + 1).join('、') + ' 页内容过密，请缩短文字或拆页。',
    )
  return revised
}
