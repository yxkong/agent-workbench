import { png } from './engine'

// The example is drawn locally and goes through exactly the same pipeline as a selected file.
export async function example() {
  const c = document.createElement('canvas')
  c.width = 1600
  c.height = 1000
  const g = c.getContext('2d')!
  g.scale(2, 2)
  function grad(y: number, end: number, ...colors: string[]) {
    const gradient = g.createLinearGradient(0, y, 0, end)
    colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color))
    return gradient
  }
  function shape(d: string, color: string | CanvasGradient) {
    g.fillStyle = color
    g.fill(new Path2D(d))
  }
  let seed = 232
  function rand() {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  g.fillStyle = grad(0, 314, '#6086b5', '#adaed0', '#fed1b6', '#ffdd9f')
  g.fillRect(0, 0, 800, 500)
  for (let i = 0; i < 42; i++) {
    const x = rand() * 800,
      y = rand() * 170 + 25,
      w = rand() * 150
    g.fillStyle = 'rgba(255,239,215,0.22)'
    g.beginPath()
    g.ellipse(x, y, w, rand() * 1.9, 0, 0, 7)
    g.fill()
  }
  const halo = g.createRadialGradient(467, 199, 45, 467, 199, 185)
  halo.addColorStop(0, '#ffdfa9')
  halo.addColorStop(1, '#ffa38800')
  g.fillStyle = halo
  g.fillRect(210, 0, 520, 400)
  g.fillStyle = '#fff8d8'
  g.beginPath()
  g.arc(467, 199, 58, 0, 7)
  g.fill()
  shape(
    'M0 293L120 220 260 260 325 216 349 225 388 210 449 246 507 225 548 200 605 234 674 184 800 281V326H0Z',
    grad(189, 319, '#af8f9f', '#ffc095'),
  )
  shape(
    'M0 157L97 192 148 148 201 205 220 210 245 233 297 246 345 268 419 284 455 309H0Z',
    grad(146, 312, '#6e7399', '#da9d9e'),
  )
  shape(
    'M800 120L740 149 710 167 670 175 639 208 571 231 536 250 463 273 426 300 800 323Z',
    grad(120, 309, '#586495', '#c08f9e'),
  )
  shape(
    'M0 204L84 231 144 219 188 246 272 264 301 280 386 298 419 309H0Z',
    grad(203, 325, '#434f80', '#a58799'),
  )
  g.fillStyle = grad(300, 502, '#ffd9a6', '#eeaaa0', '#8a91b4', '#476695')
  g.fillRect(0, 300, 800, 200)
  for (let i = 0; i < 800; i++) {
    const y = rand() * 194
    g.fillStyle = i % 2 ? '#fff0c073' : '#5e629321'
    g.fillRect(rand() * 800, 301 + y, rand() * 42, rand() * 1.5)
    if (i % 3 === 0) {
      g.fillStyle = '#fff5c8a6'
      g.fillRect(465 + (rand() - 0.5) * (35 + y * 0.85), 301 + y, rand() * 18, 1.7)
    }
  }
  shape('M800 208L730 217 672 246 608 258 576 283 510 304 800 314Z', '#575783')
  shape('M0 242L114 268 210 316 332 331 0 348Z', '#414871')
  function pine(x: number, y: number, h: number, color: string) {
    g.fillStyle = color
    g.fillRect(x - h * 0.016, y - h, h * 0.032, h)
    for (let j = 1; j < 13; j++) {
      const cy = y - h + j * h * 0.067
      g.beginPath()
      g.moveTo(x, cy - h * 0.16)
      g.lineTo(x - h * j * 0.012, cy + h * 0.064)
      g.lineTo(x, cy)
      g.lineTo(x + h * j * 0.012, cy + h * 0.05)
      g.fill()
    }
  }
  for (let i = 0; i < 200; i++) {
    const x = rand() * 220
    pine(x, 318 - (220 - x) * 0.24, rand() * 29, '#414871')
  }
  shape('M800 275Q688 317 636 336L544 356 800 372Z', '#303c63')
  for (let i = 0; i < 140; i++) {
    const x = 620 + rand() * 180
    pine(x, 350 - (x - 620) * 0.34, rand() * (x - 570) * 0.35, '#303c63')
  }
  shape('M386 364l51 -2 -11 7h-32z M408 360v-54l-18 54Z M411 322l16 37h-16Z', '#353859')
  shape('M409 314v45h-18Z', '#fff5d0')
  shape('M0 330Q115 360 165 411L490 500H0Z M800 385L501 500H800Z', '#1a294e')
  for (let i = 0; i < 95; i++) {
    const x = rand() * 274
    pine(x, 352 + 0.47 * x, (0.32 + rand() * 0.8) * (213 - x * 0.65), '#1a294e')
    pine(800 - x * 0.68, 408 + x * 0.38, (0.3 + rand() * 0.9) * (135 - x * 0.46), '#1a294e')
  }
  for (const [x, y, s] of [
    [306, 124, 1],
    [338, 110, 0.6],
    [360, 132, 0.65],
    [274, 106, 0.5],
  ]) {
    g.save()
    g.translate(x, y)
    g.scale(s, s)
    shape('M-13 -4Q-3 -4 0 2Q6 -5 14 -4Q5 -2 0 6Q-4 0 -13 -4', '#454666')
    g.restore()
  }
  return new File([await png(c)], '暮色湖畔.png', { type: 'image/png' })
}
