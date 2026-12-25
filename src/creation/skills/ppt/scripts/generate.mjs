import { themeFor, titleOf, textWidth, PRESETS } from '../../shared/theme.mjs'

export { PRESETS }

export { presentationGuide } from '../references/brief.mjs'

// A proof pass can reduce the affected text boxes without changing the narrative or other pages.
const corrections = new WeakMap()
function addText(slide, text, options) {
  if (text == null || !String(text)) return
  const value = String(text)
  const factor = corrections.get(slide)?.get(value.replace(/\s/g, ''))
  const fontSize = factor
    ? Math.max(Math.min(12, options.fontSize), Math.floor(options.fontSize * factor))
    : options.fontSize
  slide.addText(value, {
    ...(options.font ? { fontFace: options.font } : {}),
    margin: 0,
    isTextBox: true,
    ...options,
    fontSize,
  })
}
function rect(slide, x, y, w, h, fill, line = fill, radius = false) {
  slide.addShape(radius ? 'roundRect' : 'rect', {
    x,
    y,
    w,
    h,
    fill: { color: fill },
    line: { color: line, transparency: 100 },
    ...(radius ? { rectRadius: 0.12 } : {}),
  })
}
function line(slide, x, y, w, color, width = 1.2) {
  slide.addShape('line', { x, y, w, h: 0, line: { color, width } })
}
function footer(slide, title, index, theme, dark = false) {
  addText(slide, title, {
    x: 0.65,
    y: 7.12,
    w: 10.8,
    h: 0.18,
    fontSize: 9,
    color: dark ? 'B9CBC3' : theme.muted,
    characterSpacing: 0.3,
  })
  addText(slide, String(index).padStart(2, '0'), {
    x: 12.1,
    y: 7.08,
    w: 0.55,
    h: 0.22,
    fontSize: 10,
    bold: true,
    align: 'right',
    color: dark ? 'D8E5DF' : theme.muted,
  })
}
function slideTitle(slide, page, args, theme, index, count) {
  const width = page.layout === 'chart' && page.insight ? 7.4 : 11.85
  if (page.kicker)
    addText(slide, page.kicker, {
      x: 0.7,
      y: 0.35,
      w: Math.min(10.4, width),
      h: 0.26,
      fontSize: 11,
      bold: true,
      color: theme.accent,
      characterSpacing: 1.2,
    })
  if (count > 1 && !(page.layout === 'chart' && page.insight))
    addText(slide, String(index).padStart(2, '0') + '   /   ' + String(count).padStart(2, '0'), {
      x: 11.2,
      y: 0.35,
      w: 1.4,
      h: 0.26,
      align: 'right',
      fontSize: 11,
      bold: true,
      color: theme.muted,
    })
  const title = page.title ?? args.title
  const fontSize = Math.max(18, Math.min(30, Math.floor((width * 132) / textWidth(title))))
  addText(slide, title, {
    x: 0.7,
    y: page.kicker ? 0.72 : 0.58,
    w: width,
    h: 0.62,
    font: theme.title,
    fontSize,
    bold: true,
    color: theme.text,
    valign: 'mid',
    fit: 'shrink',
  })
  if (page.subtitle)
    addText(slide, page.subtitle, {
      x: 0.72,
      y: page.kicker ? 1.4 : 1.18,
      w: width,
      h: 0.42,
      fontSize: 14,
      color: theme.muted,
      fit: 'shrink',
    })
  if (!page.subtitle) line(slide, 0.7, page.kicker ? 1.45 : 1.22, 0.62, theme.accent, 2.4)
}

