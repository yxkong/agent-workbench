import type Pptx from 'pptxgenjs'

export { PRESETS } from '../../shared/theme.mjs'
export const presentationGuide: string
export function paginate<T extends { layout: string }>(slide: T): T[]
export function buildPresentation(
  args: { title: string; slides: { layout: string }[]; preset?: string },
  pptx: Pptx,
  imagePath?: (value: string) => string,
  adjustments?: Map<number, Map<string, number>>,
): Pptx
