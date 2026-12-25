import { parse, type DefaultTreeAdapterMap } from 'parse5'
import type { Template, TemplateLibrary } from '../../../office.ts'
import { templateFormats } from '../index.ts'
import { createLibrary } from '../../shared/library.ts'
import { palette } from '../../shared/office-template.ts'
import { brief, changes, styleBrief } from '../../shared/updates.ts'
import { designs, designStyle } from './design.ts'
import { esc, head, generate } from './generate.ts'

type Node = DefaultTreeAdapterMap['node']
type Element = DefaultTreeAdapterMap['element']
const allowed = new Set(
  'section header b article div nav h1 h2 h3 h4 h5 h6 p br hr strong em s code blockquote ol ul li table thead tbody th tr td'.split(
    ' ',
  ),
)
const children = (node: Node) => ('childNodes' in node ? node.childNodes : [])
const tag = (node: Node): string => ('tagName' in node ? node.tagName : '')
const attr = (n: Element, k: string) => n.attrs.find((a) => a.name === k)?.value
function checkCSS(raw: string) {
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '')
  if (
    /[<\\\0]|@(?!media\b|page\b|supports\b)|:host|::slotted|::part|(?:url|image|image-set|cross-fade|element|paint|expression|src|attr)\s*\(|(?:https?|data|file|javascript):|position\s*:\s*fixed/i.test(
      css,
    )
  )
    throw Error('模板样式含外部资源或不支持的定位，请使用纯本地静态 CSS。')
  return css
}
// Parse as inert data, then serialize only the native exporter's static vocabulary.
// No user HTML is inserted into a browser document, even when the file mimics our header.
export function inspect(bytes: Uint8Array) {
  if (bytes.length > 1024 * 1024) throw Error('HTML 模板最多 1 MB。')
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (!/<(?:html|body|main|section|article|h1|div|p)\b/i.test(source))
    throw Error('请选择 UTF-8 静态网页。')
  const doc = parse(source)
  const html = children(doc).find((n) => tag(n) === 'html')!
  const body = children(html).find((n) => tag(n) === 'body')!
  const inlineStyles: string[] = [],
    css: string[] = [],
    slots: string[] = []
  let heading: number | undefined
  let count = 0
  function preflight(n: Node, depth = 0) {
    if (++count > 30000 || depth > 80) throw Error('网页结构过于复杂，请精简后导入。')
    if ('tagName' in n) {
      if (
        /^(script|form|link|iframe|object|embed|video|audio|canvas|svg|img|input|template|base|math)$/.test(
          n.tagName,
        ) ||
        n.attrs.some(
          (a) =>
            /^on/i.test(a.name) ||
            ['src', 'srcset', 'action'].includes(a.name) ||
            (a.name === 'href' && !a.value.startsWith('#')),
        )
      )
        throw Error('请选择不含脚本、外链、图片和表单的静态 HTML。')
      const inline = attr(n, 'style')
      if (inline) inlineStyles.push(checkCSS(inline))
      if (n.tagName === 'style')
        css.push(
          checkCSS(
            children(n)
              .map((t) => ('value' in t ? t.value : ''))
              .join(''),
          ),
        )
    }
    for (const c of children(n)) preflight(c, depth + 1)
  }
  preflight(doc)
  const significant = (node: Node) =>
    children(node).filter((c) => tag(c) !== 'style' && !!(tag(c) || ('value' in c && c.value.trim())))
  const top = significant(body)
  const main = top.length === 1 && tag(top[0]) === 'main' ? top[0] : body
  const parts = significant(main)
  const paged = parts.every((n) => tag(n) === 'section')
  const pages = paged ? parts.length : 1
  if (!pages || pages > 50) throw Error('请选择 1 至 50 屏的网页。')
  function attrs(n: Element) {
    return n.attrs
      .map(({ name, value }) => {
        if (!['id', 'class', 'style', 'start'].includes(name)) return ''
        const v = name === 'style' ? checkCSS(value) : value
        return ' ' + name + '="' + esc(v).replace(/\s/g, '&#32;') + '"'
      })
      .join('')
  }
  const fragments: (string | number)[] = []
  function write(n: Node, editable = true) {
    if ('value' in n) {
      const text = n.value.trim()
      if (!text || !editable) fragments.push(esc(n.value))
      else {
        const i = n.value.indexOf(text)
        fragments.push(n.value.slice(0, i), slots.length, n.value.slice(i + text.length))
        slots.push(text)
      }
      return
    }
    if (!('tagName' in n) || n.tagName === 'style') return
    const name = n.tagName
    if (name === 'h1' && heading === undefined) heading = slots.length
    const anchor = name === 'a' && /^#page-\d+$/.test(attr(n, 'href') ?? '')
    const el = anchor
      ? 'a'
      : allowed.has(name)
        ? name
        : ['aside', 'footer', 'main', 'figure', 'address'].includes(name)
          ? 'div'
          : ''
    if (el) fragments.push('<' + el + (anchor ? ' href="' + attr(n, 'href') + '"' : attrs(n)) + '>')
    for (const c of children(n)) write(c, editable && !anchor)
    if (el && el !== 'br' && el !== 'hr') fragments.push('</' + el + '>')
  }
  if (!paged) fragments.push('<section>')
  for (const n of parts) write(n)
  if (!paged) fragments.push('</section>')
  if (!slots.length) throw Error('未找到可填写的网页正文。')
  const styles = css.join('\n')
  function serialize(raw?: string) {
    const values = [...slots]
    const edits = raw ? changes(raw) : undefined
    for (const u of edits?.updates ?? []) {
      if (u.id > values.length) throw Error('原网页中没有第 ' + u.id + ' 段。')
      values[u.id - 1] = u.text
    }
    const output =
      head +
      '<title>' +
      esc((heading !== undefined && values[heading]) || edits?.title || values[0]) +
      '</title><style>' +
      styles +
      '</style></head><body' +
      attrs(body as Element) +
      '><main' +
      (main === body ? '' : attrs(main as Element)) +
      '>' +
      fragments.map((f) => (typeof f === 'string' ? f : esc(values[f]))).join('') +
      '</main></body></html>'
    const data = new TextEncoder().encode(output)
    if (data.length > 1024 * 1024) throw Error('网页输出超过 1 MB，请精简后重试。')
    return data
  }
  return { pages, slots, styles: [styles, ...inlineStyles].join('\n'), serialize }
}
const example =
  '# 项目评审\n本次需要确认的关键决定\n## 依据与范围\n- 已确认的事实\n- 尚待核实的事项\n## 后续行动\n负责人、时间与验收条件'