function cover(slide, page, args, theme, index) {
  // An image is the subject when supplied; otherwise typography carries the cover.
  slide.background = { color: theme.paper }
  const width = page.image ? 6.75 : 11.4
  if (page.image)
    slide.addImage({
      path: page.image,
      x: 8.1,
      y: 0,
      w: 5.23,
      h: 6.9,
      sizing: { type: 'cover', w: 5.23, h: 6.9 },
    })
  addText(slide, page.kicker ?? '方案提案', {
    x: 0.8,
    y: 0.7,
    w: width,
    h: 0.3,
    fontSize: 12,
    bold: true,
    color: theme.accent,
    characterSpacing: 1.2,
  })
  addText(slide, page.title ?? args.title, {
    x: 0.8,
    y: 1.65,
    w: width,
    h: 2.2,
    font: theme.title,
    fontSize: 44,
    bold: true,
    color: theme.dark,
    valign: 'mid',
    fit: 'shrink',
  })
  line(slide, 0.82, 4.14, 0.8, theme.accent, 3)
  addText(slide, page.subtitle ?? '', {
    x: 0.82,
    y: 4.5,
    w: width,
    h: 0.82,
    fontSize: 20,
    color: theme.text,
    valign: 'top',
    fit: 'shrink',
  })
  addText(slide, page.meta ?? '', {
    x: 0.82,
    y: 6.25,
    w: width,
    h: 0.4,
    fontSize: 12,
    color: theme.muted,
  })
  footer(slide, page.footer ?? args.title, index, theme)
}

