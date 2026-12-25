import { invoke } from '@tauri-apps/api/core'
import { sensitive } from './tasks.ts'

export type Revision = 'Head' | 'Main' | 'Releases'
export type SourceFile = { path: string; body: string }
export type Commit = { id: string; date: string; subject: string }
export type LineHistory = { id: string; author?: string; subject?: string; recent: Commit[] }
export type Snapshot = {
  revision: Revision
  find: (terms: string[]) => Promise<{ files: SourceFile[]; partial: boolean }>
  line: (path: string, line: number) => Promise<LineHistory>
}

// Snapshot IDs are pinned per lookup, so an intervening fetch cannot splice two trees together.
export function historyFor(token: string, signal: AbortSignal): (revision: Revision) => Snapshot {
  return (revision) => {
    let expected: string | undefined
    async function read<T>(request: object) {
      signal.throwIfAborted()
      const result = await invoke<T & { sha: string }>('project_history', {
        token,
        revision,
        expected,
        request,
      })
      signal.throwIfAborted()
      if (!result?.sha || (expected && result.sha !== expected)) throw Error('分支已变化')
      expected = result.sha
      return result
    }
    return {
      revision,
      async find(terms) {
        const { files, partial } = await read<{ files: SourceFile[]; partial: boolean }>({
          kind: 'find',
          terms,
        })
        const safe = files.filter((f) => !sensitive(f.path) && !sensitive(f.body))
        return { files: safe, partial: partial || safe.length !== files.length }
      },
      async line(path, line) {
        const data = await read<LineHistory>({ kind: 'line', path, line })
        if (sensitive(JSON.stringify(data))) throw Error('提交信息包含敏感内容')
        return data
      },
    }
  }
}
