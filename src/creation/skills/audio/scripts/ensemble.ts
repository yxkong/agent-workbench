import { arrange, quietTail } from './score.ts'
import encode from 'audiobuffer-to-wav'

// Piano and bowed cello, recorded notes from VSCO2 CE. See assets/vsco/SOURCE.md.
const urls = import.meta.glob<string>('../assets/vsco/*.mp3', {
  query: '?url&inline',
  import: 'default',
  eager: true,
})
export async function perform(input: Parameters<typeof arrange>[0], signal: AbortSignal) {
  const plan = arrange(input)
  const ctx = new OfflineAudioContext(2, Math.round(plan.seconds * 44100), 44100)
  const library = Object.entries(urls).map(([key, url]) => {
    const [, family, midi] = key.match(/([pc])(\d+)\.mp3$/)!
    return { family, midi: +midi, url }
  })
  const events = plan.events.map((e) => ({
    ...e,
    sample: library
      .filter((a) => a.family === e.instrument)
      .sort((a, b) => Math.abs(e.pitch - a.midi) - Math.abs(e.pitch - b.midi))[0],
  }))
  const buffers = new Map<string, { buffer: AudioBuffer; peak: number }>()
  await Promise.all(
    [...new Set(events.map((e) => e.sample.url))].map(async (url) => {
      // Inlined assets also work in the isolated desktop webview, without fetch or a network connection.
      const bytes = Uint8Array.from(atob(url.split(',')[1]), (ch) => ch.charCodeAt(0))
      const buffer = await ctx.decodeAudioData(bytes.buffer)
      let peak = 0
      for (const v of buffer.getChannelData(0)) peak = Math.max(peak, Math.abs(v))
      buffers.set(url, { buffer, peak: Math.max(0.001, peak) })
    }),
  )
  signal.throwIfAborted()
  const master = ctx.createGain()
  master.connect(ctx.destination)
  const room = ctx.createConvolver(),
    wet = ctx.createGain()
  const reflections = ctx.createBuffer(2, Math.floor(1.75 * 44100), 44100)
  for (let n = 0; n < 2; n++) {
    const channel = reflections.getChannelData(n)
    let seed = 19 + 12 * n
    for (let j = 890; j < channel.length; j++) {
      seed = (seed * 16807) % 2147483647
      channel[j] = (seed / 2147483647 - 0.5) * Math.exp((-6 * j) / channel.length)
    }
  }
  room.buffer = reflections
  wet.gain.value = 0.21
  master.connect(room).connect(wet).connect(ctx.destination)
  for (const e of events) {
    const { buffer, peak } = buffers.get(e.sample.url)!
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = 2 ** ((e.pitch - e.sample.midi) / 12)
    const env = ctx.createGain(),
      pan = ctx.createStereoPanner()
    pan.pan.value = e.pan
    const bowed = e.instrument === 'c',
      level = e.gain / peak
    env.gain.setValueAtTime(0, e.time)
    env.gain.linearRampToValueAtTime(level, e.time + (bowed ? 0.37 : 0.002))
    env.gain.setValueAtTime(level, e.time + e.duration)
    env.gain.exponentialRampToValueAtTime(0.00001, e.time + e.duration + (bowed ? 0.67 : 1.23))
    source.connect(env).connect(pan).connect(master)
    source.start(e.time)
    source.stop(e.time + e.duration + 1.25)
  }
  const audio = await ctx.startRendering()
  signal.throwIfAborted()
  let max = 0
  for (let n = 0; n < 2; n++) for (const v of audio.getChannelData(n)) max = Math.max(max, Math.abs(v))
  if (!max) throw Error('未生成乐器声音')
  const channels = [audio.getChannelData(0), audio.getChannelData(1)]
  const release = Math.round(audio.sampleRate * Math.min(0.36, 39 / input.tempo))
  for (const a of channels) {
    for (let j = 0; j < a.length; j++)
      a[j] *= (0.86 / max) * Math.sin(Math.PI * 0.5 * Math.min(1, (a.length - 1 - j) / release)) ** 2
  }
  if (quietTail(channels, audio.sampleRate) > 0.4) throw Error('乐曲结尾过早静音，请调整节奏后再试。')
  return audio
}
export async function ensemble(input: Parameters<typeof arrange>[0], signal: AbortSignal) {
  return encode(await perform(input, signal))
}