const originals = createLibrary({
  kind: 'html',
  formats: templateFormats,
  builtin: designs.map((d) => ({ id: d.id, name: d.name, kind: 'html', pages: 3, mode: 'style' })),
  async original(item) {
    return generate(example, designStyle(item.id))
  },
  count: async (bytes) => {
    const file = inspect(bytes)
    file.serialize()
    return file.pages
  },
  async instructions(item) {
    if (item.mode === 'style') return styleBrief + (designs.find((d) => d.id === item.id)?.guide ?? '')
    return brief(
      'html',
      (await open(item)).slots.map((t, i) => [i + 1, t]),
    )
  },
})
const open = async (item: Template) => inspect(await originals.preview(item))
export const library: TemplateLibrary = {
  ...originals,
  preview: async (item) => (await open(item)).serialize(),
}
export async function renderTemplate(item: Template, text: string) {
  if (item.mode === 'fill') return (await open(item)).serialize(text)
  if (designs.some((d) => d.id === item.id)) return generate(text, designStyle(item.id))
  const { styles } = await open(item)
  const colors = Array.from(styles.matchAll(/#([a-f0-9]{6})\b/gi), (m) => m[1])
  const fonts = Array.from(styles.matchAll(/font-family:\s*["']?([\p{L}\d -]{1,60})/giu), (m) => m[1])
  const { theme, font } = palette(colors, fonts)
  return generate(text, designStyle('journal', { ...theme, font }))
}
