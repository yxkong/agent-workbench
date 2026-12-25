/**
 * Base-owned, provider-neutral media creation rules (WB-76).
 * Pure types and state/capability decisions live here so both standalone and site shells use one implementation.
 * A host product supplies its provider protocol, key/billing, task query and site persistence adapters.
 */
export interface MediaSubmission {
  callId: string
  kind: 'image' | 'video'
  state: 'blocked' | 'sent' | 'unknown' | 'accepted' | 'delivered' | 'failed' | 'cancelled' | 'abandoned'
  taskId?: string
  requestId?: string
  /** 提供方或宿主返回的原始原因。 */
  reason?: string
  /** 最近一次查询得到的提供方状态；没有查询过时为空。 */
  providerStatus?: 'running' | 'completed' | 'failed' | 'downloading' | 'download_failed'
  submittedAt?: number
  artifactIds?: string[]
}

export interface MediaCapabilityModel {
  generation_available?: boolean
  supported_endpoint_types?: string[]
  generation_capability?: {
    media_type: 'image' | 'video'
    transport?: string
    modes?: string[]
    parameters?: unknown[]
    references?: unknown[]
  } | null
}

export interface MediaTurnRef {
  mediaSubmissions?: MediaSubmission[]
}

export interface MediaToolRef {
  callId: string
  outputPath?: string
}


export type FailureClass = 'auth' | 'model' | 'content' | 'busy' | 'expired' | 'other'
export type MediaAction = 'retry' | 'resubmit' | 'refresh' | 'cancel' | 'regenerate' | 'modify' | 'copy'
export type ConfirmKind = 'unknown' | 'regenerate' | 'cancel'
export type MediaKind = 'image' | 'video'
export type ReferenceRole = 'reference' | 'first_frame'
export type HostOperation = 'generate' | 'edit' | 'first_frame' | 'references' | 'first_last_frame' | 'motion' | 'extend' | 'cutout' | 'redraw' | 'upscale'

const classLabels: Record<FailureClass | 'unknown', string> = {
  auth: '授权失效', model: '模型不一致', content: '内容被拒绝', busy: '限流或服务忙', expired: '链接失效', unknown: '结果未知', other: '其他',
}

/** 把提供方或宿主的原因归入固定类别；没有原因时归为其他。 */
export function classifyFailure(reason = ''): FailureClass {
  const text = reason.toLowerCase()
  if (/401|403|unauthori[sz]ed|forbidden|授权|登录|key/.test(text)) return 'auth'
  if (/模型.*不一致|model.*mismatch|selected model/.test(text)) return 'model'
  if (/policy|safety|审核|违规|敏感|内容.*(拒绝|不允许)|moderation/.test(text)) return 'content'
  if (/429|rate.?limit|限流|busy|繁忙|timeout|超时|503|502/.test(text)) return 'busy'
  if (/expired|失效|过期|not found|404/.test(text)) return 'expired'
  return 'other'
}

export function failureLabel(submission: MediaSubmission): string {
  return classLabels[submission.state === 'unknown' ? 'unknown' : classifyFailure(submission.reason)]
}

/** 提供方不返回百分比，所以只给阶段，不给进度。 */
export function submissionStage(submission: MediaSubmission): string {
  switch (submission.state) {
    case 'blocked': return '失败'
    case 'sent': return '提交中'
    case 'unknown': return '待核对'
    case 'accepted':
      if (submission.providerStatus === 'completed') return '可交付'
      if (submission.providerStatus === 'downloading') return '取回中'
      if (submission.providerStatus === 'download_failed') return '失败'
      return '生成中'
    case 'delivered': return '可交付'
    case 'failed': return '失败'
    case 'cancelled': return '已取消'
    case 'abandoned': return '已放弃'
  }
}

export interface SubmissionAction {
  label: string
  action: MediaAction
  confirm?: ConfirmKind
}

