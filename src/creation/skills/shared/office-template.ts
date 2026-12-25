import type { OfficeTemplate } from './template.mjs'
export async function validateParts(file: OfficeTemplate) {
  for (const part of Object.values(file.zip.files)) {
    if (
      /oleObject|^word\/(embeddings|activeX|afchunk)|^xl\/(embeddings|activeX)|\.bin$|^ppt\/(controls|activeX)|^ppt\/embeddings\/(?!.*\.xlsx$).+/i.test(
        part.name,
      )
    )
      throw Error('模板含不支持的嵌入对象。')
    if (
      part.name.endsWith('.rels') &&
      /TargetMode\s*=\s*["']External["']/i.test(await part.async('string'))
    )
      throw Error('请先移除模板中的外部链接。')
  }
}
export function palette(colors: string[], fonts: string[]) {
  const rgb = (s: string) => [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16))
  const shade = (s: string) => rgb(s).reduce((sum, n, i) => sum + n * [0.299, 0.587, 0.114][i], 0)
  const accent = colors.find(
    (c) => shade(c) > 58 && shade(c) < 167 && Math.max(...rgb(c)) - Math.min(...rgb(c)) > 55,
  )
  const dark = colors.find((c) => shade(c) < 54 && shade(c) > 8)
  const font = fonts[0]
  if (!font && !dark && !accent) throw Error('没有可复用的显式颜色或字体，请改用沿用原版。')
  return {
    theme: { ...(accent && { accent }), ...(dark && { dark }) },
    ...(font && { font, body_font: fonts.at(-1) }),
  }
}

export async function officeStyle(file: OfficeTemplate) {
  const xml =
    (await file.zip
      .file(file.format === 'xlsx' ? 'xl/styles.xml' : 'word/styles.xml')
      ?.async('string')) ?? ''
  const src = [...file.parsed.values()].map((p) => p.xml ?? '').join('') + xml
  const colors = Array.from(
    src.matchAll(/(?:w:color w:val|w:fill|rgb)="(?:FF)?([0-9a-f]{6})"/gi),
    (m) => m[1],
  )
  const fonts = Array.from(
    src.matchAll(/(?:w:eastAsia|w:ascii|<name val)="([^"&]{1,60})"/gi),
    (m) => m[1],
  )
  return palette(colors, fonts)
}
export function canvas(host: HTMLElement) {
  host.style.cssText =
    'display:block;aspect-ratio:16 / 9;overflow:auto;pointer-events:auto;container-type:inline-size;background:white;color:#1d2939;user-select:text'
  const root = host.attachShadow({ mode: 'open' })
  return root
}
