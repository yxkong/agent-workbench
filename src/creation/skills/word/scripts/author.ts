import { lines } from '../../shared/text.ts'
import { buildDocument } from './generate.mjs'

export async function render(text: string, style: object = {}) {
  const body = lines(text)

  const docx = await import('docx')
  const title = body[0].replace(/^#+ /, '')
  const sections: { heading?: string; level?: number; paragraphs?: string[]; bullets?: string[] }[] = []
  for (const line of body.slice(1)) {
    const heading = line.match(/^(#{1,6}) (.+)/)
    if (heading) sections.push({ heading: heading[2], level: Math.max(1, heading[1].length - 1) })
    else if (/^[-*] /.test(line)) sections.push({ bullets: [line.slice(2)] })
    else sections.push({ paragraphs: [line] })
  }
  const doc = await buildDocument(
    { ...style, title, cover: false, toc: false, sections },
    docx,
    'Agent Workbench',
  )
  return new Uint8Array(await (await docx.Packer.toBlob(doc)).arrayBuffer())
}
