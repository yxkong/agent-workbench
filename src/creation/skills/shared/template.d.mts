import type JSZip from 'jszip'
import type { Element } from '@xmldom/xmldom'
export type OfficeTemplate = {
  format: string
  zip: JSZip
  parsed: Map<string, { xml: string }>
  slots: {
    id: string
    part: string
    sheet?: string
    address?: string
    formula?: string
    text: string
    node: Element
  }[]
}
export function readTemplate(
  bytes: Uint8Array,
  workbookParts?: typeof import('../excel/scripts/template.mjs').workbookParts,
): Promise<OfficeTemplate>
export function updateTemplate(
  file: OfficeTemplate,
  args: { format: 'pptx' | 'docx'; text_updates: { id: string; text: string }[] },
): number
export function convertTemplate(zip: JSZip): Promise<JSZip>
export function templateSlots(file: OfficeTemplate): {
  slots: { text: string; part: string; font_sizes_pt: number[] }[]
}
export function slideParts(file: OfficeTemplate): Promise<string[]>
