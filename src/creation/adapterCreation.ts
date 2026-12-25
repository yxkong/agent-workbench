/**
 * Provider-neutral creation execution on top of media_adapter_execute + mediaFlow.
 * Both built-in and custom adapters run through the exact same steps; all provider
 * request shaping, endpoints and status vocabularies come from the manifest.
 */
import { executeMediaAdapter, type MediaAdapterCapability, type MediaAdapterExecution, type MediaAdapterExecutionReply, type MediaAdapterManifest } from '../models/mediaAdapterApi.ts'
import { vaultRef } from '../models/transport.ts'
import type { Service } from '../models/services.ts'
import type { MediaTurnArtifact } from '../chat/state.ts'
import {
  HOST_MEDIA_OPERATIONS,
  type CreationParameterSpec,
  type MediaAction,
  type MediaKind,
  type MediaSubmission,
} from './mediaFlow.ts'

export type AdapterExecutor = (input: MediaAdapterExecution, vault?: unknown) => Promise<MediaAdapterExecutionReply>

export type AdapterReference = {
  id: string
  name: string
  dataUrl: string
  role: 'reference' | 'first_frame'
}

export type AdapterDraftInput = {
  kind: MediaKind
  adapterId: string
  model: string
  baseUrl: string
  operation: string
  prompt: string
  parameters: Record<string, unknown>
}

export type ExecutionDeps = {
  execute?: AdapterExecutor
  apiKey?: string
  vault?: unknown
  onPreview?: (artifactId: string, dataUrl: string) => void
}

const parameterLabels: Record<string, string> = {
  size: '尺寸', quality: '画质/分辨率', resolution: '分辨率', aspect_ratio: '画面比例', ratio: '画面比例',
  duration: '时长', output_format: '图片格式', output_compression: '压缩质量', seed: '随机种子', watermark: '水印', watermark_enabled: '水印',
}

export function adapterParameterSpecs(capability?: MediaAdapterCapability): CreationParameterSpec[] {
  if (!capability) return []
  const preferred = ['resolution', 'quality', 'size', 'aspect_ratio', 'ratio', 'duration']
  const defaultTarget = capability.default_parameter_target || 'provider_options.{name}'
  const byTarget = new Map<string, string[]>()
  for (const name of Object.keys(capability.parameter_targets || {})) {
    const target = capability.parameter_targets[name] || defaultTarget.replace('{name}', name)
    byTarget.set(target, [...(byTarget.get(target) || []), name])
  }
  const pickRank = (name: string, target: string) => {
    const leaf = target.split('.').pop() || target
    if (name === leaf) return 0
    const idx = preferred.indexOf(name)
    return idx >= 0 ? idx + 1 : 100
  }
  const names = [...byTarget.entries()].map(([target, group]) =>
    [...group].sort((a, b) => pickRank(a, target) - pickRank(b, target) || a.localeCompare(b))[0]
  ).sort((a, b) => {
    const ia = preferred.indexOf(a), ib = preferred.indexOf(b)
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
    return a.localeCompare(b)
  })
  return names.map(name => {
    const isSwitch = /(^|_)(switch|enabled|watermark)$/.test(name) || name === 'generate_audio'
    const isNumber = !isSwitch && (name === 'duration' || /(count|width|height|steps|seed|seconds|n)$/.test(name))
    const defaultValue: unknown = isSwitch ? false : name === 'duration' ? 5 : undefined
    return {
      name,
      label: parameterLabels[name] || name,
      control: isSwitch ? 'switch' : isNumber ? 'number' : 'text',
      defaultValue,
      min: name === 'duration' ? 1 : undefined,
      step: isNumber ? 1 : undefined,
      unit: name === 'duration' ? '秒' : undefined,
      advanced: isSwitch || name === 'seed' || name === 'output_compression',
    }
  })
}

export function materializeAdapterDefaults(capability: MediaAdapterCapability | undefined, current: Record<string, unknown> | undefined): Record<string, unknown> {
  const next = { ...(current || {}) }
  for (const spec of adapterParameterSpecs(capability)) {
    if (next[spec.name] === undefined && spec.defaultValue !== undefined) next[spec.name] = spec.defaultValue
  }
  return next
}

export function cleanAdapterParameters(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined && value !== null && value !== ''))
}

export function buildAdapterInputs(refs: AdapterReference[]): Record<string, unknown> | undefined {
  const inputs: Record<string, unknown> = {}
  const first = refs.find(item => item.role === 'first_frame')
  if (first) inputs.first_frame = { type: 'image', url: first.dataUrl }
  const rest = refs.filter(item => item.role !== 'first_frame')
  if (rest.length) inputs.reference = rest.map(item => ({ type: 'image', url: item.dataUrl }))
  return Object.keys(inputs).length ? inputs : undefined
}

export function buildAdapterSubmitRequest(draft: AdapterDraftInput, refs: AdapterReference[]): Record<string, unknown> {
  const inputs = buildAdapterInputs(refs)
  return {
    model: draft.model,
    prompt: draft.prompt.trim(),
    ...cleanAdapterParameters(draft.parameters),
    ...(inputs ? { inputs } : {}),
  }
}