/** 每种状态只有一个主操作；可能重复计费的操作带 confirm。 */
export function primaryAction(submission: MediaSubmission): SubmissionAction | undefined {
  switch (submission.state) {
    case 'blocked': return { label: '重试', action: 'retry' }
    case 'unknown': return { label: '重新提交', action: 'resubmit', confirm: 'unknown' }
    case 'accepted':
      if (submission.providerStatus === 'downloading') return undefined
      if (submission.providerStatus === 'completed') return { label: '取回结果', action: 'refresh' }
      if (submission.providerStatus === 'download_failed') return { label: '重新取回', action: 'refresh' }
      return { label: '刷新状态', action: 'refresh' }
    case 'failed': return { label: '重新生成', action: 'regenerate', confirm: 'regenerate' }
    default: return undefined
  }
}

export function secondaryAction(submission: MediaSubmission): SubmissionAction | undefined {
  switch (submission.state) {
    case 'blocked': return undefined
    case 'unknown': return { label: '复制排查信息', action: 'copy' }
    case 'accepted':
      if (submission.providerStatus === 'completed' || submission.providerStatus === 'download_failed') return { label: '复制任务号', action: 'copy' }
      if (submission.providerStatus === 'downloading') return undefined
      return { label: '取消任务', action: 'cancel', confirm: 'cancel' }
    case 'cancelled': return { label: '复制任务号', action: 'copy' }
    case 'failed': return classifyFailure(submission.reason) === 'expired'
      ? { label: '复制任务号', action: 'copy' }
      : { label: '修改后重试', action: 'modify' }
    default: return undefined
  }
}

export function submissionCopyText(submission: MediaSubmission): string {
  return [
    submission.callId && `call_id=${submission.callId}`,
    submission.taskId && `task_id=${submission.taskId}`,
    submission.requestId && `request_id=${submission.requestId}`,
    submission.state === 'failed' || submission.state === 'unknown' ? `category=${failureLabel(submission)}` : '',
    submission.reason,
  ].filter(Boolean).join('\n')
}

export function elapsedSeconds(submission: MediaSubmission, now = Date.now()): number | undefined {
  if (!submission.submittedAt) return undefined
  if (submission.state !== 'sent' && !(submission.state === 'accepted' && submission.providerStatus !== 'completed')) return undefined
  // Rust persists epoch seconds while local adapter submissions store epoch milliseconds.
  const submittedMs = now >= 1e11 && submission.submittedAt < 1e11 ? submission.submittedAt * 1000 : submission.submittedAt
  return Math.max(0, Math.floor((now - submittedMs) / 1000))
}

/** 回合里仍在进行的媒体提交：决定会话视图显示“提交中”还是“生成中”。 */
export function runningMediaStage(turn: MediaTurnRef): string | undefined {
  const active = (turn.mediaSubmissions ?? []).find(item => item.state === 'sent' || item.state === 'accepted')
  return active ? submissionStage(active) : undefined
}

export function submissionsOf(turn: MediaTurnRef): MediaSubmission[] {
  return turn.mediaSubmissions ?? []
}

export const HOST_MEDIA_OPERATIONS: readonly HostOperation[] = ['generate', 'edit', 'first_frame', 'references']

export const operationLabels: Record<HostOperation, string> = {
  generate: '生成', edit: '参考图编辑', first_frame: '图生视频（首帧）', references: '参考视频生成',
  first_last_frame: '首尾帧', motion: '运镜', extend: '扩图', cutout: '抠图', redraw: '局部重绘', upscale: '高清放大',
}

export function operationLabel(id: HostOperation, kind: MediaKind): string {
  if (id === 'generate') return kind === 'video' ? '文生视频' : '文生图'
  if (id === 'references') return kind === 'video' ? '参考视频生成' : '参考图生成'
  return operationLabels[id]
}

export interface OperationAvailability {
  id: HostOperation
  label: string
  available: boolean
  reason?: string
}

function capabilityModes(model: MediaCapabilityModel): string[] {
  const capability = model.generation_capability
  const modes = capability?.modes?.filter((value): value is string => typeof value === 'string') ?? []
  const refs = Array.isArray(capability?.references) && capability.references.length > 0
  if (refs && !modes.includes('references')) modes.push('references')
  return modes
}

