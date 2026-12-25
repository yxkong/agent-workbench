import { fps, storyboard, sourceOf } from './storyboard.ts'
import type { MediaInput } from '../../../media.ts'
import { titleScene } from './title.ts'
const cues = import.meta.glob<string>('../design/surf-*.m4a', {
  query: '?url&inline',
  import: 'default',
  eager: true,
})

export async function generate(input: MediaInput, signal: AbortSignal) {
  const {
    Output,
    BufferTarget,
    CanvasSource,
    Mp4OutputFormat,
    canEncodeVideo,
    Input,
    MP4,
    BufferSource,
    EncodedPacketSink,
    EncodedAudioPacketSource,
  } = await import('mediabunny')
  const seconds = input.seconds
  const plan = storyboard(seconds, sourceOf(input))
  const uploaded = input.file?.type === 'video/mp4'
  const documentary = plan.source !== 'image'
  const scene = documentary
    ? await (await import('./footage.ts')).footage(input, plan, signal)
    : await titleScene(input)
  const { canvas, w, h } = scene
  const surf = input.soundtrack === 'surf' && documentary && !uploaded
  let poster: string | undefined
  const audioLabel = surf ? '现场海浪' : input.soundtrack ? '配乐《清晨》' : '无声'
  if (!(await canEncodeVideo('avc', { width: w, height: h })))
    throw Error('当前浏览器无法编码 H.264，已保留文稿。可用具备编码能力的浏览器打开工作台。')
  const target = new BufferTarget()
  const out = new Output({ target, format: new Mp4OutputFormat({ fastStart: 'in-memory' }) })
  const video = new CanvasSource(canvas, { codec: 'avc', bitrate: 3800000, keyFrameInterval: 1 })
  out.addVideoTrack(video, { frameRate: fps })
  async function prepareMusic() {
    if (!surf) {
      const { AudioBufferSource, canEncodeAudio } = await import('mediabunny')
      if (!(await canEncodeAudio('aac', { sampleRate: 44100, numberOfChannels: 2, bitrate: 160000 })))
        throw Error('本机无法编码 AAC 配乐，请选择无声或使用支持 AAC 的设备。')
      const { perform } = await import('../../audio/scripts/ensemble.ts')
      const score = await perform(plan.score, signal)
      const audio = new AudioBufferSource({ codec: 'aac', bitrate: 160000 })
      out.addAudioTrack(audio)
      return async () => {
        signal.throwIfAborted()
        await audio.add(score)
        audio.close()
      }
    }
    const data = cues['../design/surf-' + seconds + '.m4a']
    if (!data) throw Error('没有匹配的配乐时长。')
    const bytes = Uint8Array.from(atob(data.split(',')[1]), (c) => c.charCodeAt(0))
    const file = new Input({ source: new BufferSource(bytes), formats: [MP4] })
    const track = await file.getPrimaryAudioTrack()
    const decoderConfig = await track?.getDecoderConfig()
    if (!track || !decoderConfig) throw Error('无法读取配乐。')
    const audio = new EncodedAudioPacketSource('aac')
    out.addAudioTrack(audio)
    return async () => {
      try {
        for await (const packet of new EncodedPacketSink(track).packets()) {
          signal.throwIfAborted()
          if (packet.timestamp >= 0) await audio.add(packet, { decoderConfig })
        }
        audio.close()
      } finally {
        file.dispose()
      }
    }
  }
  const music = input.soundtrack ? await prepareMusic() : null
  async function frames() {
    async function add(i: number) {
      signal.throwIfAborted()
      if (i === (documentary ? plan.frames - 8 : Math.floor(fps * 2.35)))
        poster = canvas.toDataURL('image/jpeg', 0.9)
      await video.add(i / fps, 1 / fps)
    }
    if ('frames' in scene) {
      let i = 0
      for await (const _ of scene.frames()) await add(i++)
    } else {
      for (let i = 0; i < fps * seconds; i++) {
        scene.paint(i / (fps * seconds - 1))
        await add(i)
      }
    }
    video.close()
  }
  await out.start()
  try {
    await Promise.all([frames(), music?.()])
    await out.finalize()
  } catch (e) {
    await out.cancel().catch(() => {})
    throw e
  }
  if (!target.buffer?.byteLength) throw Error('视频没有输出')
  const blob = new Blob([target.buffer], { type: 'video/mp4' })
  const preview = document.createElement('video')
  const url = URL.createObjectURL(blob)
  try {
    await new Promise<void>((ok, no) => {
      const timeout = setTimeout(() => no(Error('视频解码超时')), 12000)
      preview.onloadeddata = () => {
        clearTimeout(timeout)
        ok()
      }
      preview.onerror = () => {
        clearTimeout(timeout)
        no(Error('本机无法播放此文件'))
      }
      preview.muted = true
      preview.preload = 'auto'
      preview.src = url
      preview.load()
    })
    if (
      preview.videoWidth !== w ||
      preview.videoHeight !== h ||
      !(Math.abs(preview.duration - seconds) < 0.15)
    )
      throw Error('视频规格不匹配')
  } finally {
    URL.revokeObjectURL(url)
  }
  return {
    blob,
    poster,
    info:
      'MP4 · ' +
      w +
      ' × ' +
      h +
      ' · ' +
      seconds +
      ' 秒 · ' +
      fps +
      ' fps · ' +
      (uploaded
        ? '自选镜头'
        : input.file
          ? '自选图片'
          : input.style === '实拍'
            ? '圣罗莎岛实拍'
            : input.style) +
      ' · ' +
      audioLabel +
      ' · ' +
      plan.summary,
  }
}
