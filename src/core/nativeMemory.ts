import { invoke } from '@tauri-apps/api/core'
import type { SubmittedSummary, TaskRef, TaskResult } from './tasks'
import type { FileKind } from '../creation/office'

export type TemplatePreference = {
  id: string
  revision: number
  reuseLayout: boolean
  format: FileKind
  scope: 'personal' | 'project'
  provenance: string
}

type MemoryTarget = { format: FileKind; projectPath?: string }
type HostMemory = {
  memoryTaskRecall: [TaskRef & { words: string }, { items: SubmittedSummary[]; limited: boolean }]
  memoryTemplateRead: [MemoryTarget, TemplatePreference | null]
  memoryTemplateSave: [MemoryTarget & { intent: string; approved: true; reuseLayout: boolean; id?: string; revision?: number }, TemplatePreference]
  memoryTemplateDelete: [MemoryTarget & Pick<TemplatePreference, 'id' | 'revision'>, null]
}

/** One desktop task-host transport; no browser store and no model requests. */
export function nativeMemory<K extends keyof HostMemory>(operation: K, input: HostMemory[K][0]) {
  return invoke<TaskResult<HostMemory[K][1]>>('task_request', { request: { version: 1, operation, input } })
}
