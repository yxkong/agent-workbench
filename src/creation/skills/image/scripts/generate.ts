import { decode, dimensions } from '../../../../imaging/engine.ts'
import blueprintCatalog from '../assets/prompt-blueprints.json' with { type: 'json' }
import { composePhotograph } from '../../shared/photograph.ts'
import type { MediaInput } from '../../../media.ts'

export const { blueprints } = blueprintCatalog
export const looks = ['日落', '海岸', '夜色']
const inks = [
  ['#fff2d9', '#ee8f59', '#d96139', '#9f3e2b', '#5e2735', '#241d31'],
  ['#f9f4d7', '#a4d9ce', '#69b2b2', '#347589', '#184752', '#0b2e31'],
  ['#b3d2ec', '#5f80a7', '#4f6b93', '#2b4265', '#212e4d', '#101832'],
]
async function scene(input: MediaInput) {
  const canvas = document.createElement('canvas')
  const plan = blueprints.find((b) => b.id === input.blueprint)!
  const [x, y] = input.aspect.split(':').map(Number)
  const unit = Math.floor(1600 / Math.max(x, y))
  const w = (canvas.width = unit * x)
  const h = (canvas.height = unit * y)
  const g = canvas.getContext('2d')!
  const colors = inks[looks.indexOf(input.style)] ?? inks[0]
  const photo = input.file ? await decode(input.file) : undefined
  if (!photo && input.style === '实拍') {
    const source = new Image()
    source.src = (await import('../shore.jpg')).default
    await source.decode()
    const frame = document.createElement('canvas')
    frame.width = w
    frame.height = h
    const scale = Math.max(w / source.naturalWidth, h / source.naturalHeight)
    const dw = scale * source.naturalWidth,
      dh = scale * source.naturalHeight
    frame.getContext('2d')!.drawImage(source, (w - dw) * (h > w ? 0.88 : 0.6), (h - dh) * 0.5, dw, dh)
    const draw = composePhotograph(g, input)
    return { canvas, paint: () => draw(frame), w, h, plan }
  }
  const panel = !!photo && ['infographic', 'architecture', 'product-hero'].includes(plan.id)
  const side = panel && w > h
  const top =
    plan.id === 'mobile-poster' || (!panel && ['infographic', 'architecture'].includes(plan.id))
  const centered = !side && ['portrait', 'mobile-poster', 'product-hero', 'narrative'].includes(plan.id)
  const margin = 0.071 * w
  const width = side ? w * 0.325 : w - 2 * margin
  const anchor = centered ? w * 0.5 : margin
  function paint(progress = 1) {
    if (photo && panel) {
      const boxW = side ? w * 0.54 : w * 0.9,
        boxH = side ? h * 0.91 : h * 0.59
      const scale = Math.min(boxW / photo.naturalWidth, boxH / photo.naturalHeight)
      const iw = scale * photo.naturalWidth,
        ih = scale * photo.naturalHeight
      g.fillStyle = colors[5]
      g.fillRect(0, 0, w, h)
      g.drawImage(
        photo,
        (side ? w * 0.695 : w * 0.5) - iw / 2,
        (side ? h * 0.5 : h * 0.33) - ih / 2,
        iw,
        ih,
      )
    } else if (photo) {
      const scale = Math.max(w / photo.naturalWidth, h / photo.naturalHeight)
      const iw = scale * photo.naturalWidth,
        ih = scale * photo.naturalHeight
      g.drawImage(photo, (w - iw) / 2, (h - ih) / 2, iw, ih)
      const shade = g.createLinearGradient(0, 0, 0, h)
      shade.addColorStop(0, top ? 'rgba(0,0,0,.85)' : 'rgba(0,0,0,.18)')
      shade.addColorStop(top ? 0.5 : 0.34, 'rgba(0,0,0,.02)')
      shade.addColorStop(1, 'rgba(0,0,0,.78)')
      g.fillStyle = shade
      g.fillRect(0, 0, w, h)
    } else {
      const sky = g.createLinearGradient(0, 0, 0, h * 0.73)
      sky.addColorStop(0, colors[0])
      sky.addColorStop(0.96, colors[1])
      g.fillStyle = sky
      g.fillRect(0, 0, w, h)
      g.fillStyle = '#fff6ce'
      g.beginPath()
      g.arc(
        (centered ? 0.5 : 0.735) * w,
        (0.35 - 0.1 * progress + (top ? 0.09 : 0)) * h,
        Math.min(w, h) * 0.145,
        0,
        2 * Math.PI,
      )
      g.fill()
      for (let layer = 0; layer < 4; layer++) {
        g.beginPath()
        g.moveTo(0, h)
        for (let i = 0; i <= w; i++) {
          const t = i / w + 0.025 * progress * (layer + 1)
          const ridge =
            Math.sin(6 * t + layer * 0.95) * 0.078 +
            Math.sin(11 * t - 2 * layer) * 0.045 +
            Math.cos(20 * t + layer) * 0.009 +
            Math.sin(58 * t + layer * 0.8) * 0.004
          g.lineTo(i, h * (0.362 + 0.111 * layer + ridge))
        }
        g.lineTo(w, h)
        g.closePath()
        g.fillStyle = colors[layer + 2]
        g.fill()
      }
    }
    g.fillStyle = top && !photo ? colors[5] : '#fff9eb'
    g.save()
    g.globalAlpha = Math.min(1, progress * 5 + 0.08)
    g.translate(0, Math.pow(Math.max(0, 1 - progress * 3), 3) * h * 0.065)
    g.textAlign = centered ? 'center' : 'left'
    const title = input.text.trim()
    const lines = title.split('\n')
    let size = Math.min(w * 0.101, h * (top ? 0.084 : 0.113))
    function fit(line: string, font: string, n: number) {
      g.font = '600 ' + n + 'px ' + font
      const measured = g.measureText(line).width
      return Math.floor(n * Math.min(1, width / Math.max(1, measured)))
    }
    for (const line of lines) size = Math.min(size, fit(line, '"Songti SC",serif', size))
    if (size < 0.027 * w || lines.length > 2) throw Error('标题过长，请缩短或手动分成两行。')
    g.font = '600 ' + size + 'px "Songti SC",serif'
    const baseline = top ? h * 0.135 + (lines.length - 1) * size * 1.14 : side ? h * 0.51 : h * 0.807
    for (let i = 0; i < lines.length; i++)
      g.fillText(lines[i], anchor, baseline - (lines.length - i - 1) * size * 1.14)
    if (input.caption) {
      const foot = fit(input.caption, 'system-ui', Math.min(h * 0.042, w * 0.035))
      if (foot < 14) throw Error('副标题过长，请缩短。')
      g.font = '400 ' + foot + 'px system-ui'
      g.fillStyle = '#fff9eb'
      g.fillText(input.caption, anchor, h * (side ? 0.63 : 0.905))
    }
    g.restore()
  }
  return { canvas, paint, w, h, plan }
}
export async function generate(input: MediaInput, signal: AbortSignal) {
  const { canvas, paint, w, h, plan } = await scene(input)
  signal.throwIfAborted()
  paint()
  const blob = await new Promise<Blob>((ok, no) =>
    canvas.toBlob((b) => (b ? ok(b) : no(Error('图片导出失败'))), 'image/png'),
  )
  const decoded = await dimensions(blob)
  if (decoded.width !== w || decoded.height !== h) throw Error('图片尺寸不一致')
  return { blob, info: 'PNG · ' + w + ' × ' + h + ' · ' + plan.use }
}
