import MarkdownIt from 'markdown-it'
import { parseStory } from './story.ts'
import { style } from './style.ts'

// Only local fragment links generated below are interactive. No raw HTML, downloads or remote resources.
const md = new MarkdownIt({ html: false, linkify: false, breaks: true }).disable([
  'image',
  'link',
  'autolink',
  'reference',
  'fence',
  'code',
])
export const esc = md.utils.escapeHtml
export const head =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><meta name="viewport" content="width=device-width,initial-scale=1">'
const number = (n: number) => String(n).padStart(2, '0')
function content(raw: string) {
  const tokens = md.parse(raw, {})
  // Annotate only two-column numeric comparisons. Keep the native accessible table and exact values.
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'tbody_open') continue
    const data = [] as { i: number; n: number }[]
    let cols = 0,
      valid = true
    for (let j = i + 1; j < tokens.length && tokens[j].type !== 'tbody_close'; j++) {
      const t = tokens[j]
      if (t.type === 'tr_open') cols = 0
      if (t.type === 'td_open' && ++cols === 2) {
        const raw = tokens[j + 1].content.trim()
        if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(raw)) valid = false
        data.push({ i: j, n: Number(raw.replace(/,/g, '')) })
      }
      if (t.type === 'tr_close' && cols !== 2) valid = false
    }
    const max = Math.max(...data.map((x) => x.n))
    if (valid && data.length >= 2 && isFinite(max) && max > 0)
      for (const point of data) {
        tokens[point.i].attrSet('class', 'bar')
        tokens[point.i].attrSet('style', '--width:' + ((point.n / max) * 100).toFixed(2) + '%')
      }
  }
  return md.renderer.render(tokens, md.options, {})
}

export function generate(text: string, css = style) {
  const pages = parseStory(text)
  const title = esc(pages[0].title)
  const body = pages
    .map(({ title: heading, lines }, i) => {
      const raw = lines.join('\n').trim()
      const cover = i === 0 && raw.length < 145 && !/^[|#>*-]/m.test(raw)
      const layout = cover
        ? heading.length > 19
          ? 'cover-long'
          : 'cover'
        : raw.includes('|')
          ? 'data'
          : i === pages.length - 1
            ? 'paper'
            : i % 2
              ? 'feature'
              : 'paper'
      const tag = i === 0 ? 'h1' : 'h2'
      const link = (n: number, label: string) => '<a href="#page-' + n + '">' + label + '</a>'
      const nav =
        pages.length === 1
          ? ''
          : '<nav>' +
            (i ? link(i, '上一屏') : '') +
            (i + 1 < pages.length ? link(i + 2, '下一屏') : link(1, '回到开头')) +
            '</nav>'
      return (
        '<section id="page-' +
        (i + 1) +
        '" class="' +
        layout +
        '"><header><b>' +
        number(i + 1) +
        '</b> / ' +
        number(pages.length) +
        '</header>' +
        '<article><' +
        tag +
        '>' +
        esc(heading) +
        '</' +
        tag +
        '><div>' +
        content(raw) +
        '</div></article>' +
        nav +
        '</section>'
      )
    })
    .join('')
  return new TextEncoder().encode(
    head +
      '<title>' +
      title +
      '</title><style>' +
      css +
      '</style></head><body><main>' +
      body +
      '</main></body></html>',
  )
}

// Mount only the generated document. Preserve the host policy prohibiting embedded frames.
export function open(host: HTMLElement, bytes: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted()
  const source = new TextDecoder().decode(bytes)
  if (!source.startsWith(head)) throw Error('仅预览本机生成的网页')
  const doc = new DOMParser().parseFromString(source, 'text/html')
  const root = host.attachShadow({ mode: 'open' })
  const main = doc.querySelector('main')!
  const pages = [...main.querySelectorAll(':scope > section')]
  const sheet = document.createElement('style')
  sheet.textContent = doc.querySelector('style')?.textContent ?? style
  main.classList.add('embedded')
  host.style.contain = 'layout paint'
  host.style.display = 'block'
  host.style.aspectRatio = '16 / 9'
  host.style.overflow = 'auto'
  host.style.pointerEvents = 'auto'
  function show(index: number) {
    signal.throwIfAborted()
    if (!pages[index]) throw Error('无法定位网页内容')
    main.replaceChildren(pages[index])
    host.scrollTop = 0
  }
  show(0)
  root.append(sheet, main)
  return {
    async show(index: number) {
      show(index)
    },
    close() {
      root.replaceChildren()
    },
  }
}
