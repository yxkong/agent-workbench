import type * as Docx from 'docx'

export function buildDocument(
  args: {
    title: string
    cover: boolean
    toc: boolean
    sections: { heading?: string; level?: number; paragraphs?: string[]; bullets?: string[] }[]
  },
  docx: typeof Docx,
  author: string,
): Promise<Docx.Document>
