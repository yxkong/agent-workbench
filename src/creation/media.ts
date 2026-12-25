import { assess, type Assessment } from '../core/assessment.ts'
import { sourceOf, type Source } from './skills/video/scripts/storyboard.ts'
import { createCatalog, type Registry } from '../core/runtime.ts'
import image from './skills/image/workflow.json' with { type: 'json' }
import video from './skills/video/workflow.json' with { type: 'json' }
import audio from './skills/audio/workflow.json' with { type: 'json' }
import { get, getMany, keys, set, update } from 'idb-keyval'
import { localWorks as history, workDigest } from './localWorks.ts'
export const mediaSkills = { image, video, audio }
export type MediaKind = keyof typeof mediaSkills
export type MediaInput = {
  revision?: string
  speech?: { id: string; model: string; name: string; session: string }
  position?: 'auto' | 'left' | 'center' | 'bottom'
  soundtrack?: boolean | 'surf'
  action: 'make' | keyof typeof audio.workflows
  text: string
  caption: string
  aspect: string
  moreClips?: File[]
  file?: File
  blueprint: string
  style: string
  seconds: number
  bars: number
  variation?: number
  tempo: number
  voice: string
  rate: number
}
const generators = {
  image: () => import('./skills/image/scripts/generate.ts'),
  video: () => import('./skills/video/scripts/generate.ts'),
  audio: () => import('./skills/audio/scripts/generate.ts'),
}
export type Review = Assessment & { at: number; version: string; request?: string }
type Result = { blob: Blob; poster?: string; info: string; requestId?: string }
export type RecordItem = {
  id: string
  kind: MediaKind
  skill: string
  version: string
  at: number
  input: Omit<MediaInput, 'file' | 'moreClips'>
  fileName?: string
  source?: Source
  reviews?: Review[]
  info: string
  poster?: string
  blob?: Blob
  requestId?: string
  digest?: string
}
async function inspect(
  kind: MediaKind,
  input: MediaInput,
  blob: Blob,
  signal: AbortSignal,
  source: Source | undefined,
) {
  signal.throwIfAborted()
  if (!blob.size || blob.size > 48 * 1024 * 1024) throw Error('文件为空或超过 48 MB')
  if (kind === 'video')
    return (await import('./skills/video/scripts/review.ts')).review(input, blob, signal, source)
  if (kind === 'image')
    return (await import('./skills/image/scripts/review.ts')).review(input, blob, signal)
  return (await import('./skills/audio/scripts/review.ts')).review(input, blob, signal)
}
async function sha256(source: Blob | ArrayBuffer) {
  return workDigest(source instanceof Blob ? await source.arrayBuffer() : source)
}
export const mediaActions: Registry = {}
for (const kind of Object.keys(mediaSkills) as MediaKind[]) {
  const skill = mediaSkills[kind]
  for (const [action, workflow] of Object.entries(skill.workflows)) {
    mediaActions[workflow.steps[0].action] = {
      input: 'media-request',
      output: 'creative-file',
      requiredChecks: kind === 'image' ? ['image.aspect']
        : kind === 'video' ? ['video.specification', 'video.decoded-frames']
          : action === 'effect' ? ['audio.signal', 'audio.duration']
            : action === 'music' ? ['audio.arrangement', 'audio.signal', 'audio.duration', 'audio.tail']
              : ['audio.signal'],
      async verify(value, result, signal) {
        const input = value as MediaInput
        return inspect(kind, input, (result as Result).blob, signal, sourceOf(input))
      },
      async execute(value, signal) {
        const data = value as MediaInput
        if (data.action !== action) throw Error('制作流程不一致')
        if ((action === 'make' || action === 'speech') && !data.text.trim()) throw Error('请填写文稿。')
        if (
          !Number.isInteger(data.seconds) ||
          data.seconds < 1 ||
          data.seconds > 12 ||
          !Number.isFinite(data.tempo) ||
          data.tempo < 60 ||
          data.tempo > 150 ||
          ![2, 4, 8].includes(data.bars) ||
          !/^(16:9|3:2|1:1|4:5|3:4|9:16)$/.test(data.aspect)
        )
          throw Error('请检查输入范围。')
        signal.throwIfAborted()
        return (await generators[kind]()).generate(data, signal)
      },
    }
  }
}
const catalog = createCatalog(Object.values(mediaSkills), mediaActions)
export async function recent(kind: MediaKind) {
  const ids = (await keys<string>(history()))
    .filter((s) => s.startsWith(kind + '-'))
    .sort()
    .reverse()
  return (await getMany<RecordItem>(ids, history())).filter((r): r is RecordItem => !!r)
}
export async function readMediaOriginal(kind: MediaKind, id: string, digest: string) {
  const item = await get<RecordItem>(id, history())
  if (!item || item.kind !== kind || item.digest !== digest)
    throw Error('找不到同一版作品，未重新制作。')
  return { ...item, blob: await originalBlob(item) }
}
// Historical input contains no raw materials. Recheck the stored bytes without invoking a generator.
export async function originalBlob(item: RecordItem): Promise<Blob> {
  const original = item.blob
  if (!original || !item.digest)
    throw Error('原件缺失或摘要不一致，无法复核。')
  const bytes = await original.arrayBuffer().catch(() => { throw Error('无法读取原件数据，请重新打开作品。') })
  if (await sha256(bytes) !== item.digest)
    throw Error('原件缺失或摘要不一致，无法复核。')
  // Do not keep WebKit's IndexedDB backing-file handle after rewriting the same key.
  return new Blob([bytes], { type: original.type })
}
async function inspectOriginal(item: RecordItem, blob: Blob, signal: AbortSignal, observedOnly = false): Promise<Review> {
  signal.throwIfAborted()
  const source =
    observedOnly ? undefined :
      item.source ?? (item.fileName ? (/\.mp4$/i.test(item.fileName) ? 1 : 'image') : sourceOf(item.input))
  const report = assess(await inspect(item.kind, item.input, blob, signal, source))
  signal.throwIfAborted()
  return { ...report, at: Date.now(), version: mediaSkills[item.kind].version }
}
export async function recheck(
  item: RecordItem, signal: AbortSignal, options?: { request: string; temporary: boolean },
) {
  const current = await get<RecordItem>(item.id, history())
  if (!current || current.kind !== item.kind || current.digest !== item.digest)
    throw Error('记录已经改变，请重新打开。')
  signal.throwIfAborted()
  const blob = await originalBlob(current)
  const review = await inspectOriginal(current, blob, signal, !!options)
  signal.throwIfAborted()
  if (options?.temporary) return { ...current, blob, reviews: [...(current.reviews ?? []), review] }
  if (options) review.request = options.request
  let result: RecordItem | undefined
  await update<RecordItem>(
    item.id,
    (old) => {
      signal.throwIfAborted()
      if (!old || old.kind !== item.kind || old.digest !== item.digest)
        throw Error('记录已经改变，请重新打开。')
      const reviews = old.reviews ?? []
      return (result = options && reviews.some((r) => r.request === options.request)
        ? { ...old, blob }
        : { ...old, blob, reviews: [...reviews, review] })
    },
    history(),
  )
  return result!
}
export async function makeMedia(
  kind: MediaKind,
  data: MediaInput,
  signal: AbortSignal,
  onFailure?: (item: RecordItem) => void,
  temporary = false,
) {
  const skill = mediaSkills[kind]
  const { file, moreClips, revision, ...input } = data
  if (moreClips?.length && (kind !== 'video' || file?.type !== 'video/mp4'))
    throw Error('请选择 MP4 片段。')
  if (input.action !== 'speech') delete input.speech
  if (input.action === 'music') input.variation = crypto.getRandomValues(new Uint32Array(1))[0] % 16
  if (temporary && input.speech) throw Error('临时本机制作不调用语音服务。')
  const at = Date.now()
  const item: RecordItem = {
    id: kind + '-' + at + '-' + crypto.randomUUID(),
    kind,
    skill: skill.id,
    version: skill.version,
    at,
    input,
    source: kind === 'video' ? sourceOf(data) : undefined,
    fileName: file ? [file, ...(moreClips ?? [])].map((f) => f.name).join('、') : undefined,
    info: '制作未完成',
  }
  if (!temporary) await set(item.id, item, history())
  try {
    const { blob, info, requestId, poster } = (await catalog
      .subflow(skill.id + '/' + input.action, [skill.id])
      .run({ ...input, file, moreClips, revision }, signal, (e) => {
        if (e.assessment) item.reviews = [{ ...e.assessment, at: Date.now(), version: skill.version }]
      })) as Result
    signal.throwIfAborted()
    const digest = await sha256(blob)
    signal.throwIfAborted()
    const result = { ...item, info, blob, digest, requestId, poster }
    if (!temporary) await set(item.id, result, history())
    return result
  } catch (e) {
    const info = signal.aborted
      ? input.speech
        ? '已停止等待，远端可能仍在处理，请先核对账单。'
        : '已停止'
      : String(e instanceof Error ? e.message : e).slice(0, 240)
    const failed = { ...item, info }
    if (!temporary) await set(item.id, failed, history())
    if (!signal.aborted) onFailure?.(failed)
    throw Error(info)
  }
}
