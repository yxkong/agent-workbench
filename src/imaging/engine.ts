import type { Registry } from '../core/runtime'

export type Asset = { blob: Blob; width: number; height: number }
type Request = { file: Blob; width: number; height: number; fit: 'crop' | 'contain' }
type Source = Request & { source: HTMLImageElement }
export function checkSize(w: number, h: number) {
  if (![w, h].every((x) => Number.isInteger(x) && x >= 1 && x <= 4096))
    throw Error('宽高需要是 1 到 4096 的整数')
}
export function validateFile(file: Blob) {
  if (!file || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size)
    throw Error('请选择有效的 PNG、JPEG 或 WebP 图片')
  if (file.size > 20 * 1024 * 1024) throw Error('图片超过 20 MB，请先压缩')
}
export async function decode(blob: Blob) {
  validateFile(blob)
  const magic = new Uint8Array(await blob.slice(0, 12).arrayBuffer())
  const ascii = new TextDecoder('ascii').decode(magic)
  const valid =
    blob.type === 'image/jpeg'
      ? magic[0] === 255 && magic[1] === 216 && magic[2] === 255
      : blob.type === 'image/webp'
        ? ascii.startsWith('RIFF') && ascii.endsWith('WEBP')
        : [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => magic[i] === v)
  if (!valid) throw Error('文件内容与图片格式不匹配')
  const image = new Image()
  const url = URL.createObjectURL(blob)
  try {
    image.src = url
    await image.decode()
    if (
      !image.naturalWidth ||
      !image.naturalHeight ||
      image.naturalWidth * image.naturalHeight > 32000000
    )
      throw Error()
    return image
  } catch {
    throw Error('图片无法解码或超过 3200 万像素，请更换文件')
  } finally {
    URL.revokeObjectURL(url)
  }
}
export async function dimensions(blob: Blob) {
  const image = await decode(blob)
  return { width: image.naturalWidth, height: image.naturalHeight }
}
function read(resize: boolean) {
  return async (input: unknown): Promise<Source> => {
    const req = input as Request
    const source = await decode(req.file)
    const width = resize ? req.width : source.naturalWidth
    const height = resize ? req.height : source.naturalHeight
    checkSize(width, height)
    return { ...req, source, width, height }
  }
}
async function draw(input: unknown) {
  const { source, width, height, fit } = input as Source
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw Error('画布不可用，请降低尺寸')
  const scale = (fit === 'contain' ? Math.min : Math.max)(
    width / source.naturalWidth,
    height / source.naturalHeight,
  )
  const w = source.naturalWidth * scale,
    h = source.naturalHeight * scale
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, (width - w) / 2, (height - h) / 2, w, h)
  return canvas
}
export function png(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((ok, fail) =>
    canvas.toBlob((blob) => (blob ? ok(blob) : fail(Error('编码失败，请降低分辨率'))), 'image/png'),
  )
}
export const registry: Registry = {
  'frame.read': { input: 'layout', output: 'source', execute: read(true) },
  'image.read': { input: 'image', output: 'source', execute: read(false) },
  'frame.fit': { input: 'source', output: 'canvas', execute: draw },
  'image.copy': { input: 'source', output: 'canvas', execute: draw },
  'png.encode': {
    input: 'canvas',
    output: 'encoded',
    async execute(value) {
      const canvas = value as HTMLCanvasElement
      const blob = await png(canvas)
      return { blob, width: canvas.width, height: canvas.height }
    },
  },
  'png.check': {
    input: 'encoded',
    output: 'png',
    async execute(value) {
      const { blob, width, height } = value as Asset
      // Generated PNGs may be larger than the import limit.
      const bitmap = await createImageBitmap(blob)
      const ok = bitmap.width === width && bitmap.height === height && blob.type === 'image/png'
      bitmap.close()
      if (!ok) throw Error('输出尺寸或格式校验失败')
      if (blob.size > 48 * 1024 * 1024) throw Error('导出超过 48 MB，请降低分辨率')
      return value
    },
  },
}
