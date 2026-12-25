import { Input, BlobSource, CanvasSink, MP4 } from 'mediabunny'
import type { MediaInput } from '../../../media.ts'
import type { Check } from '../../../../core/assessment.ts'
import { reviewSound } from '../../audio/scripts/review.ts'
import { fps, storyboard, type Source } from './storyboard.ts'

export async function review(
  input: MediaInput,
  blob: Blob,
  signal: AbortSignal,
  source: Source | undefined,
): Promise<Check[]> {
  const plan = source === undefined ? undefined : storyboard(input.seconds, source)
  const media = new Input({ source: new BlobSource(blob), formats: [MP4] })
  try {
    const video = await media.getPrimaryVideoTrack()
    if (!video || !(await video.canDecode())) throw Error('无法解码视频画面，不能核对分镜。')
    const start = await video.getFirstTimestamp()
    const duration = (await video.computeDuration()) - start
    if (!Number.isFinite(duration) || duration <= 0) throw Error('无法确认原件视频时长。')
    if (!plan && duration > 60) throw Error('原件超过本机逐帧复核的 60 秒上限，未生成结论。')
    const checks: Check[] = [
      {
        id: 'video.specification', name: '视频规格',
        status:
          !plan ? 'unverified' : video.displayWidth === 1280 &&
          video.displayHeight === 720 &&
          Math.abs(duration - input.seconds) < 0.06
            ? 'passed'
            : 'failed',
        evidence:
          video.displayWidth +
          ' × ' +
          video.displayHeight +
          '，实测 ' +
          duration.toFixed(2) +
          (plan
            ? ' 秒，计划 ' + input.seconds + ' 秒'
            : ' 秒。仅核对原件实测，未引用原委托规格。'),
      },
    ]
    const sink = new CanvasSink(video, { width: 64, height: 36, poolSize: 2, fit: 'cover' })
    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 36
    const g = canvas.getContext('2d', { willReadFrequently: true })!
    const seen: Uint8ClampedArray[] = []
    const times: number[] = []
    const targets = plan && Array.from({ length: plan.frames }, (_, i) => (i + 0.4) / fps)
    const frames = targets ? sink.canvasesAtTimestamps(targets) : sink.canvases()
    for await (const item of frames) {
      signal.throwIfAborted()
      if (!item) throw Error('未解码到第 ' + (seen.length + 1) + ' 帧。')
      if (!plan && seen.length >= 1800) throw Error('原件超过本机逐帧复核的 1800 帧上限，未生成结论。')
      const relativeTime = plan ? seen.length / fps : item.timestamp - start
      if (!Number.isFinite(relativeTime) || relativeTime < -0.001) throw Error('原件的帧时间不可用。')
      g.drawImage(item.canvas, 0, 0)
      times.push(Math.max(0, relativeTime))
      seen.push(g.getImageData(0, 0, 64, 36).data)
    }
    const n = seen.length
    if (!n || (plan && n !== plan.frames)) throw Error('分镜复核帧不足。')
    const indices = times.map((_, i) => i)
    function distance(first: number, last: number) {
      const a = seen[first]!,
        b = seen[last]!
      let diff = 0
      for (let j = 0; j < a.length; j += 4)
        for (let k = 0; k < 3; k++) diff += Math.abs(a[j + k] - b[j + k])
      return diff / (a.length * 0.75)
    }
    const changes = indices.map((i) => (i ? distance(i - 1, i) : 0))
    const cuts = indices.filter(
      (i) =>
        i > 1 &&
        i < indices.length - 1 &&
        changes[i] >= Math.max(16, 3 * changes[i - 1], 3 * changes[i + 1]),
    )
    const last = cuts.at(-1) ?? 0
    checks.push({
      id: 'video.decoded-frames', name: '实测画面',
      status: 'passed',
      evidence:
        '回读 ' +
        n +
        ' 帧。' +
        (cuts.length
          ? '检测到 ' +
            cuts.length +
            (plan ? ' 处明显硬切，' : ' 处疑似硬切，') +
            cuts
              .slice(0, 6)
              .map((i) => (i / fps).toFixed(2) + ' 秒')
              .join('、') +
            '。最后 ' +
            (Math.max(0, duration - times[last])).toFixed(2) +
            ' 秒未见新的硬切。'
          : '未检测到明显硬切。') +
        (plan ? '渐变转场单独核对。' : '此项为局部画面突变筛查，不证明连续拍摄；渐变、浪花运动需结合原片复看。'),
      position: Math.max(0, times[last] - 0.4),
    })
    for (const shot of plan?.shots.slice(1) ?? []) {
      const before = shot.start - 1,
        after = shot.start + shot.dissolve
      const change = distance(before, after)
      // Compare against adjacent in-shot motion so a breaking wave is not counted as a cut.
      const baseline = (distance(before - 1, before) + distance(after, after + 1)) / 2
      const missed = change < Math.max(5, baseline * 2)
      checks.push({
        position: Math.max(0, shot.start / fps - 0.3),
        name: '目标 ' + (shot.start / fps).toFixed(2) + ' 秒 · ' + shot.label,
        status: !missed ? 'passed' : source === 'shore' ? 'failed' : 'unverified',
        evidence:
          (shot.dissolve ? '叠化' : '切换') +
          '前后 RGB 平均差 ' +
          change.toFixed(1) +
          '/255，邻帧 ' +
          baseline.toFixed(1) +
          (missed ? '，未检测到明显变化' : ''),
        next: missed ? '检查素材是否重复或切点是否偏移。' : undefined,
      })
    }
    const audio = await media.getPrimaryAudioTrack()
    checks.push({
      name: '音轨',
      status: !plan ? 'unverified' : !!audio === !!input.soundtrack ? 'passed' : 'failed',
      evidence: (audio ? '检测到 ' + audio.codec : '无音轨') + (!plan ? '。不据此推断原委托是否要求音轨。' : ''),
    })
    if (plan && audio && input.soundtrack) {
      const decoded = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(
        await blob.arrayBuffer(),
      )
      signal.throwIfAborted()
      checks.push(...reviewSound(decoded, input.soundtrack === 'surf' ? 'make' : 'music', input.seconds))
    }
    checks.push({
      name: '观感',
      status: 'unverified',
      evidence:
        !plan
          ? '尚未核对原委托和真实时间线；叙事、转场和动作连续性留待人工判断。'
          : plan.shots.length === 1
            ? '计划包含一镜；仍需回读原件的动作、切换与标题。'
            : '核对每一镜是否推进内容、动作衔接、声音落点与标题停留。',
    })
    return checks
  } finally {
    media.dispose()
  }
}
