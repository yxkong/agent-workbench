import { invoke, isTauri } from '@tauri-apps/api/core'
import { renderVerifiedExcel } from '../creation/skills/excel/scripts/desktopReader'
import type { TaskOperations, TaskResult } from './tasks'

export const localTaskSource = 'local:workbench'
export const excelTask = { capabilityId: 'office.excel.table', version: '1' } as const
export function nativeTask<K extends keyof TaskOperations>(operation: K, input: TaskOperations[K][0]) {
  return invoke<TaskResult<TaskOperations[K][1]>>('task_request', {
    request: { version: 1, operation, input },
  })
}

type Grant = { threadId: string; taskId: string; operationId: string; text: string; maxRows?: number | null }
function base64(bytes: Uint8Array) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 16_384)
    out += String.fromCharCode(...bytes.subarray(i, i + 16_384))
  return btoa(out)
}

let workerMounted = false
export function startExcelTaskWorker() {
  if (!isTauri() || workerMounted) return
  workerMounted = true
  async function work() {
    try {
      const result = await invoke<TaskResult<Grant | null>>('task_worker', { receipt: null })
      if (!result.ok || !result.value) return
      const { text, maxRows, ...lease } = result.value
      let bytes: string | null = null
      try {
        bytes = base64(await renderVerifiedExcel(text, maxRows ?? undefined))
      } catch {
        // The host records a failed attempt. Never return or retry an unverified file.
      }
      await invoke('task_worker', { receipt: { ...lease, bytes } })
    } catch {
      // Dropped grants are not replayed by the renderer.
    } finally {
      window.setTimeout(() => void work(), 850)
    }
  }
  void work()
}
