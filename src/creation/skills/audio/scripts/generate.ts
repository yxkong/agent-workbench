/// <reference path="./wave.d.ts" />
import { invoke } from '@tauri-apps/api/core'
import encode from 'audiobuffer-to-wav'
import type { MediaInput } from '../../../media.ts'

export const voices = {
  Tingting: '普通话 · 婷婷',
  Meijia: '中文（台湾）· 美佳',
  Samantha: '英语（美国）· Samantha',
  Daniel: '英语（英国）· Daniel',
}
export const onlineVoices = {
  'Chinese (Mandarin)_Gentleman': '普通话 · 温润男声',
  'female-shaonv': '普通话 · 明亮女声',
  'male-qn-qingse': '普通话 · 青年男声',
}
export { moods } from './score.ts'
export const effects = ['消息提示', '轻柔转场', '低频冲击']

async function score(input: MediaInput) {
  const T = await import('tone')
  const seconds = input.seconds
  const nodes: { dispose(): unknown }[] = []
  try {
    const buffer = await T.Offline(
      () => {
        const bus = new T.Gain(0.48).toDestination()
        nodes.push(bus)
        const sound = (kind: 'sine' | 'triangle', attack: number, release: number, volume: number) => {
          const synth = new T.Synth({
            oscillator: { type: kind },
            envelope: { attack, decay: 0.15, sustain: 0.36, release },
            volume,
          }).connect(bus)
          nodes.push(synth)
          return synth
        }
        if (input.style === effects[0]) {
          const ring = sound('sine', 0.006, seconds * 0.33, -3)
          ring.triggerAttackRelease(659.26, seconds * 0.11, 0)
          ring.triggerAttackRelease(987.77, seconds * 0.18, seconds * 0.21, 0.82)
        } else {
          const low = input.style === effects[2]
          const sweep = new T.Filter(160, 'bandpass').connect(bus)
          const noise = new T.NoiseSynth({
            noise: { type: 'pink' },
            envelope: {
              attack: low ? 0.005 : seconds * 0.38,
              decay: seconds * 0.3,
              sustain: 0,
              release: seconds * 0.2,
            },
          }).connect(sweep)
          nodes.push(sweep, noise)
          sweep.frequency.setValueAtTime(low ? 2600 : 220, 0)
          sweep.frequency.exponentialRampToValueAtTime(low ? 180 : 3500, seconds * 0.56)
          noise.triggerAttackRelease(seconds * 0.7, 0)
          if (low) {
            const kick = new T.MembraneSynth({
              pitchDecay: 0.12,
              octaves: 3,
              envelope: { attack: 0.002, decay: seconds * 0.6, sustain: 0, release: 0.08 },
            }).connect(bus)
            nodes.push(kick)
            kick.triggerAttackRelease(46, seconds * 0.45, 0)
          }
        }
      },
      seconds,
      1,
      44100,
    )
    const pcm = buffer.get()
    if (!pcm) throw Error('未渲染音频。')
    const samples = pcm.getChannelData(0)
    let peak = 0
    for (const x of samples) peak = Math.max(peak, Math.abs(x))
    if (!(peak > 0)) throw Error('合成为静音，请重试。')
    for (let i = 0; i < samples.length; i++)
      samples[i] *= (0.8 / peak) * Math.min(1, i / 120, (samples.length - 1 - i) / 1100)
    return encode(pcm)
  } finally {
    for (const node of nodes) node.dispose()
  }
}

export async function generate(input: MediaInput, signal: AbortSignal) {
  const voice = input.action === 'speech'
  const decoder = new OfflineAudioContext(1, 1, 44100)
  const remote = voice && input.speech
  let data: ArrayBuffer
  let requestId: string | undefined
  if (remote) {
    if (!input.revision || !remote.session || !Object.hasOwn(onlineVoices, input.voice))
      throw Error('请重新选择语音服务。')
    const { synthesizeVoice } = await import('../../../../models/transport.ts')
    const reply = await synthesizeVoice(
      {
        modelRef: remote.id,
        revision: input.revision,
        text: input.text,
        voice: input.voice,
        rate: input.rate,
        session: remote.session,
      },
      signal,
    )
    requestId = reply.requestId
    const decoded = await decoder.decodeAudioData(
      Uint8Array.from(atob(reply.audio), (s) => s.charCodeAt(0)).buffer,
    )
    if (decoded.duration > 260 || decoded.numberOfChannels > 2) throw Error('请缩短配音文稿。')
    data = encode(decoded)
  } else if (voice) {
    if (!input.text.trim() || !Object.hasOwn(voices, input.voice))
      throw Error('请填写配音文稿并选择语言。')
    data = await invoke<ArrayBuffer>('narrate', {
      text: input.text,
      voice: input.voice,
      rate: input.rate,
    })
  } else if (input.action === 'music') {
    const { ensemble } = await import('./ensemble.ts')
    data = await ensemble(input, signal)
  } else data = await score(input)
  signal.throwIfAborted()
  const audio = await decoder.decodeAudioData(data.slice(0))
  const samples = audio.getChannelData(0)
  let peak = 0,
    power = 0
  for (const x of samples) {
    peak = Math.max(peak, Math.abs(x))
    power += x * x
  }
  const rms = 10 * Math.log10(power / samples.length)
  if (!Number.isFinite(rms) || rms < -67 || !audio.duration) throw Error('没有可播放的声音。')
  return {
    requestId,
    blob: new Blob([data], { type: 'audio/wav' }),
    info:
      (remote
        ? 'MiniMax · ' + remote.model + ' · '
        : voice
          ? '系统配音 · '
          : input.action === 'music'
            ? input.style === '轻快'
              ? '钢琴 · '
              : '钢琴与大提琴 · '
            : '') +
      audio.duration.toFixed(2) +
      ' 秒 · ' +
      audio.numberOfChannels +
      ' 声道 · 峰值 ' +
      (20 * Math.log10(peak)).toFixed(1) +
      ' dBFS · 均方根 ' +
      rms.toFixed(1) +
      ' dBFS',
  }
}