function bullets(slide, page, theme) {
  const items = page.bullets ?? []
  const columns = page.columns === 1 ? 1 : page.columns === 2 ? 2 : items.length <= 3 ? 1 : 2
  const rows = Math.ceil(items.length / columns)
  const width = columns === 1 ? 11.85 : 5.82
  const height = Math.min(1.5, 4.65 / rows - 0.2)
  items.forEach((item, i) => {
    const col = i % columns,
      row = Math.floor(i / columns)
    const x = 0.72 + col * 6.03,
      y = 2 + row * (height + 0.2)
    line(slide, x, y, width, theme.soft, 1)
    addText(slide, String((page.start ?? 0) + i + 1).padStart(2, '0'), {
      x: x + 0.2,
      y: y + 0.18,
      w: 0.48,
      h: 0.25,
      fontSize: 11,
      bold: true,
      color: theme.accent,
    })
    const title = titleOf(item),
      body = typeof item === 'string' ? '' : (item.text ?? item.body ?? '')
    addText(slide, title, {
      x: x + 0.78,
      y: y + 0.14,
      w: width - 1,
      h: body ? 0.35 : height - 0.28,
      fontSize: 18,
      bold: true,
      color: theme.text,
      valign: 'mid',
      fit: 'shrink',
    })
    if (body)
      addText(slide, body, {
        x: x + 0.78,
        y: y + 0.58,
        w: width - 1,
        h: height - 0.68,
        fontSize: 16,
        color: theme.text,
        valign: 'top',
        fit: 'shrink',
      })
  })
}
function imageSlide(slide, page, theme) {
  const left = page.position === 'left'
  const x = left ? 0.7 : 6.7,
    w = 5.95
  slide.addImage({
    path: page.image,
    x,
    y: 1.65,
    w,
    h: 4.9,
    sizing: { type: page.fit ?? 'contain', w, h: 4.9 },
  })
  const tx = left ? 7.05 : 0.75
  ;(page.bullets ?? []).forEach((item, i) => {
    const y = 1.85 + i * 1.22
    addText(slide, titleOf(item), {
      x: tx,
      y,
      w: 5.45,
      h: 0.4,
      fontSize: 19,
      bold: true,
      color: theme.text,
      fit: 'shrink',
    })
    if (typeof item !== 'string' && item.text)
      addText(slide, item.text, {
        x: tx,
        y: y + 0.48,
        w: 5.45,
        h: 0.6,
        fontSize: 14,
        color: theme.muted,
        fit: 'shrink',
      })
  })
  if (page.caption)
    addText(slide, page.caption, {
      x,
      y: 6.6,
      w,
      h: 0.25,
      fontSize: 10,
      color: theme.muted,
      align: 'center',
    })
}
function comparison(slide, page, theme) {
  const groups = page.groups ?? []
  // Set the argument apart from its two pieces of evidence.
  rect(slide, 0, 0, 5.46, 7.5, theme.dark)
  if (page.kicker)
    addText(slide, page.kicker, {
      x: 0.64,
      y: 0.55,
      w: 4.2,
      h: 0.36,
      fontSize: 13,
      bold: true,
      color: theme.highlight,
    })
  const title = String(page.title ?? '')
  const clauses = title.split(/(?<=[，。？！：])/u)
  const wrap =
    textWidth(title) > 16 && clauses.length === 2 && clauses.every((c) => c && textWidth(c) <= 24)
  const size = wrap
    ? Math.min(35, Math.floor(570 / Math.max(...clauses.map(textWidth))))
    : textWidth(title) > 44
      ? 27
      : 35
  addText(slide, wrap ? clauses.join('\n') : title, {
    x: 0.64,
    y: 1.36,
    w: 4.24,
    h: 3.05,
    font: theme.title,
    fontSize: size,
    bold: true,
    color: 'FFFFFF',
    valign: 'middle',
    fit: 'shrink',
  })
  line(slide, 0.66, 4.91, 0.7, theme.highlight, 3)
  addText(slide, page.subtitle, {
    x: 0.66,
    y: 5.25,
    w: 4.1,
    h: 1.54,
    fontSize: 15,
    color: theme.soft,
    valign: 'top',
    fit: 'shrink',
  })
  for (const [i, group] of groups.entries()) {
    const y = 0.78 + i * 3.23
    if (i) line(slide, 6.12, 3.73, 6.46, theme.soft, 1.4)
    addText(slide, group.title, {
      x: 6.12,
      y,
      w: 6.42,
      h: 0.54,
      fontSize: 23,
      bold: true,
      color: i ? theme.accent : theme.text,
      fit: 'shrink',
    })
    const sub = group.subtitle
    if (sub)
      addText(slide, sub, {
        x: 6.14,
        y: y + 0.61,
        w: 6.4,
        h: 0.36,
        fontSize: 13,
        color: theme.muted,
        fit: 'shrink',
      })
    const list = group.bullets ?? []
    const top = sub ? 1.1 : 0.76,
      step = Math.min(0.62, (2.82 - top) / list.length)
    list.forEach((text, n) =>
      addText(slide, text, {
        x: 6.14,
        y: y + top + n * step,
        w: 6.4,
        h: step,
        fontSize: list.length > 3 ? 14 : 16,
        color: theme.text,
        fit: 'shrink',
      }),
    )
  }
}
function timeline(slide, page, theme) {
  const items = page.steps ?? page.bullets ?? []
  if (!items.length) throw new Error('Timeline requires steps')
  const step = 11.8 / items.length
  const active = page.active ?? items.length - 1
  const size = Math.min(
    30,
    Math.max(
      17,
      Math.floor(((step - 0.22) * 120) / Math.max(1, ...items.map((i) => textWidth(titleOf(i))))),
    ),
  )
  line(slide, 0.8, 3.3, 11.65, theme.muted, 1.6)
  items.forEach((item, i) => {
    const x = 0.8 + i * step,
      body = typeof item === 'string' ? '' : (item.text ?? item.body)
    const color = i === active ? theme.highlight : 'FFFFFF'
    slide.addShape('ellipse', {
      x,
      y: 3.19,
      w: 0.22,
      h: 0.22,
      fill: { color },
      line: { color: theme.dark, width: 1 },
    })
    addText(slide, item.phase ?? item.time ?? String(i + 1), {
      x,
      y: 2.44,
      w: step - 0.2,
      h: 0.42,
      fontSize: 14,
      bold: true,
      color,
    })
    addText(slide, titleOf(item), {
      x,
      y: 3.64,
      w: step - 0.22,
      h: 0.93,
      fontSize: size,
      bold: true,
      color,
      fit: 'shrink',
    })
    addText(slide, body, {
      x,
      y: 4.88,
      w: step - 0.3,
      h: 1.44,
      fontSize: 14,
      color: theme.soft,
      valign: 'top',
      fit: 'shrink',
    })
  })
}
function kpis(slide, page, theme) {
  const items = page.kpis ?? []
  const width = 11.88 / items.length
  const longest = Math.max(1, ...items.map((item) => textWidth(item.value)))
  const size = Math.min(68, Math.max(17, Math.floor(((width - 0.48) * 112) / longest)))
  items.forEach((item, i) => {
    const x = 0.72 + i * width
    line(slide, x, 2.12, width - 0.28, i ? theme.soft : theme.accent, 2)
    addText(slide, item.value, {
      x,
      y: 2.33,
      w: width - 0.35,
      h: 1.34,
      fontSize: size,
      bold: true,
      color: i ? theme.text : theme.accent,
      fit: 'shrink',
    })
    addText(slide, item.label, {
      x,
      y: 3.98,
      w: width - 0.29,
      h: 0.53,
      fontSize: 17,
      bold: true,
      color: theme.text,
      fit: 'shrink',
    })
    addText(slide, item.note, {
      x,
      y: 4.66,
      w: width - 0.32,
      h: 0.64,
      fontSize: 13,
      color: theme.muted,
      valign: 'top',
      fit: 'shrink',
    })
  })
  if (page.insight) {
    rect(slide, 0, 5.72, 13.333, 1.78, theme.dark)
    addText(slide, page.insight, {
      x: 0.73,
      y: 5.94,
      w: 11.85,
      h: 1.28,
      fontSize: 19,
      bold: true,
      color: 'FFFFFF',
      fit: 'shrink',
    })
  }
}
function chartSlide(slide, page, theme) {
  const chart = page.chart
  if (!chart?.series?.length) throw new Error('Chart requires series')
  const names = chart.categories ?? []
  const series = chart.series.map((item) => ({
    name: item.name,
    labels: item.labels ?? names,
    values: item.values,
  }))
  if (
    series.some(
      ({ labels, values }) =>
        !Array.isArray(labels) ||
        !labels.length ||
        !Array.isArray(values) ||
        values.length !== labels.length ||
        !values.every(Number.isFinite),
    )
  ) {
    throw new Error('Chart needs one numeric value per category in each series')
  }
  slide.addChart(chart.type ?? 'bar', series, {
    x: 0.7,
    y: 2.08,
    w: page.insight ? 7.42 : 11.85,
    h: 4.42,
    barDir: chart.direction === 'horizontal' ? 'bar' : 'col',
    chartColors: [theme.accent, theme.highlight, theme.muted, '85A99B', 'C4B49A'],
    showLegend: series.length > 1,
    legendPos: 'b',
    legendFontFace: theme.body,
    legendFontSize: 12,
    catAxisLabelFontFace: theme.body,
    catAxisLabelFontSize: 12,
    valAxisLabelFontFace: theme.body,
    valAxisLabelFontSize: 11,
    showValue: chart.values !== false,
    dataLabelFontFace: theme.body,
    dataLabelFontSize: 14,
    dataLabelColor: theme.text,
    valGridLine: { color: 'E7EAE8' },
    catGridLine: { style: 'none' },
    valAxisLineShow: false,
    showTitle: false,
    border: { pt: 0, color: 'FFFFFF' },
    plotArea: { fill: { color: 'FFFFFF' } },
    ...(chart.type === 'pie' || chart.type === 'doughnut'
      ? { holeSize: chart.type === 'doughnut' ? 58 : 0, showPercent: true, dataLabelPosition: 'outEnd' }
      : {}),
  })
  if (page.insight) {
    rect(slide, 8.65, 0, 4.683, 7.5, theme.dark)
    addText(slide, page.insight_title ?? '读数', {
      x: 9.19,
      y: 1.62,
      w: 3.55,
      h: 0.4,
      fontSize: 16,
      bold: true,
      color: theme.highlight,
    })
    addText(slide, page.insight, {
      x: 9.19,
      y: 2.42,
      w: 3.55,
      h: 4.16,
      fontSize: 18,
      valign: 'top',
      lineSpacingMultiple: 1.25,
      color: 'FFFFFF',
      fit: 'shrink',
    })
  }
  if (page.source)
    addText(slide, `来源：${page.source}`, {
      x: 0.75,
      y: 6.72,
      w: 8,
      h: 0.2,
      fontSize: 9,
      color: theme.muted,
    })
}
function tableSlide(slide, page, theme) {
  const rows = page.table
  if (!rows?.length || rows.some((row) => row.length !== rows[0].length))
    throw new Error('Table rows must have equal columns')
  const compact = rows.length <= 4 && rows[0].length <= 4
  const rowH = compact ? [0.78, ...rows.slice(1).map(() => 1.08)] : Math.min(0.65, 4.5 / rows.length)
  const header = rows[0].map((text) => ({
    text: String(text),
    options: { bold: true, color: 'FFFFFF', fill: { color: theme.dark }, fontSize: 14, align: 'left' },
  }))
  const body = rows.slice(1).map((row, i) => {
    const total = i === rows.length - 2 && /^(合计|总计|total)$/i.test(String(row[0]).trim())
    return row.map((text, col) => ({
      text: String(text),
      options: {
        color: theme.text,
        bold: total || (compact && col === 0),
        fill: { color: total ? theme.soft : i % 2 ? theme.paper : 'FFFFFF' },
        fontSize: compact ? 14 : 13,
      },
    }))
  })
  slide.addTable([header, ...body], {
    x: 0.72,
    y: compact ? 2.28 : 1.9,
    w: 11.85,
    rowH,
    border: { type: 'solid', pt: 0.6, color: theme.soft },
    margin: compact ? 0.18 : 0.12,
    valign: 'middle',
    autoPage: false,
  })
  if (page.source)
    addText(slide, `来源：${page.source}`, {
      x: 0.75,
      y: 6.62,
      w: 11.5,
      h: 0.2,
      fontSize: 9,
      color: theme.muted,
    })
}
function statement(slide, page, theme) {
  slide.background = { color: theme.dark }
  addText(slide, page.kicker ?? '核心判断', {
    x: 0.8,
    y: 0.75,
    w: 4,
    h: 0.35,
    fontSize: 13,
    bold: true,
    color: theme.highlight,
    characterSpacing: 1.5,
  })
  addText(slide, page.title, {
    x: 0.8,
    y: 1.55,
    w: 11.5,
    h: page.quote && page.subtitle ? 1.9 : 2.25,
    fontSize: 36,
    bold: true,
    color: 'FFFFFF',
    valign: 'mid',
    fit: 'shrink',
  })
  line(slide, 0.83, 4.18, 0.85, theme.highlight, 3)
  addText(slide, page.subtitle, {
    x: 0.83,
    y: page.quote ? 3.56 : 4.65,
    w: 10.8,
    h: page.quote ? 0.5 : 0.8,
    fontSize: page.quote ? 16 : 20,
    color: theme.soft,
    fit: 'shrink',
  })
  if (page.quote)
    addText(slide, `“${page.quote}”`, {
      x: 0.83,
      y: 4.7,
      w: 10.7,
      h: 1.3,
      fontSize: 25,
      color: 'FFFFFF',
      italic: true,
      fit: 'shrink',
    })
  if (page.attribution)
    addText(slide, `—— ${page.attribution}`, {
      x: 0.85,
      y: 6.25,
      w: 8,
      h: 0.35,
      fontSize: 14,
      color: theme.highlight,
    })
}
function ending(slide, page, theme, index, args) {
  slide.background = { color: theme.dark }
  rect(slide, 0, 5.85, 13.333, 1.65, theme.accent)
  addText(slide, page.title ?? '下一步', {
    x: 0.8,
    y: 1.05,
    w: 11.6,
    h: 0.95,
    fontSize: 38,
    bold: true,
    color: 'FFFFFF',
  })
  addText(slide, page.subtitle ?? '', {
    x: 0.82,
    y: 2.25,
    w: 10.8,
    h: 0.8,
    fontSize: 20,
    color: 'D8E4DE',
    fit: 'shrink',
  })
  ;(page.bullets ?? []).forEach((text, i) =>
    addText(slide, text, {
      x: 0.85,
      y: 3.4 + i * 0.55,
      w: 10.8,
      h: 0.42,
      fontSize: 17,
      color: 'FFFFFF',
      bullet: { code: '25AA' },
    }),
  )
  addText(slide, page.meta ?? args.title, {
    x: 0.82,
    y: 6.32,
    w: 11.6,
    h: 0.4,
    fontSize: 14,
    color: 'FFFFFF',
  })
  footer(slide, page.footer ?? args.title, index, theme, true)
}

