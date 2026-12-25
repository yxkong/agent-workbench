import JSZip from 'jszip'
import PizZip from 'pizzip'
import { DOMParser, XMLSerializer } from '@xmldom/xmldom'

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const parse = (xml) => {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('XML entities are not supported')
  const doc = new DOMParser({
    onError: (level, message) => {
      throw new Error(message)
    },
  }).parseFromString(xml, 'text/xml')
  return doc
}

export async function readTemplate(bytes, workbookParts) {
  if (bytes.length > 25 * 1024 * 1024) throw new Error('Template exceeds 25 MiB')
  const preflight = new PizZip(bytes)
  const expanded = Object.values(preflight.files).reduce(
    (sum, file) => sum + (file._data?.uncompressedSize ?? 0),
    0,
  )
  if (expanded > 64 * 1024 * 1024 || Object.keys(preflight.files).length > 4096)
    throw new Error('Template archive exceeds limits')
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  const names = Object.keys(zip.files)
  if (names.length > 4096) throw new Error('Too many template parts')
  let total = 0
  for (const file of Object.values(zip.files)) {
    if (
      (file.unsafeOriginalName && file.unsafeOriginalName !== file.name) ||
      /(^\/|(^|\/)\.\.(\/|$)|\\)/.test(file.name)
    )
      throw new Error('Unsafe template path')
    if (/vbaProject|macros|activeX/i.test(file.name))
      throw new Error('Macro-enabled templates are not supported')
    total += file._data?.uncompressedSize ?? 0
  }
  if (total > 64 * 1024 * 1024) throw new Error('Expanded template exceeds 64 MiB')
  const types = await zip.file('[Content_Types].xml')?.async('string')
  if (!types || /macroEnabled/i.test(types)) throw new Error('Invalid or macro-enabled Office file')
  parse(types)
  const format = zip.file('word/document.xml')
    ? 'docx'
    : zip.file('ppt/presentation.xml')
      ? 'pptx'
      : undefined
  if (!format && workbookParts && zip.file('xl/workbook.xml')) {
    if (names.some((n) => /^xl\/(externalLinks|connections|embeddings|macrosheets)/i.test(n)))
      throw Error('Excel 外部数据连接及嵌入对象不受支持')
    return { bytes, zip, format: 'xlsx', ...(await workbookParts(zip, parse)) }
  }
  if (!format) throw new Error('Template must be DOCX/DOTX, PPTX/POTX or XLSX')
  const parts = names
    .filter((name) =>
      format === 'docx'
        ? /^word\/(document|header\d+|footer\d+)\.xml$/.test(name)
        : /^ppt\/slides\/slide\d+\.xml$/.test(name),
    )
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const parsed = new Map()
  const slots = []
  const ns = format === 'docx' ? WORD : DRAWING
  for (const part of parts) {
    const xml = await zip.file(part).async('string')
    const doc = parse(xml)
    parsed.set(part, { xml, doc })
    const paragraphs = Array.from(doc.getElementsByTagNameNS(ns, 'p'))
    for (const [index, node] of paragraphs.entries()) {
      const runs = Array.from(node.getElementsByTagNameNS(ns, 't'))
      const text = runs.map((run) => run.textContent).join('')
      if (runs.length) slots.push({ id: `${part}#p${index}`, part, index, text, node, runs })
    }
  }
  return { bytes, zip, format, parsed, slots }
}

export function templateSlots(file) {
  return {
    format: file.format,
    slots: file.slots.map(({ id, part, text, node }) => {
      const ns = file.format === 'docx' ? WORD : DRAWING
      const sizes = Array.from(node.getElementsByTagNameNS(ns, file.format === 'docx' ? 'sz' : 'rPr'))
        .map(
          (element) =>
            Number(
              file.format === 'docx' ? element.getAttributeNS(WORD, 'val') : element.getAttribute('sz'),
            ) / (file.format === 'docx' ? 2 : 100),
        )
        .filter((size) => size > 0)
      const style = node.getElementsByTagNameNS(WORD, 'pStyle')[0]?.getAttributeNS(WORD, 'val')
      // Expose evidence, not an inferred title: ordinary templates can use custom styles.
      return {
        id,
        part,
        text,
        font_sizes_pt: [...new Set(sizes)],
        ...(style ? { paragraph_style: style } : {}),
      }
    }),
    parts: Object.keys(file.zip.files).length,
  }
}

// Slide filenames are stable identifiers, but PowerPoint can reorder slides independently.
export async function slideParts(file) {
  const read = async (name) => parse(await file.zip.file(name).async('string'))
  const rels = await read('ppt/_rels/presentation.xml.rels')
  const target = new Map(
    Array.from(rels.getElementsByTagNameNS('*', 'Relationship')).map((r) => [
      r.getAttribute('Id'),
      r.getAttribute('Target')?.replace(/^\/ppt\/|^\.\//, ''),
    ]),
  )
  const main = await read('ppt/presentation.xml')
  const parts = Array.from(main.getElementsByTagNameNS('*', 'sldId')).map((s) => {
    const part = 'ppt/' + target.get(s.getAttribute('r:id'))
    if (!file.parsed.has(part)) throw Error('无法读取模板页序。')
    return part
  })
  if (!parts.length || new Set(parts).size !== file.parsed.size) throw Error('模板包含无法对应的页面。')
  return parts
}

// A second export of the same revision must not change the archive hash.
// JSZip otherwise updates the clock and adds implicit directory entries.
export function replacePart(zip, path, contents) {
  const part = zip.file(path)
  if (!part) throw new Error('Missing template part: ' + path)
  zip.file(path, contents, { date: part.date, createFolders: false })
}
export function updateTemplate(file, args) {
  const changed = new Set()
  // Stable paragraph IDs support ordinary templates without special tags.
  for (const update of args.text_updates ?? []) {
    const slot = file.slots.find((slot) => slot.id === update.id)
    if (!slot) throw new Error(`Template text slot does not exist: ${update.id}`)
    if (typeof update.text !== 'string') throw new Error('Replacement text must be a string')
    if (/\n/.test(update.text) && args.format === 'pptx')
      throw new Error('Use separate template paragraphs for PPT list items')
    slot.runs[0].textContent = update.text
    slot.runs[0].setAttribute('xml:space', 'preserve')
    for (const run of slot.runs.slice(1)) run.textContent = ''
    changed.add(slot.part)
  }
  for (const part of changed)
    replacePart(file.zip, part, new XMLSerializer().serializeToString(file.parsed.get(part).doc))
  return changed.size
}
export async function convertTemplate(result) {
  const contentTypes = await result.file('[Content_Types].xml').async('string')
  const converted = contentTypes
    .replace('wordprocessingml.template.main+xml', 'wordprocessingml.document.main+xml')
    .replace('presentationml.template.main+xml', 'presentationml.presentation.main+xml')
  if (converted !== contentTypes) replacePart(result, '[Content_Types].xml', converted)
  return result
}
