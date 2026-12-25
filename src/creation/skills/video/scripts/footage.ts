import { Input, BlobSource, BufferSource, MP4, CanvasSink } from 'mediabunny'
import type { MediaInput } from '../../../media.ts'
import { composePhotograph } from '../../shared/photograph.ts'
import { fps, type storyboard } from './storyboard.ts'

export async function footage(
  input: MediaInput,
  plan: ReturnType<typeof storyboard>,
  signal: AbortSignal,
) {
  const canvas = document.createElement('canvas')
  const w = (canvas.width = 1280),
    h = (canvas.height = 720)
  const paint = composePhotograph(canvas.getContext('2d')!, input)
  const mix = document.createElement('canvas')
  mix.width = w
  mix.height = h
  const g = mix.getContext('2d')!
  const files = input.file ? [input.file, ...(input.moreClips ?? [])] : []
  if (
    files.some((f) => f.type !== 'video/mp4') ||
    files.reduce((n, f) => n + f.size, 0) > 128 * 1024 * 1024
  )
    throw Error('请选用总计 128 MB 以内的 MP4 片段。')
  const reel = files.length
    ? null
    : Uint8Array.from(atob((await import('../design/shore.mp4?inline')).default.split(',')[1]), (c) =>
        c.charCodeAt(0),
      )
  async function* frames() {
    // The last transition overlaps two moving streams. Keep only its outgoing frames.
    const overlap: HTMLCanvasElement[] = []
    for (const [i, shot] of plan.shots.entries()) {
      signal.throwIfAborted()
      const source = reel ? new BufferSource(reel) : new BlobSource(files[shot.file])
      const media = new Input({ source, formats: [MP4] })
      try {
        const track = await media.getPrimaryVideoTrack()
        if (!track || !(await track.canDecode()))
          throw Error('第 ' + (i + 1) + ' 镜无法解码，请更换 MP4。')
        const start = await track.getFirstTimestamp()
        const out = plan.shots[i + 1]?.dissolve ?? 0
        const count = shot.end - shot.start + out
        if ((await track.computeDuration()) - start < (shot.from + count) / fps - 0.01)
          throw Error(
            '第 ' + (i + 1) + ' 镜素材时长不足，含转场至少需要 ' + (count / fps).toFixed(2) + ' 秒。',
          )
        const sink = new CanvasSink(track, { width: w, height: h, fit: 'cover', poolSize: 3 })
        const times = Array.from({ length: count }, (_, n) => start + (shot.from + n) / fps)
        let n = 0
        for await (const frame of sink.canvasesAtTimestamps(times)) {
          signal.throwIfAborted()
          if (!frame) throw Error('片段画面不完整，请换用其他素材。')
          const [x, y, k] = shot.crop ?? [0, 0, 1]
          g.drawImage(frame.canvas, w * x, h * y, w * k, h * k, 0, 0, w, h)
          if (n < shot.dissolve) {
            g.globalAlpha = 1 - (n + 1) / (shot.dissolve + 1)
            g.drawImage(overlap[n], 0, 0)
            g.globalAlpha = 1
          }
          const index = shot.start + n++
          if (index >= shot.end) {
            const c = document.createElement('canvas')
            c.width = w
            c.height = h
            c.getContext('2d')!.drawImage(mix, 0, 0)
            overlap.push(c)
            continue
          }
          const u = Math.max(
            0,
            Math.min(1, (index - plan.title) / Math.min(16, (plan.frames - plan.title) / 3)),
          )
          paint(mix, u * u * (3 - 2 * u))
          yield
        }
        if (n !== count) throw Error('没有读取到足够的视频帧。')
      } finally {
        media.dispose()
      }
    }
  }
  return { canvas, w, h, frames }
}