// Split at semantic boundaries. Keep the chart, narrative and table editable.
export function paginate(page) {
  const layout =
    page.layout ??
    (page.chart
      ? 'chart'
      : page.table
        ? 'table'
        : page.image
          ? 'image'
          : page.kpis
            ? 'kpi'
            : page.steps
              ? 'timeline'
              : page.groups
                ? 'comparison'
                : 'bullets')
  const table = layout === 'table'
  const content = table
    ? page.table?.slice(1)
    : ['bullets', 'agenda'].includes(layout)
      ? page.bullets
      : null
  const limit = table ? 7 : page.columns === 1 ? 3 : 6
  if (!content || content.length <= limit) return [{ ...page, layout }]
  const pages = []
  for (let i = 0; i < content.length; i += limit) {
    const chunk = content.slice(i, i + limit)
    const count = Math.ceil(content.length / limit)
    pages.push({
      ...page,
      layout,
      kicker: [page.kicker, pages.length + 1 + ' / ' + count].filter(Boolean).join('    '),
      ...(table ? { table: [page.table[0], ...chunk] } : { bullets: chunk, start: i }),
    })
  }
  return pages
}

export function buildPresentation(args, pptx, imagePath, adjustments) {
  const theme = themeFor(args)
  pptx.layout = 'LAYOUT_WIDE'
  pptx.subject = args.title
  pptx.title = args.title
  pptx.lang = 'zh-CN'
  pptx.theme = { headFontFace: theme.title, bodyFontFace: theme.body, lang: 'zh-CN' }
  const slides = (args.slides ?? []).flatMap(paginate)
  if (!slides.length) throw new Error('At least one slide is required')
  for (const [index, page] of slides.entries()) {
    const slide = pptx.addSlide()
    const { layout } = page
    if (adjustments?.has(index)) corrections.set(slide, adjustments.get(index))
    const dark = layout === 'timeline'
    if (layout !== 'cover' && layout !== 'statement' && layout !== 'ending')
      slide.background = { color: dark ? theme.dark : 'FFFFFF' }
    const header =
      !['chart', 'kpi'].includes(layout) && page.insight
        ? { ...page, subtitle: [page.subtitle, page.insight].filter(Boolean).join('  ') }
        : page
    if (!['cover', 'statement', 'ending', 'comparison', 'quote'].includes(layout)) {
      slideTitle(
        slide,
        header,
        args,
        dark ? { ...theme, accent: theme.highlight, text: 'FFFFFF', muted: theme.soft } : theme,
        index + 1,
        slides.length,
      )
    }
    const local = page.image ? { ...page, image: imagePath(page.image) } : page
    switch (layout) {
      case 'cover':
        cover(slide, local, args, theme, index + 1)
        break
      case 'image':
        imageSlide(slide, local, theme)
        break
      case 'comparison':
        comparison(slide, header, theme)
        break
      case 'timeline':
        timeline(slide, local, theme)
        break
      case 'kpi':
        kpis(slide, local, theme)
        break
      case 'chart':
        chartSlide(slide, local, theme)
        break
      case 'table':
        tableSlide(slide, local, theme)
        break
      case 'statement':
        statement(slide, local, theme)
        break
      case 'quote':
        statement(slide, { ...local, kicker: page.kicker ?? '观点' }, theme)
        break
      case 'ending':
        ending(slide, local, theme, index + 1, args)
        break
      case 'bullets':
      case 'agenda':
        bullets(slide, local, theme)
        break
      default:
        throw new Error(`Unknown slide layout: ${layout}`)
    }
    if (['statement', 'quote'].includes(layout))
      footer(slide, page.footer ?? args.title, index + 1, theme, true)
    if (page.notes) slide.addNotes(page.notes)
  }
  return pptx
}
