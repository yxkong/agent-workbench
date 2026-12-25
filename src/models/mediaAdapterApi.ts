import { invoke, isTauri } from '@tauri-apps/api/core'

export type MediaAdapterEndpoint = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
}

export type MediaAdapterCapability = {
  modes: Record<string, string[]>
  parameter_targets: Record<string, string>
  default_parameter_target: string
  request_targets?: Record<'model' | 'prompt', string>
  reference_roles: string[]
  reference_targets?: Record<string, string>
  endpoints: {
    submit: MediaAdapterEndpoint
    status: MediaAdapterEndpoint
    cancel?: MediaAdapterEndpoint | null
    download?: MediaAdapterEndpoint | null
  }
  response: {
    task_id: string[]
    status: string[]
    progress: string[]
    download_url: string[]
    error: string[]
    status_values?: Record<string, string>
  }
}

export type MediaAdapterManifest = {
  schema_version: 'agent-workbench.media-adapter/v1'
  id: string
  name: string
  version: string
  protocol: string
  auth: 'bearer' | 'api_key' | 'none'
  auth_header?: string
  capabilities: Record<'image' | 'video', MediaAdapterCapability> | Partial<Record<'image' | 'video', MediaAdapterCapability>>
}

export type MediaAdapterExecution = {
  adapterId: string
  kind: 'image' | 'video'
  mediaOperation: 'generate' | 'edit' | 'first_frame' | 'references'
  action: 'submit' | 'status' | 'cancel' | 'download'
  baseUrl: string
  apiKey?: string
  request?: unknown
  taskId?: string
  outputPath?: string
}

export type MediaAdapterExecutionReply = {
  taskId?: string
  status?: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  progress?: unknown
  downloadUrl?: string
  error?: string
  outputPath?: string
  bytes?: number
  dataBase64?: string
}

export type MediaAdapterRecord = {
  manifest: MediaAdapterManifest
  enabled: boolean
  digest: string
}

export type MediaAdapterBook = {
  builtin: MediaAdapterRecord[]
  custom: MediaAdapterRecord[]
}

const MAX_MANIFEST_BYTES = 256 * 1024

function host() {
  if (!isTauri()) throw Error('请在桌面应用中管理媒体适配器')
}

export function parseMediaAdapterManifest(raw: string) {
  if (new Blob([raw]).size > MAX_MANIFEST_BYTES) throw Error('媒体适配器清单超过 256 KiB')
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw Error('媒体适配器清单不是有效 JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('媒体适配器清单必须是对象')
  const manifest = value as Partial<MediaAdapterManifest>
  if (manifest.schema_version !== 'agent-workbench.media-adapter/v1')
    throw Error('不支持的媒体适配器版本')
  if (typeof manifest.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(manifest.id))
    throw Error('媒体适配器 ID 无效')
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 80)
    throw Error('媒体适配器名称无效')
  if (typeof manifest.version !== 'string' || !/^[A-Za-z0-9._+-]{1,64}$/.test(manifest.version))
    throw Error('媒体适配器版本无效')
  if (typeof manifest.protocol !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(manifest.protocol))
    throw Error('媒体适配器协议无效')
  if (!['bearer', 'api_key', 'none'].includes(manifest.auth ?? ''))
    throw Error('媒体适配器鉴权方式无效')
  if (!manifest.capabilities || typeof manifest.capabilities !== 'object' || Array.isArray(manifest.capabilities))
    throw Error('媒体适配器必须声明能力')
  const kinds = Object.keys(manifest.capabilities)
  if (!kinds.length || kinds.some((kind) => !['image', 'video'].includes(kind)))
    throw Error('媒体适配器只能声明图片或视频能力')
  return manifest as MediaAdapterManifest
}

export async function listMediaAdapters(): Promise<MediaAdapterBook> {
  host()
  return invoke<MediaAdapterBook>('media_adapter_list')
}

export async function importMediaAdapter(raw: string): Promise<MediaAdapterRecord> {
  host()
  const manifest = parseMediaAdapterManifest(raw)
  return invoke<MediaAdapterRecord>('media_adapter_import', {
    manifest: JSON.stringify(manifest),
  })
}

export async function setMediaAdapterEnabled(id: string, enabled: boolean): Promise<MediaAdapterRecord> {
  host()
  return invoke<MediaAdapterRecord>('media_adapter_enable', { id, enabled })
}

export async function removeMediaAdapter(id: string): Promise<void> {
  host()
  return invoke('media_adapter_remove', { id })
}

export async function executeMediaAdapter(
  input: MediaAdapterExecution,
  vault?: unknown,
): Promise<MediaAdapterExecutionReply> {
  host()
  return invoke('media_adapter_execute', { input, vault: vault ?? null })
}
export async function readMediaOutput(path: string): Promise<string> {
  host()
  return invoke<string>('media_output_read', { path })
}
