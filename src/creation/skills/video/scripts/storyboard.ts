import type { MediaInput } from '../../../media.ts'
export function sourceOf(input: MediaInput): Source {
  if (input.file?.type === 'video/mp4') return 1 + (input.moreClips?.length ?? 0)
  return input.file || input.style !== '实拍' ? 'image' : 'shore'
}
export const fps = 24
const barsByLength = new Map([
  [3, 1],
  [5, 2],
  [8, 3],
  [12, 4],
])
export const durations = [...barsByLength.keys()]
export type Source = 'shore' | 'image' | number // A number denotes the user's ordered MP4 clips.
type Shot = {
  start: number
  end: number
  file: number
  from: number
  label: string
  crop?: [number, number, number]
  dissolve: number
}

export function storyboard(seconds: number, source: Source = 'shore') {
  const bars = barsByLength.get(seconds)
  if (!bars) throw Error('请选择支持的片长。')
  const frames = seconds * fps
  const shots: Shot[] = []
  function shot(start: number, label: string, from = 0, crop?: Shot['crop'], file = 0) {
    const prev = shots.at(-1)
    if (prev) prev.end = start
    shots.push({ start, end: frames, file, from, label, crop, dissolve: 0 })
  }
  if (source === 'image') shot(0, '单幅标题动效')
  else if (typeof source === 'number') {
    if (!Number.isInteger(source) || source < 1 || source > 5 || source > seconds)
      throw Error('最多选 5 个镜头，请给末镜留出定题时间。请减少片段或增加时长。')
    if (source === 1) shot(0, '自选单镜头')
    else {
      const last = Math.min(Math.round(frames * 0.75), frames - Math.round(fps * 1.5))
      const stages = ['建立场景', '靠近主体', '动作变化', '动作结果']
      for (let i = 0; i < source - 1; i++)
        shot(Math.round((last * i) / (source - 1)), stages[i], 0, undefined, i)
      shot(last, '收束定题', 0, undefined, source - 1)
    }
  } else {
    // Source 0–35 is the breaker, 36–287 is the uncaptioned shoreline.
    // Start on approaching water, cut on impact, let foam dissipate into the wide.
    if (seconds >= 8) shot(0, '海水逼近', 36, [0, 0.51, 0.48])
    shot(seconds === 12 ? 72 : seconds === 8 ? 56 : 0, '浪击礁石', 0)
    if (seconds === 12) shot(108, '退潮露礁', 116, [0.4, 0.4, 0.59])
    shot(
      seconds === 12 ? 198 : seconds === 8 ? 84 : 30,
      '岸线定题',
      seconds === 12 ? 198 : seconds === 8 ? 118 : 36,
    )
  }
  const final = shots.at(-1)!
  if (shots.length > 2) final.dissolve = seconds >= 8 ? 8 : 4
  const title = final.start + final.dissolve + 3
  const summary = shots.map((s) => (s.start / fps).toFixed(2) + 's ' + s.label).join(' → ')
  return {
    seconds,
    source,
    frames,
    shots,
    title,
    summary,
    score: { style: '清晨', bars, tempo: (bars * 240) / seconds },
  }
}
