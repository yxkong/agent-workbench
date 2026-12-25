import type { Template, TemplateLibrary } from '../../../office.ts'
import { templateFormats } from '../index.ts'
import { bundledFile, createLibrary } from '../../shared/library.ts'
import { readTemplate, convertTemplate, updateTemplate, templateSlots } from '../../shared/template.mjs'
import { brief, changes, styleBrief } from '../../shared/updates.ts'
import { canvas, validateParts, officeStyle } from '../../shared/office-template.ts'
import catalog from '../assets/catalog.json' with { type: 'json' }
import { PRESETS } from '../../shared/theme.mjs'

const bundled =
  typeof window === 'undefined'
    ? {}
    : import.meta.glob<string>('../assets/templates/*.dotx', { query: '?url&inline', import: 'default' })
export async function inspect(bytes: Uint8Array) {
  const file = await readTemplate(bytes)
  if (file.format !== 'docx' || !file.slots.length) throw Error('请选择有文字的 DOCX 或 DOTX。')
  await validateParts(file)
  return file
}
const open = async (item: Template) => inspect(await library.preview(item))
export const library: TemplateLibrary = createLibrary({
  kind: 'word',
  formats: templateFormats,
  builtin: catalog.templates.map((t) => ({
    id: t.id,
    name: t.name.replace(t.id, PRESETS[t.id]?.label ?? t.id),
    mode: 'fill',
    kind: 'word',
    pages: 1,
  })),
  original: bundledFile(catalog, bundled),
  count: async (bytes) => {
    await inspect(bytes)
    return 1
  },
  async instructions(item) {
    if (item.mode === 'style') return styleBrief
    return brief(
      'docx',
      (await open(item)).slots.map((s, i) => [i + 1, s.text]),
    )
  },
})
export async function fill(item: Template, raw: string) {
  const file = await open(item)
  const text_updates = changes(raw).updates.map(({ id, text }) => {
    const slot = file.slots[id - 1]
    if (!slot) throw Error('原件中找不到第 ' + id + ' 段。')
    return { id: slot.id, text }
  })
  updateTemplate(file, { format: 'docx', text_updates })
  await convertTemplate(file.zip)
  return file.zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}
export async function styleFor(item: Template) {
  const preset = catalog.templates.find((t) => t.id === item.id)
  return preset ? { preset: preset.preset ?? preset.id } : officeStyle(await open(item))
}
export async function openPreview(host: HTMLElement, bytes: Uint8Array, signal: AbortSignal) {
  const file = await inspect(bytes)
  signal.throwIfAborted()
  const root = canvas(host)
  // Render the original styles and page objects in an isolated tree, without active content.
  try {
    if (file.slots.length > 1000) throw Error('长文档使用简明视图')
    const { renderAsync } = await import('docx-preview')
    const pages = document.createElement('div')
    await renderAsync(bytes, pages, pages, {
      inWrapper: false,
      ignoreFonts: true,
      renderAltChunks: false,
      useBase64URL: true,
      renderComments: false,
    })
    signal.throwIfAborted()
    if (!pages.querySelector('section') || pages.querySelector('iframe,object,embed,script,link,form'))
      throw Error('无可显示页面')
    for (const el of pages.querySelectorAll('*')) {
      for (const { name, value } of Array.from(el.attributes)) {
        if (
          /^(href|xlink:href|on.+|srcset)$/i.test(name) ||
          (name === 'src' && !/^data:image\/(png|jpeg|gif|webp);base64,/i.test(value))
        )
          el.removeAttribute(name)
        if (name === 'style' && /url\s*\(|position:\s*fixed/i.test(value)) el.removeAttribute(name)
      }
      if (el.tagName === 'STYLE' && /@import|url\s*\(|:host/i.test(el.textContent ?? '')) el.remove()
    }
    const sheet = document.createElement('style')
    sheet.textContent = 'section.docx{background:white;margin:0 auto 12px}p{overflow-wrap:anywhere}'
    pages.prepend(sheet)
    root.append(pages)
    const resize = () => {
      pages.style.zoom = '1'
      pages.style.zoom = String(Math.min(1, host.clientWidth / Math.max(1, pages.scrollWidth)))
    }
    const observer = new ResizeObserver(resize)
    observer.observe(host)
    resize()
    return {
      async show() {
        host.scrollTop = 0
      },
      close() {
        observer.disconnect()
        root.replaceChildren()
      },
    }
  } catch {
    signal.throwIfAborted()
  }
  const doc = document.createElement('article')
  doc.style.cssText =
    'padding:5cqw 8cqw;overflow-wrap:anywhere;font:clamp(12px,2.1cqw,18px)/1.65 system-ui'
  const slots = templateSlots(file).slots
  const caption = document.createElement('small')
  caption.textContent =
    '正文预览 · 以 Word 分页和排版为准' + (slots.length > 1000 ? ' · 前 1000 段' : '')
  doc.append(caption)
  for (const [i, slot] of slots.slice(0, 1000).entries()) {
    const p = document.createElement('p')
    const heading = i === 0 || slot.font_sizes_pt.some((n) => n >= 14)
    p.style.cssText = heading
      ? 'color:#124e48;font-size:' + (i ? '1.24' : '1.75') + 'em;font-weight:bold'
      : 'margin:.45em 0'
    p.textContent = slot.text
    doc.append(p)
  }
  root.append(doc)
  return {
    async show() {
      host.scrollTop = 0
    },
    close() {
      root.replaceChildren()
    },
  }
}
