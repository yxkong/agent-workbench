import { decode } from '../../../../imaging/engine.ts'
import type { MediaInput } from '../../../media.ts'
import indigo from '../design/indigo-porcelain.css?raw'
import dune from '../design/dune.css?raw'
import swiss from '../design/swiss-ikb.css?raw'

const { cos, sin, PI } = Math
const ease = (p: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, p)), 3)

export async function titleScene(input: MediaInput) {
  const canvas = document.createElement('canvas')
  const w = (canvas.width = 1280),
    h = (canvas.height = 720)
  const g = canvas.getContext('2d')!
  const night = input.style === '夜色',
    sand = input.style === '日落'
  const sheet = night ? swiss : sand ? dune : indigo
  const token = (name: string) => sheet.match(new RegExp('--' + name + ':\\s*([^;]+)'))![1].trim()
  const paper = token('surface'),
    ink = token('text'),
    accent = token('accent')
  const beat = parseFloat(token('dur-base')) / 1000
  const photo = input.file ? await decode(input.file) : null
  const label = night ? paper : ink
  const face = night
    ? '300 @px "Helvetica Neue","PingFang SC",sans-serif'
    : '700 @px "Songti SC","STSong",serif'
  const family = (size: number) => face.replace('@', String(size))
  const title = input.text.trim()
  const max = photo ? 502 : 620
  function lines(size: number) {
    g.font = family(size)
    const result: string[] = []
    for (const row of title.split('\n')) {
      let text = ''
      for (const c of row) {
        if (g.measureText(text + c).width + Array.from(text).length * size * 0.08 > max) {
          result.push(text)
          text = ''
        }
        text += c
      }
      result.push(text)
    }
    return result
  }
  let size = 136,
    rows = lines(size)
  while (rows.length * size * 1.15 > 264 && size > 32) rows = lines((size -= 2))
  if (rows.length * size * 1.15 > 264) throw Error('标题分行过多，请合并部分行。')
  const caption = input.caption.trim()
  g.font = '400 26px system-ui'
  const small = Math.min(26, Math.floor((26 * max) / Math.max(g.measureText(caption).width, 1)))
  if (small < 15) throw Error('副标题过长，请缩短。')
  // Fixed paper fibres. Stable grain avoids inter-frame flicker.
  const grain = document.createElement('canvas')
  grain.width = w
  grain.height = h
  const ctx = grain.getContext('2d')!
  const raster = ctx.createImageData(w, h)
  let seed = 1447
  function random() {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647
  }
  for (let i = 0; i < raster.data.length; i += 4) {
    const k = random() > 0.52 ? 0 : 255
    raster.data.set([k, k, k, random() * 23], i)
  }
  ctx.putImageData(raster, 0, 0)
  function disc(x: number, y: number, r: number, color: string) {
    g.fillStyle = color
    g.beginPath()
    g.arc(x, y, r, 0, PI * 2)
    g.fill()
  }
  function print(t: number, p: number) {
    const sunY = 305 - 65 * ease(t / 2.5) - 24 * p
    const vermilion = sand ? '#c74c22' : '#df4730'
    const sky = g.createLinearGradient(0, 0, 0, 530)
    sky.addColorStop(0, paper)
    sky.addColorStop(0.85, sand ? '#ffdca8' : '#faedd6')
    g.fillStyle = sky
    g.fillRect(0, 0, w, h)
    disc(957, sunY, 131, vermilion)
    g.save()
    g.clip()
    g.fillStyle = '#ffac62'
    for (let j = 0; j < 28; j++) g.fillRect(820, sunY + j * 5, 270, j * 0.11)
    g.restore()
    // Wind and changing wing angles at different depths.
    for (let j = 0; j < 7; j++) {
      const x = 640 + j * 43 + 55 * p,
        y = 150 + (j % 3) * 19 - 12 * j + sin(t * 1.8 + j) * 6
      const r = 10 + 6 * cos(j * 4),
        b = sin(t * 5 + j) * 0.42 - 0.32
      g.save()
      g.translate(x, y)
      g.rotate(0.23 * sin(j * 4))
      g.scale(r, r)
      g.fillStyle = ink
      g.beginPath()
      g.moveTo(-1, b)
      g.quadraticCurveTo(-0.34, b - 0.22, 0, 0)
      g.quadraticCurveTo(0.38, b - 0.31, 1, b - 0.1)
      g.quadraticCurveTo(0.43, b - 0.19, 0, 0.18)
      g.quadraticCurveTo(-0.44, b - 0.13, -1, b)
      g.fill()
      g.restore()
    }
    const colors = sand
      ? ['#e0b37e', '#d58d5a', '#ae603f', '#893d2d', '#4e2824', ink]
      : ['#a2b9b9', '#789aa7', '#467d91', '#215774', '#123857', ink]
    for (let j = 0; j < 6; j++) {
      const layer = colors[j]
      const top = (x: number) => {
        const u = x + (j + 1) * p * 13
        const ridge =
          sin(u * 0.056 + j * 7) * 5 + sin(u * 0.115) * 2.2 + cos(u * 0.375) * 1.6 + sin(u * 0.733)
        if (j < 2)
          return (
            464 +
            j * 47 -
            (140 + j * 31) * Math.exp(-(((u - 1190 - j * 165) / 211) ** 2)) -
            44 * Math.exp(-(((u - 811) / 98) ** 2)) +
            ridge
          )
        const wave = u * 0.007 + j * 1.21 + t * 0.29
        return (
          405 +
          52 * j +
          45 * sin(wave) +
          14 * sin(wave * 2 + 0.9) +
          7 * sin(u * 0.018 + t * 0.55) -
          72 * Math.exp(-(((x - 1170) / 235) ** 2)) +
          ridge * 0.28
        )
      }
      g.beginPath()
      g.moveTo(0, h)
      const edge = []
      for (let x = 0; x <= w; x += 2) {
        const y = top(x)
        edge.push(y)
        g.lineTo(x, y)
      }
      g.lineTo(w, h)
      g.closePath()
      g.fillStyle = layer
      g.fill()
      g.save()
      g.clip()
      g.strokeStyle = paper
      for (let k = 0; k < 29; k++) {
        g.globalAlpha = j < 2 ? 0.16 : k < 2 ? 0.92 : 0.31 + 0.13 * cos(k * 0.89)
        g.lineWidth = k === 0 ? 7 : k % 4 === 1 ? 1.9 : 0.85
        g.beginPath()
        for (let x = 0; x <= w; x += 4) {
          const z = sin(x * 0.021 + k * 0.18 + t * 0.8)
          const y = edge[x / 2] + k * (4.2 + 1.04 * z) + k * k * 0.09
          g.lineTo(x, y)
        }
        g.stroke()
      }
      g.restore()
      if (j >= 2) {
        for (let i = 0; i < 480; i++) {
          const x = random() * w,
            lift = random() ** 4 * (10 + 9 * sin(0.021 * x + t))
          disc(x, edge[Math.floor(x / 2)] - lift, random() * 2.1 + 0.3, paper)
        }
      }
    }
    g.drawImage(grain, 0, 0)
  }
  function geometric(t: number, p: number) {
    g.save()
    g.translate(1030, 355)
    g.rotate(-0.42 + 0.32 * p)
    for (let i = 0; i < 58; i++) {
      const a = (i * PI) / 29
      g.rotate(PI / 29)
      g.fillStyle = paper
      const length = 159 + 88 * cos(3 * a - t * 0.82) + 26 * sin(a * 7 + t)
      g.fillRect(112 + 17 * cos(a * 2 + t), 0, length, 3 + (i % 3))
    }
    g.restore()
  }
  const paint = (p: number) => {
    const t = p * input.seconds
    seed = 547
    g.fillStyle = night ? accent : paper
    g.fillRect(0, 0, w, h)
    if (photo) {
      const s = Math.min(608 / photo.naturalWidth, 636 / photo.naturalHeight)
      const pw = photo.naturalWidth * s,
        ph = photo.naturalHeight * s
      g.save()
      g.beginPath()
      g.rect(630, 0, 630 * (0.35 + 0.65 * ease(t / beat)), h)
      g.clip()
      g.drawImage(photo, 940 - pw / 2, h / 2 - ph / 2, pw, ph)
      g.restore()
    } else if (night) geometric(t, p)
    else print(t, p)
    const center = photo || night ? 344 : 235
    const base = center - (rows.length - 1) * size * 0.575
    const x = 88
    g.fillStyle = label
    g.font = family(size)
    g.textBaseline = 'middle'
    let pos = 0
    rows.forEach((line, i) => {
      let left = x
      const y = base + i * 1.15 * size
      for (const c of line) {
        const u = ease((t + 0.05 - (pos++ * 0.51) / title.length) / (beat * 1.2))
        g.save()
        g.globalAlpha = 0.08 + 0.92 * u
        g.fillText(c, left, y + size * 0.24 * (1 - u))
        g.restore()
        left += g.measureText(c).width + size * 0.08
      }
    })
    if (caption) {
      const y = base + (rows.length - 1) * 1.15 * size + 0.67 * size + 28
      const u = ease((t - 0.45) / beat)
      g.fillStyle = night ? paper : sand ? accent : '#ce3d28'
      g.fillRect(x, y - 1.5, u * 55, 3)
      g.globalAlpha = u
      g.fillStyle = label
      g.font = '400 ' + small + 'px system-ui'
      g.fillText(caption, x + 76 + (1 - u) * 18, y, max - 76)
      g.globalAlpha = 1
    }
  }
  return { canvas, w, h, paint }
}
