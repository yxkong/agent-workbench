import type { MediaInput } from '../../../media.ts'
type Event = {
  instrument: 'p' | 'c'
  pitch: number
  time: number
  duration: number
  gain: number
  pan: number
}
type Measure = [number, number[], number[][]]
const scores: Record<string, Measure[]> = {
  清晨: [
    [
      41,
      [48, 57, 60, 64],
      [
        [0, 69, 1.55],
        [1.5, 67, 0.45],
        [2, 72, 1.55],
        [3.5, 76, 0.42],
      ],
    ],
    [
      40,
      [48, 55, 60, 64],
      [
        [0, 74, 1],
        [1, 72, 1.56],
        [2.75, 67, 0.45],
        [3.25, 64, 0.6],
      ],
    ],
    [
      38,
      [45, 53, 60, 64],
      [
        [0, 65, 1.4],
        [1.5, 69, 0.45],
        [2, 72, 1.33],
        [3.5, 74, 0.45],
      ],
    ],
    [
      43,
      [50, 55, 59, 62],
      [
        [0, 71, 0.7],
        [0.75, 69, 0.72],
        [1.5, 67, 1.4],
        [3, 62, 0.69],
      ],
    ],
    [
      45,
      [52, 55, 60, 64],
      [
        [0, 72, 1.3],
        [1.5, 76, 0.5],
        [2, 79, 1.45],
        [3.5, 76, 0.48],
      ],
    ],
    [
      41,
      [48, 53, 57, 64],
      [
        [0, 77, 1.3],
        [1.5, 76, 0.46],
        [2, 72, 1.64],
      ],
    ],
    [
      43,
      [50, 55, 60, 62],
      [
        [0, 69, 0.65],
        [0.75, 67, 0.61],
        [1.5, 62, 0.5],
        [2, 64, 1.1],
        [3.25, 71, 0.44],
      ],
    ],
    [
      36,
      [48, 55, 62, 64],
      [
        [0, 72, 0.88],
        [1, 76, 0.45],
        [1.5, 79, 0.63],
        [2.25, 74, 0.47],
        [3, 72, 0.95],
      ],
    ],
  ],
  夜航: [
    [
      38,
      [45, 53, 57, 64],
      [
        [0.45, 69, 1.4],
        [2, 65, 0.6],
        [2.75, 64, 1.15],
      ],
    ],
    [
      34,
      [41, 53, 57, 62],
      [
        [0, 62, 2.2],
        [2.5, 57, 0.35],
        [3, 65, 0.86],
      ],
    ],
    [
      41,
      [48, 55, 57, 60],
      [
        [0.25, 67, 1.23],
        [1.75, 65, 0.5],
        [2.5, 60, 1.23],
      ],
    ],
    [
      36,
      [43, 52, 55, 60],
      [
        [0, 64, 2.25],
        [2.75, 67, 0.4],
        [3.25, 72, 0.6],
      ],
    ],
    [
      38,
      [45, 50, 53, 57],
      [
        [0, 74, 2.2],
        [2.5, 72, 0.46],
        [3, 69, 0.9],
      ],
    ],
    [
      34,
      [41, 50, 53, 57],
      [
        [0, 65, 1.4],
        [1.5, 69, 0.45],
        [2, 70, 1.65],
      ],
    ],
    [
      33,
      [40, 52, 55, 61],
      [
        [0, 69, 0.76],
        [1, 67, 1.38],
        [2.5, 64, 1.19],
      ],
    ],
    [
      38,
      [45, 53, 57, 64],
      [
        [0, 65, 1.22],
        [1.5, 69, 0.5],
        [2.05, 64, 0.68],
        [3, 62, 0.95],
      ],
    ],
  ],
  轻快: [
    [
      36,
      [48, 55, 59, 64],
      [
        [0, 67, 0.38],
        [0.66, 72, 0.56],
        [1.66, 74, 0.27],
        [2, 76, 0.46],
        [2.66, 74, 0.5],
        [3.5, 72, 0.3],
      ],
    ],
    [
      45,
      [52, 55, 60, 64],
      [
        [0, 69, 0.8],
        [1.5, 64, 0.31],
        [2, 67, 0.65],
        [3, 72, 0.68],
      ],
    ],
    [
      38,
      [45, 53, 57, 60],
      [
        [0.12, 74, 0.78],
        [1, 72, 0.32],
        [1.59, 69, 0.32],
        [2, 65, 0.8],
        [3.4, 69, 0.47],
      ],
    ],
    [
      43,
      [50, 53, 59, 62],
      [
        [0, 71, 0.83],
        [1.55, 69, 0.35],
        [2, 67, 1.23],
      ],
    ],
    [
      40,
      [47, 55, 59, 62],
      [
        [0, 71, 0.4],
        [0.63, 76, 0.43],
        [1.62, 79, 0.27],
        [2, 78, 0.46],
        [2.66, 76, 0.5],
        [3.5, 74, 0.3],
      ],
    ],
    [
      45,
      [52, 55, 60, 64],
      [
        [0, 72, 0.76],
        [1, 69, 0.38],
        [1.69, 72, 0.25],
        [2, 76, 1.4],
      ],
    ],
    [
      43,
      [50, 53, 59, 62],
      [
        [0, 74, 0.8],
        [1, 71, 0.38],
        [1.66, 67, 0.27],
        [2, 69, 0.55],
        [3, 71, 0.6],
      ],
    ],
    [
      36,
      [48, 55, 60, 64],
      [
        [0, 72, 0.35],
        [0.66, 76, 0.3],
        [1, 79, 0.6],
        [2, 76, 0.36],
        [2.66, 74, 0.27],
        [3.12, 72, 0.74],
      ],
    ],
  ],
}