export function validateAdapterDraft(manifest: MediaAdapterManifest | undefined, draft: AdapterDraftInput, refs: AdapterReference[]): string {
  if (!manifest) return '适配器尚未加载完成'
  const capability = manifest.capabilities[draft.kind]
  if (!capability) return `适配器未声明${draft.kind === 'image' ? '图片' : '视频'}生成能力`
  if (!draft.model.trim()) return '请选择生成模型'
  if (!(draft.prompt.trim() || refs.length)) return '填写提示词或添加参考图后生成'
  if (!capability.modes?.[draft.operation]?.length) return '所选操作未被当前适配器声明'
  if (!(HOST_MEDIA_OPERATIONS as readonly string[]).includes(draft.operation)) return '当前版本尚未接入该操作'
  if (draft.operation === 'first_frame' && refs.filter(r => r.role === 'first_frame').length !== 1) return '图生视频（首帧）需要且只能设置 1 张首帧图片'
  if (['edit', 'references'].includes(draft.operation) && !refs.length) return '当前操作至少需要添加 1 张参考图'
  return ''
}

export function adapterVaultForService(service?: Service): unknown {
  return service ? vaultRef(service).vault : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function providerStatus(status?: MediaAdapterExecutionReply['status']): MediaSubmission['providerStatus'] | undefined {
  if (status === 'succeeded') return 'completed'
  if (status === 'failed') return 'failed'
  if (status === 'queued' || status === 'running') return 'running'
  return undefined
}

function mediaSummary(kind: MediaKind, sub: MediaSubmission): string {
  const label = kind === 'video' ? '视频' : '图片'
  switch (sub.state) {
    case 'delivered': return `${label}已生成并取回`
    case 'failed': return `${label}生成失败：${sub.reason || '提供方返回失败'}`
    case 'blocked': return `${label}提交前被拦截：${sub.reason || '参数校验未通过'}`
    case 'unknown': return `${label}提交结果待核对（未拿到任务号）`
    case 'cancelled': return `${label}任务已取消`
    case 'accepted': return `${label}正在生成`
    default: return `${label}提交中`
  }
}

function baseExecution(draft: AdapterDraftInput, action: MediaAdapterExecution['action']): Omit<MediaAdapterExecution, 'action'> {
  return {
    adapterId: draft.adapterId,
    kind: draft.kind,
    mediaOperation: (['generate', 'edit', 'first_frame', 'references'].includes(draft.operation) ? draft.operation : 'generate') as MediaAdapterExecution['mediaOperation'],
    baseUrl: draft.baseUrl,
  }
}

function mimeFromBase64(base64: string, kind: MediaKind): string {
  if (base64.startsWith('iVBOR')) return 'image/png'
  if (base64.startsWith('/9j/')) return 'image/jpeg'
  if (base64.startsWith('UklGR')) return 'image/webp'
  try {
    const head = atob(base64.slice(0, 16))
    if (head.charCodeAt(4) === 0x66 && head.charCodeAt(5) === 0x74 && head.charCodeAt(6) === 0x79 && head.charCodeAt(7) === 0x70) return 'video/mp4'
  } catch { /* fall back to declared media kind */ }
  return kind === 'video' ? 'video/mp4' : 'image/png'
}

export function makeMediaSubmission(kind: MediaKind): MediaSubmission {
  return { callId: crypto.randomUUID(), kind, state: 'sent', submittedAt: Date.now() }
}

/** Run one submit action. Never throws for provider/business errors; maps them to WB-76 states. */
export async function runAdapterSubmit(
  previous: MediaSubmission,
  draft: AdapterDraftInput,
  refs: AdapterReference[],
  manifest: MediaAdapterManifest | undefined,
  deps: ExecutionDeps = {},
): Promise<{ submission: MediaSubmission; summary: string }> {
  const invalid = validateAdapterDraft(manifest, draft, refs)
  if (invalid) {
    const submission: MediaSubmission = { ...previous, kind: draft.kind, state: 'blocked', reason: invalid, taskId: undefined, providerStatus: undefined }
    return { submission, summary: mediaSummary(draft.kind, submission) }
  }
  const executing = deps.execute ?? executeMediaAdapter
  const next: MediaSubmission = { ...previous, kind: draft.kind, state: 'sent', submittedAt: previous.submittedAt || Date.now(), reason: undefined, providerStatus: undefined }
  try {
    const reply = await executing({ ...baseExecution(draft, 'submit'), action: 'submit', apiKey: deps.apiKey, request: buildAdapterSubmitRequest(draft, refs) }, deps.vault)
    if (!reply.taskId) {
      const submission: MediaSubmission = { ...next, state: 'unknown', reason: '提交返回成功但未包含任务号' }
      return { submission, summary: mediaSummary(draft.kind, submission) }
    }
    const mapped = providerStatus(reply.status)
    const submission: MediaSubmission = {
      ...next,
      state: 'accepted',
      taskId: reply.taskId,
      providerStatus: mapped && mapped !== 'failed' ? mapped : 'running',
    }
    if (reply.status === 'failed') {
      submission.state = 'failed'
      submission.reason = reply.error || '提供方报告生成失败'
    }
    return { submission, summary: mediaSummary(draft.kind, submission) }
  } catch (error) {
    const reason = messageOf(error)
    // Explicit HTTP 4xx/5xx means the provider rejected the request before creating a task.
    // Network/timeout errors mean the provider may already have accepted it -> unknown.
    const httpRejected = /HTTP (4\d\d|5\d\d)/.test(reason)
    const submission: MediaSubmission = httpRejected
      ? { ...next, state: 'failed', reason }
      : { ...next, state: 'unknown', reason }
    return { submission, summary: mediaSummary(draft.kind, submission) }
  }
}

/** Query status (free, no confirmation) and fetch result once succeeded. */
export async function runAdapterRefresh(
  previous: MediaSubmission,
  draft: AdapterDraftInput,
  deps: ExecutionDeps = {},
): Promise<{ submission: MediaSubmission; artifact?: MediaTurnArtifact; summary: string }> {
  if (!previous.taskId) return { submission: previous, summary: '缺少任务号，无法查询' }
  const executing = deps.execute ?? executeMediaAdapter
  try {
    const reply = await executing({ ...baseExecution(draft, 'status'), action: 'status', taskId: previous.taskId, apiKey: deps.apiKey }, deps.vault)
    if (reply.status === 'failed') {
      const submission: MediaSubmission = { ...previous, state: 'failed', reason: reply.error || '提供方报告生成失败' }
      return { submission, summary: mediaSummary(draft.kind, submission) }
    }
    if (reply.status === 'cancelled') {
      const submission: MediaSubmission = { ...previous, state: 'cancelled', reason: reply.error }
      return { submission, summary: mediaSummary(draft.kind, submission) }
    }
    const mapped = providerStatus(reply.status)
    if (reply.status !== 'succeeded') {
      const submission: MediaSubmission = { ...previous, state: 'accepted', providerStatus: mapped === 'completed' ? 'completed' : 'running', reason: undefined }
      return { submission, summary: mediaSummary(draft.kind, submission) }
    }
    const downloading: MediaSubmission = { ...previous, state: 'accepted', providerStatus: 'downloading' }
    try {
      const downloaded = await executing({
        ...baseExecution(draft, 'download'),
        action: 'download',
        taskId: previous.taskId,
        apiKey: deps.apiKey,
        ...(reply.downloadUrl ? { request: { downloadUrl: reply.downloadUrl } } : {}),
      }, deps.vault)
      const artifact: MediaTurnArtifact = {
        id: crypto.randomUUID(),
        name: `${draft.kind === 'video' ? 'video' : 'image'}-${previous.taskId.slice(0, 10)}.${draft.kind === 'video' ? 'mp4' : 'png'}`,
        kind: draft.kind,
        path: downloaded.outputPath,
        bytes: downloaded.bytes,
        favorite: false,
      }
      if (downloaded.dataBase64) deps.onPreview?.(artifact.id, `data:${mimeFromBase64(downloaded.dataBase64, draft.kind)};base64,${downloaded.dataBase64}`)
      const submission: MediaSubmission = {
        ...downloading,
        state: 'delivered',
        providerStatus: undefined,
        reason: undefined,
        artifactIds: [...new Set([...(downloading.artifactIds || []), artifact.id])],
      }
      return { submission, artifact, summary: mediaSummary(draft.kind, submission) }
    } catch (downloadError) {
      const submission: MediaSubmission = { ...previous, state: 'accepted', providerStatus: 'download_failed', reason: messageOf(downloadError) }
      return { submission, summary: mediaSummary(draft.kind, submission) }
    }
  } catch (error) {
    // Status query failure keeps the known submission alive; reason explains what happened.
    const submission: MediaSubmission = { ...previous, state: previous.state === 'blocked' ? 'accepted' : previous.state, reason: messageOf(error) }
    return { submission, summary: messageOf(error) }
  }
}

export async function runAdapterCancel(
  previous: MediaSubmission,
  draft: AdapterDraftInput,
  deps: ExecutionDeps = {},
): Promise<{ submission: MediaSubmission; summary: string }> {
  if (!previous.taskId) return { submission: previous, summary: '缺少任务号，无法取消' }
  const executing = deps.execute ?? executeMediaAdapter
  try {
    await executing({ ...baseExecution(draft, 'cancel'), action: 'cancel', taskId: previous.taskId, apiKey: deps.apiKey }, deps.vault)
    const submission: MediaSubmission = { ...previous, state: 'cancelled', providerStatus: undefined }
    return { submission, summary: mediaSummary(draft.kind, submission) }
  } catch (error) {
    const submission: MediaSubmission = { ...previous, reason: `取消未完成：${messageOf(error)}` }
    return { submission, summary: messageOf(error) }
  }
}