/** Translate provider capability names into the operation names used by the host. */
export function declaredOperations(model: MediaCapabilityModel | undefined): HostOperation[] {
  const capability = model?.generation_capability
  if (!capability) return []
  const raw = capabilityModes(model)
  const declared = new Set<HostOperation>()
  for (const mode of raw) {
    if (Object.hasOwn(operationLabels, mode)) declared.add(mode as HostOperation)
  }
  if (capability.media_type === 'image') {
    if (raw.some(mode => ['text_to_image', 'generate'].includes(mode))) declared.add('generate')
    if (raw.some(mode => ['image_to_image', 'edit', 'references'].includes(mode))) declared.add('edit')
  }
  if (capability.media_type === 'video') {
    if (raw.some(mode => ['text_to_video', 'generate'].includes(mode))) declared.add('generate')
    if (raw.some(mode => ['image_to_video', 'first_frame', 'references'].includes(mode))) declared.add('first_frame')
    if (raw.some(mode => ['reference_to_video', 'references'].includes(mode))) declared.add('references')
  }
  return [...declared]
}

/** A model-declared operation is visible; only host-mapped operations are enabled. */
export function availableOperations(
  model: MediaCapabilityModel | undefined,
  kind: MediaKind,
  hostOperations: readonly string[] = HOST_MEDIA_OPERATIONS,
): OperationAvailability[] {
  if (!model?.generation_capability || model.generation_capability.media_type !== kind) return []
  const declared = new Set<HostOperation>(declaredOperations(model))
  const host = new Set(hostOperations)
  const order = ['generate', 'edit', 'first_frame', 'references']
  const ordered = [...declared].sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
  return ordered
    .map(id => host.has(id)
      ? { id, label: operationLabel(id, kind), available: true }
      : { id, label: operationLabel(id, kind), available: false, reason: '模型支持，当前版本尚未接入' })
}

export function availableRoles(kind: MediaKind, model: MediaCapabilityModel | undefined): ReferenceRole[] {
  const roles: ReferenceRole[] = ['reference']
  if (kind === 'video' && model && declaredOperations(model).includes('first_frame')) roles.push('first_frame')
  return roles
}

export function rebaseReferenceRoles(
  kind: MediaKind,
  model: MediaCapabilityModel | undefined,
  roles: Partial<Record<string, ReferenceRole>> = {},
): Record<string, ReferenceRole> {
  const allowed = new Set(availableRoles(kind, model))
  const normalized: Record<string, ReferenceRole> = {}
  for (const [id, role] of Object.entries(roles)) {
    normalized[id] = role && allowed.has(role) ? role : 'reference'
  }
  return normalized
}

/** 首帧是单选关系；明确选择新首帧时，把上一张降回普通参考图。 */
export function assignReferenceRole(
  roles: Partial<Record<string, ReferenceRole>>,
  attachmentId: string,
  role: ReferenceRole,
): Record<string, ReferenceRole> {
  const next = { ...roles } as Record<string, ReferenceRole>
  if (role === 'first_frame') {
    for (const [id, current] of Object.entries(next)) {
      if (id !== attachmentId && current === 'first_frame') next[id] = 'reference'
    }
  }
  next[attachmentId] = role
  return next
}

export function referenceRoleBlockingReason(operation: string, roles: ReferenceRole[]): string | undefined {
  const firstFrames = roles.filter(role => role === 'first_frame').length
  if (operation === 'first_frame' && firstFrames === 0) return '请将一个参考图设为首帧'
  if (operation === 'first_frame' && firstFrames > 1) return '每条视频只能指定一个首帧'
  if (operation !== 'first_frame' && firstFrames > 0) return '已选择首帧，请把操作切换为“图生视频（首帧）”'
  return undefined
}

export interface MediaArtifactLike {
  kind?: string
  mediaKind?: string
  format?: string
  purpose?: string
}

export function mediaArtifactKind(artifact: MediaArtifactLike): 'image' | 'video' | undefined {
  const kind = artifact.mediaKind || artifact.kind
  if (kind === 'image' || kind === 'video') return kind
  const format = (artifact.format || '').toLowerCase()
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'].includes(format)) return 'image'
  if (['mp4', 'webm', 'mov', 'm4v'].includes(format)) return 'video'
  return undefined
}

