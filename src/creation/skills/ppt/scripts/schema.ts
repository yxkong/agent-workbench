import {
  arr,
  bool,
  compile,
  int,
  lit,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  type Static,
} from '@earendil-works/pi-schema'
import { PRESETS, paginate } from './generate.mjs'

// Chat accepts slide content only. File paths, template operations and image access belong to the host.
const text = str({ pattern: '\\S' })
const value = union([str(), num()])
const heading = {
  title: text,
  kicker: opt(str()),
  subtitle: opt(str()),
  notes: opt(str()),
  footer: opt(str()),
}
const content = { ...heading, insight: opt(str()) }
const point = obj({ title: text, text: opt(str()) })
const group = obj({
  title: text,
  subtitle: opt(str()),
  bullets: arr(text, { minItems: 1, maxItems: 5 }),
})
const chart = obj({
  type: oneOf(['bar', 'line', 'pie', 'doughnut', 'area']),
  categories: arr(text, { minItems: 1, maxItems: 60 }),
  series: arr(obj({ name: text, values: arr(num(), { minItems: 1, maxItems: 60 }) }), {
    minItems: 1,
    maxItems: 10,
  }),
  direction: opt(oneOf(['horizontal', 'vertical'])),
  values: opt(bool()),
})
const page = union([
  obj({ ...heading, layout: lit('cover'), meta: opt(str()) }),
  obj({ ...heading, layout: lit('statement') }),
  obj({ ...heading, layout: lit('quote'), quote: text, attribution: opt(str()) }),
  obj({
    ...content,
    layout: oneOf(['bullets', 'agenda']),
    bullets: arr(union([text, point]), { minItems: 1 }),
    columns: opt(oneOf([1, 2])),
    start: opt(int({ minimum: 0 })),
  }),
  obj({ ...content, layout: lit('comparison'), groups: arr(group, { minItems: 2, maxItems: 2 }) }),
  obj({
    ...content,
    layout: lit('timeline'),
    steps: arr(obj({ title: text, phase: opt(str()), text: opt(str()) }), { minItems: 1, maxItems: 6 }),
    active: opt(int({ minimum: 0, maximum: 5 })),
  }),
  obj({
    ...content,
    layout: lit('kpi'),
    kpis: arr(obj({ value, label: text, note: opt(str()) }), { minItems: 1, maxItems: 4 }),
  }),
  obj({
    ...content,
    layout: lit('chart'),
    chart,
    insight_title: opt(str()),
    source: opt(str()),
  }),
  obj({
    ...content,
    layout: lit('table'),
    table: arr(arr(value, { minItems: 1, maxItems: 10 }), { minItems: 2 }),
    source: opt(str()),
  }),
  obj({ ...heading, layout: lit('ending'), meta: opt(str()), bullets: opt(arr(text, { maxItems: 4 })) }),
])
const schema = obj({
  title: text,
  preset: opt(oneOf(Object.keys(PRESETS))),
  slides: arr(page, { minItems: 1, maxItems: 50 }),
})
const valid = compile(schema)
export type Presentation = Static<typeof schema>

export function structuredSlides(body: string): Presentation | undefined {
  if (!body.trimStart().startsWith('{')) return
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    throw Error('演示文稿结构不完整，请重新生成。')
  }
  if (!valid.check(data))
    throw Error('请核对演示文稿的版式和数据。聊天仅接受页面内容，不读取路径或外部素材。')
  const slides = data.slides.flatMap((s) => paginate(s))
  if (slides.length > 50) throw Error('请把演示文稿控制在 1 至 50 页')
  for (const [i, s] of slides.entries()) {
    if (s.layout === 'table' && s.table.some((r) => r.length !== s.table[0].length))
      throw Error('第 ' + (i + 1) + ' 页表格列数不一致。')
    if (
      s.layout === 'chart' &&
      s.chart.series.some((r) => r.values.length !== s.chart.categories.length)
    )
      throw Error('第 ' + (i + 1) + ' 页图表数值与分类数量不一致。')
  }
  return { ...data, slides }
}

export function outline(deck: Presentation) {
  return deck.slides
    .map((s) => {
      const lines = [s.kicker, '## ' + s.title, s.subtitle]
      if ('insight' in s) lines.push(s.layout === 'chart' ? s.insight_title : undefined, s.insight)
      switch (s.layout) {
        case 'comparison':
          for (const g of s.groups)
            lines.push('**' + g.title + '**', g.subtitle, ...g.bullets.map((t) => '- ' + t))
          break
        case 'timeline':
          for (const step of s.steps)
            lines.push('- ' + [step.phase, step.title, step.text].filter(Boolean).join(' · '))
          break
        case 'kpi':
          for (const k of s.kpis)
            lines.push('- ' + [k.label, k.value, k.note].filter((v) => v !== undefined).join(' · '))
          break
        case 'chart':
          for (const series of s.chart.series)
            lines.push(
              '**' + series.name + '**',
              ...series.values.map((v, i) => '- ' + s.chart.categories[i] + ' · ' + v),
            )
          lines.push(s.source)
          break
        case 'table':
          lines.push(...s.table.map((r) => r.join('  |  ')), s.source)
          break
        case 'quote':
          lines.push(s.quote, s.attribution)
          break
        case 'cover':
          lines.push(s.meta)
          break
        case 'statement':
          break
        default:
          for (const b of s.bullets ?? [])
            lines.push(
              '- ' + (typeof b === 'string' ? b : [b.title, b.text].filter(Boolean).join(' · ')),
            )
          if (s.layout === 'ending') lines.push(s.meta)
      }
      return lines.filter(Boolean).join('\n')
    })
    .join('\n\n')
}
