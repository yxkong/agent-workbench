import type { Check } from '../../../../core/assessment.ts'
import type { MediaInput } from '../../../media.ts'
import { envelope, musicSeconds } from './score.ts'

export function reviewSound(
  audio: AudioBuffer,
  action: MediaInput['action'],
  expected?: number,
): Check[] {
  const channels = Array.from({ length: audio.numberOfChannels }, (_, n) => audio.getChannelData(n))
  let peak = 0,
    power = 0
  for (const channel of channels)
    for (const x of channel) {
      peak = Math.max(peak, Math.abs(x))
      power += x * x
    }
  const level = 10 * Math.log10(power / (audio.length * channels.length))
  const ok = Number.isFinite(level) && level >= -67 && peak > 0
  const checks: Check[] = [
    {
      id: 'audio.signal', name: '声音信号',
      status: ok ? 'passed' : 'failed',
      evidence: ok ? channels.length + ' 声道，均方根 ' + level.toFixed(1) + ' dBFS' : '无有效声音',
    },
  ]
  if (expected !== undefined) {
    const match = Math.abs(audio.duration - expected) < 0.12
    checks.push({
      id: 'audio.duration', name: '声音时长',
      status: match ? 'passed' : 'failed',
      evidence: '计划 ' + expected.toFixed(2) + ' 秒，实测 ' + audio.duration.toFixed(2) + ' 秒',
      next: match ? undefined : '按目标时长重新编排，检查编码延迟。',
    })
  }
  if (action === 'music' && ok) {
    const { tail, rise } = envelope(channels, audio.sampleRate)
    const end = audio.duration - tail
    checks.push({
      id: 'audio.tail', name: '配乐收尾',
      position: Math.max(0, (rise ?? end) - 0.5),
      status: tail > 0.4 ? 'failed' : 'passed',
      reasonCode: tail > 0.4 ? 'audio.tail-near-silence' : undefined,
      evidence:
        (rise !== undefined ? '最后一次明显增响约在 ' + rise.toFixed(2) + ' 秒，' : '') +
        '有效声音至 ' +
        end.toFixed(2) +
        ' 秒，近静音尾段 ' +
        tail.toFixed(2) +
        ' 秒',
      next: tail > 0.4 ? '检查末小节落音和额外留白，按目标时长重排。' : undefined,
    })
  }
  return checks
}
export async function review(input: MediaInput, blob: Blob, signal: AbortSignal): Promise<Check[]> {
  const audio = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(await blob.arrayBuffer())
  signal.throwIfAborted()
  const hasScore = [2, 4, 8].includes(input.bars) && Number.isFinite(input.tempo) && input.tempo >= 60 && input.tempo <= 150
  const checks = reviewSound(
    audio,
    input.action,
    input.action === 'music'
      ? hasScore ? musicSeconds(input) : undefined
      : input.action === 'effect'
        ? input.seconds
        : undefined,
  )
  if (input.action === 'music') {
    checks.unshift({
      id: 'audio.arrangement', name: '编曲参数',
      status: hasScore ? 'passed' : 'unverified',
      evidence: hasScore ? input.bars + ' 小节，' + Number(input.tempo.toFixed(2)) + ' BPM' : '缺少原编曲参数，只报告 WAV 实测，不判断原委托的目标时长。',
    })
  }
  checks.push({
    name: '试听',
    status: 'unverified',
    evidence:
      input.action === 'music'
        ? '听末小节的旋律回应和收束，确认节奏与情绪。'
        : input.action === 'speech'
          ? '核对读音、停连、重音与自然度。'
          : '核对起音与动作同步、衰减和失真。',
  })
  return checks
}
