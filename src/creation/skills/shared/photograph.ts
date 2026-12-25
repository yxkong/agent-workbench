import type { MediaInput } from '../../media.ts'

// The shoreline has open sky above the horizon. Keep the title clear of the breaking surf.
export function composePhotograph(g: CanvasRenderingContext2D, input: MediaInput) {
  const { width: w, height: h } = g.canvas
  const portrait = h > w
  const bottom = input.position === 'bottom'
  const centered =
    !input.position || input.position === 'auto'
      ? ['mobile-poster', 'narrative'].includes(input.blueprint)
      : input.position === 'center'
  const left = centered ? w / 2 : w * 0.086
  const width = w * (portrait || centered ? 0.83 : 0.7)
  const title = input.text.trim().split('\n')
  const subtitle = input.caption.trim()
  const size = Math.min(h * 0.137, w * 0.142)
  const font = (n: number) => '500 ' + n + 'px "Songti SC","STSong","Noto Serif CJK SC",serif'
  const textWidth = (s: string, n: number) =>
    g.measureText(s).width + Math.max(0, Array.from(s).length - 1) * n
  function fit(n: number) {
    g.font = font(n)
    const rows: string[] = []
    for (const line of title) {
      let row = ''
      for (const c of line) {
        if (textWidth(row + c, n * 0.15) > width) {
          rows.push(row)
          row = ''
        }
        row += c
      }
      rows.push(row)
    }
    return rows
  }
  let n = Math.floor(size),
    rows = fit(n)
  const limit = portrait ? h * 0.34 : h * 0.3
  while (n > 22 && rows.length * n * 1.18 > limit) {
    n -= 2
    rows = fit(n)
  }
  if (rows.length * n * 1.18 > limit || rows.length > 4) throw Error('标题过长，请缩短或减少换行。')
  const first = h * (bottom ? 0.71 : portrait ? 0.21 : 0.285) - (rows.length - 1) * n * 0.59
  const capSize = Math.min(30, Math.floor(Math.min(w, h) * 0.029))
  g.font = '400 ' + capSize + 'px "PingFang SC",system-ui'
  const capWidth = textWidth(subtitle, 0.18 * capSize)
  if (capWidth > width * 1.55) throw Error('副标题过长，请缩短。')
  function print(s: string, y: number, tracking: number) {
    const natural = textWidth(s, tracking)
    g.save()
    g.translate(left, y)
    g.scale(Math.min(1, width / Math.max(natural, 1)), 1)
    let x = centered ? -natural / 2 : 0
    for (const c of s) {
      g.fillText(c, x, 0)
      x += g.measureText(c).width + tracking
    }
    g.restore()
  }
  return (frame: CanvasImageSource, opacity = 1) => {
    g.drawImage(frame, 0, 0, w, h)
    const grad = g.createLinearGradient(0, bottom ? h : 0, 0, h * (bottom ? 0.37 : 0.63))
    grad.addColorStop(0, 'rgba(4,19,31,.4)')
    grad.addColorStop(0.55, 'rgba(10,28,40,.29)')
    grad.addColorStop(1, 'rgba(4,19,31,0)')
    g.fillStyle = grad
    g.fillRect(0, 0, w, h)
    g.save()
    g.globalAlpha = opacity
    g.fillStyle = '#fff9ec'
    g.textBaseline = 'middle'
    g.font = font(n)
    rows.forEach((s, i) => print(s, first + i * n * 1.18, 0.15 * n))
    if (subtitle) {
      g.font = '400 ' + capSize + 'px "PingFang SC",system-ui'
      print(subtitle, first + (rows.length - 1) * 1.18 * n + 0.65 * n + capSize, 0.18 * capSize)
    }
    g.restore()
  }
}