export const moods = Object.keys(scores)
type ScoreInput = Pick<MediaInput, 'style' | 'bars' | 'tempo' | 'variation'>
export function musicSeconds(input: Pick<ScoreInput, 'bars' | 'tempo'>) {
  return (input.bars * 240) / input.tempo
}

export function arrange(input: ScoreInput) {
  const bars = Object.hasOwn(scores, input.style) && scores[input.style]
  if (!bars) throw Error('请选择音乐风格。')
  const events: Event[] = []
  const beat = 60 / input.tempo
  let seed = (input.variation ?? 0) + 1
  function jitter() {
    seed = (seed * 16807) % 2147483647
    return seed / 2147483647 - 0.5
  }
  for (let i = 0; i < input.bars; i++) {
    const last = i === input.bars - 1
    const [root, chord, melody] =
      bars[last ? 7 : input.bars < 8 && input.bars > 2 && i === input.bars - 2 ? 6 : i]
    const add = (
      instrument: 'p' | 'c',
      pitch: number,
      at: number,
      duration: number,
      gain: number,
      pan: number,
    ) => {
      events.push({
        instrument,
        pitch,
        time: 0.04 + (i * 4 + at) * beat + jitter() * 0.024,
        duration: Math.min(duration * beat, 3.72),
        gain: gain * (1 + jitter() * 0.135),
        pan,
      })
    }
    const lively = input.style === '轻快',
      night = input.style === '夜航'
    add('p', root, 0, last ? 3.8 : lively ? 0.96 : 2.7, 0.43, -0.25)
    if (!lively) add('c', root + 12, -0.022, last ? 3.6 : 3.82, night ? 0.205 : 0.14, -0.42)
    if (lively && !last) add('p', root + 7, 2, 0.85, 0.36, -0.28)
    if (last) {
      // Keep the bass moving into the cadence. Leave the last downbeat to the melody.
      add('p', chord[0], 0.52, 1.6, 0.28, -0.17)
      add('p', chord[2], 1.54, 0.86, 0.21, -0.07)
      chord.slice(0, 3).forEach((note, j) => add('p', note, 2.87 + j * 0.042, 0.92, 0.19, -0.12))
    } else if (lively) {
      for (const at of [0.64, 1.65, 2.64, 3.55])
        chord.slice(1).forEach((note, n) => add('p', note, at + n * 0.032, 0.35, 0.18, -0.12))
    } else {
      const steps = night ? [0, 1, 3, 2] : [0, 1, 2, 3, 1, 2]
      steps.forEach((idx, j) =>
        add(
          'p',
          chord[idx],
          (night ? [0.48, 1, 2, 3] : [0.48, 1, 1.52, 2.06, 2.58, 3.24])[j],
          1.46,
          j % 2 ? 0.21 : 0.26,
          0.04,
        ),
      )
    }
    melody.forEach(([at, note, duration], j) =>
      add('p', note, at, duration, last && j === melody.length - 1 ? 0.45 : j === 0 ? 0.61 : 0.5, 0.23),
    )
  }
  return { seconds: musicSeconds(input), events }
}

export function envelope(channels: Float32Array[], sampleRate: number) {
  const size = Math.round(sampleRate * 0.05)
  const power: number[] = []
  const length = channels[0].length
  let peak = 0
  for (let i = 0; i < length; i += size) {
    const end = Math.min(length, i + size)
    let sum = 0
    for (const ch of channels) for (let n = i; n < end; n++) sum += ch[n] ** 2
    const mean = sum / ((end - i) * channels.length)
    power.push(mean)
    peak = Math.max(mean, peak)
  }
  if (!(peak > 0)) throw Error('未生成乐器声音。')
  const end = power.findLastIndex((p) => p >= peak / 1000) + 1
  // A 4 dB rise over 150 ms is an audition point, not proof of a note.
  let rise: number | undefined
  for (let i = 3; i < power.length; i++) {
    if (power[i] > peak * 0.02 && power[i] > 2.512 * Math.min(power[i - 1], power[i - 2], power[i - 3]))
      rise = (i * size) / sampleRate
  }
  return { tail: Math.max(0, length - end * size) / sampleRate, rise }
}
export function quietTail(channels: Float32Array[], sampleRate: number) {
  return envelope(channels, sampleRate).tail
}

// Fit whole measures to the requested length, staying in the playable tempo range.
export function fitMusic(seconds: number) {
  if (!Number.isInteger(seconds) || seconds < 4 || seconds > 32) throw Error('请选择 4 至 32 秒。')
  const bars = [2, 4, 8].find(
    (count) => (count * 240) / seconds <= 150 && (count * 240) / seconds >= 60,
  )!
  return { bars, tempo: (bars * 240) / seconds }
}