/** Number of delivery artifacts of a media kind already present on the owning turn/thread. */
export function deliveredMediaArtifactCount(artifacts: MediaArtifactLike[] | undefined, kind: 'image' | 'video'): number {
  return (artifacts || []).filter(artifact =>
    (!artifact.purpose || artifact.purpose === 'delivery' || artifact.purpose === 'legacy') &&
    mediaArtifactKind(artifact) === kind
  ).length
}

export interface SubmissionView {
  stage: string
  detail: string
  failure?: string
  identifiers: string[]
  primary?: SubmissionAction
  secondary?: SubmissionAction
  elapsed?: number
}

const reasonParameterLabels: Record<string, string> = {
  duration: '时长', aspect_ratio: '画面比例', ratio: '画面比例', quality: '分辨率', resolution: '分辨率',
  size: '尺寸', seed: '随机种子', output_format: '图片格式', output_compression: '压缩质量', n: '生成数量',
}

/** User-facing failure text hides internal parameter field names; copy diagnostics keep the raw reason. */
export function formatMediaReason(reason?: string): string | undefined {
  if (!reason) return reason
  return reason
    .replace(/生成参数\s+(\w+)\s+未经用户所选模型声明(?:，已在提交前拒绝)?/g, (_, key: string) => `${reasonParameterLabels[key] || key}参数当前模型不支持，任务未提交`)
    .replace(/`([a-z_][a-z0-9_]*)`/gi, (full, key) => reasonParameterLabels[key] || full)
    .replace(/(参数\s+)(duration|aspect_ratio|ratio|quality|resolution|size|seed|output_format|output_compression)(?=\s|，|,|:|：|$)/g, (_, prefix, key) => `${prefix}${reasonParameterLabels[key]}`)
    .replace(/`/g, '')
}

export function submissionView(submission: MediaSubmission, tools: MediaToolRef[] = [], now = Date.now(), artifactCount?: number): SubmissionView {
  const elapsed = elapsedSeconds(submission, now)
  const identifiers = [submission.taskId ? `任务 ${submission.taskId}` : '', submission.requestId ? `请求 ${submission.requestId}` : ''].filter(Boolean)
  const tool = tools.find(item => item.callId === submission.callId)
  const base = { stage: submissionStage(submission), identifiers, primary: primaryAction(submission), secondary: secondaryAction(submission), elapsed }
  switch (submission.state) {
    case 'blocked':
      return { ...base, stage: '失败', detail: submission.reason ? formatMediaReason(submission.reason)! : '提交前未通过校验，任务未发出' }
    case 'sent':
      return { ...base, detail: elapsed === undefined ? '提交中…' : `提交中… · 已用时 ${elapsed} 秒` }
    case 'unknown':
      return { ...base, stage: '待核对', detail: '提交后没有收到任务号' }
    case 'accepted':
      if (submission.providerStatus === 'completed') return { ...base, detail: ['已完成，尚未取回', ...identifiers].join(' · ') }
      if (submission.providerStatus === 'downloading') return { ...base, detail: ['正在取回结果', ...identifiers].join(' · ') }
      if (submission.providerStatus === 'download_failed') return { ...base, detail: ['取回失败', formatMediaReason(submission.reason), ...identifiers].filter(Boolean).join(' · ') }
      return { ...base, detail: [...identifiers, elapsed === undefined ? '' : `已用时 ${elapsed} 秒`].filter(Boolean).join(' · ') }
    case 'failed': {
      const failure = failureLabel(submission)
      const prefix = failure === '其他' ? '生成失败' : failure
      return { ...base, detail: [prefix, formatMediaReason(submission.reason)].filter(Boolean).join(' · '), failure }
    }
    case 'delivered':
      const count = submission.artifactIds?.length || artifactCount || (tool?.outputPath ? 1 : 0)
      return { ...base, detail: `${count} 个文件` }
    case 'cancelled':
      return { ...base, detail: identifiers.join(' · ') || '任务已取消' }
    case 'abandoned':
      return { ...base, detail: identifiers.join(' · ') || '已由新的提交替代' }
  }
}

export interface CreationParameterChoice {
  label: string
  value: string
}

export interface CreationParameterSpec {
  name: string
  label: string
  control: 'select' | 'number' | 'switch' | 'text'
  defaultValue?: unknown
  choices?: CreationParameterChoice[]
  min?: number
  max?: number
  step?: number
  unit?: string
  advanced?: boolean
}

/** Read the model's declared parameter controls (supports both key/name schemas). */
export function creationParameterDescriptors(model?: MediaCapabilityModel): CreationParameterSpec[] {
  const raw = model?.generation_capability?.parameters
  if (!Array.isArray(raw)) return []
  return raw.flatMap((value): CreationParameterSpec[] => {
    if (typeof value === 'string') return [{ name: value, label: value, control: 'text' }]
    if (!value || typeof value !== 'object') return []
    const item = value as Record<string, unknown>
    const name = typeof item.key === 'string' ? item.key : typeof item.name === 'string' ? item.name : typeof item.id === 'string' ? item.id : ''
    if (!name) return []
    const rawChoices = Array.isArray(item.enum) ? item.enum : Array.isArray(item.options) ? item.options : undefined
    const choices = rawChoices?.flatMap((entry) => {
      if (typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') return [{ label: String(entry), value: String(entry) }]
      if (!entry || typeof entry !== 'object') return []
      const option = entry as Record<string, unknown>
      const optionValue = option.value
      if (typeof optionValue !== 'string' && typeof optionValue !== 'number' && typeof optionValue !== 'boolean') return []
      return [{ label: typeof option.label === 'string' ? option.label : String(optionValue), value: String(optionValue) }]
    })
    const defaultValue = item.default
    const rawControl = typeof item.control === 'string' ? item.control : ''
    const control: CreationParameterSpec['control'] = rawControl === 'select' || rawControl === 'number' || rawControl === 'switch' || rawControl === 'text'
      ? rawControl
      : choices?.length ? 'select' : typeof defaultValue === 'boolean' ? 'switch' : typeof defaultValue === 'number' ? 'number' : 'text'
    const num = (key: string) => typeof item[key] === 'number' && Number.isFinite(item[key] as number) ? item[key] as number : undefined
    return [{
      name,
      label: typeof item.label === 'string' ? item.label : name,
      control: choices?.length && control === 'text' ? 'select' : control,
      defaultValue,
      choices,
      min: num('min'),
      max: num('max'),
      step: num('step'),
      unit: typeof item.unit === 'string' ? item.unit : undefined,
      advanced: item.advanced === true,
    }]
  })
}

/** Fill missing declared defaults into the draft so UI values and frozen values are identical. */
export function materializeParameterDefaults(model: MediaCapabilityModel | undefined, current: Record<string, unknown> | undefined): Record<string, unknown> {
  const next = { ...(current || {}) }
  for (const spec of creationParameterDescriptors(model)) {
    if (next[spec.name] === undefined) {
      if (spec.defaultValue !== undefined) next[spec.name] = spec.defaultValue
      else if (spec.control === 'switch') next[spec.name] = false
    }
  }
  return next
}

export function coerceParameterValue(spec: CreationParameterSpec, raw: unknown): unknown {
  if (spec.control === 'switch') return Boolean(raw)
  if (spec.control === 'number') {
    if (raw === '' || raw === undefined || raw === null) return raw
    const n = Number(raw)
    return Number.isFinite(n) ? n : raw
  }
  if (typeof spec.defaultValue === 'number' && raw !== '') {
    const n = Number(raw)
    return Number.isFinite(n) ? n : raw
  }
  return String(raw ?? '')
}


/** Operations declared by an adapter manifest for a media kind, ordered by canonical flow. */
export function adapterOperations(
  capability: { modes: Record<string, string[]> } | undefined,
  kind: MediaKind,
  hostOperations: readonly string[] = HOST_MEDIA_OPERATIONS,
): OperationAvailability[] {
  if (!capability) return []
  const declared = Object.keys(capability.modes).filter(id => id in operationLabels) as HostOperation[]
  const order = ['generate', 'edit', 'first_frame', 'references']
  const ordered = [...new Set(declared)].sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
  const host = new Set(hostOperations)
  return ordered.map(id => host.has(id)
    ? { id, label: operationLabel(id, kind), available: true }
    : { id, label: operationLabel(id, kind), available: false, reason: '模型支持，当前版本尚未接入' })
}
