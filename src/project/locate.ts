import { invoke } from '@tauri-apps/api/core'
import { indexProject, release } from './explore.ts'
import { sensitive } from './tasks.ts'
export type Place = { path: string; line: number; context: string; term: string }
export type Locations = { places: Place[]; partial: boolean }
export function keywords(terms: string[]) {
  return [
    ...new Set(
      terms
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && t.length <= 64 && !/[\x00-\x1f]/.test(t) && !sensitive(t)),
    ),
  ].slice(0, 10)
}
export function confirmLines(files: Record<string, string>, terms: string[]) {
  const places: Place[] = []
  for (const [path, source] of Object.entries(files)) {
    if (sensitive(path) || sensitive(source) || /\.(md|txt|lock)$/i.test(path)) continue
    const lines = source.split('\n')
    for (const term of terms) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const word = new RegExp('(?:^|[^a-z0-9_])' + escaped + '(?![a-z0-9_])', 'i')
      const at = lines.findIndex((l) => !/^\s*(?:\/\/|# |\/\*|\*)/.test(l) && word.test(l))
      if (at < 0) continue
      places.push({
        path,
        line: at + 1,
        term,
        context: lines
          .slice(Math.max(0, at - 2), at + 3)
          .map((l) => l.slice(0, 240))
          .join('\n'),
      })
    }
  }
  return places.sort((a, b) => terms.indexOf(a.term) - terms.indexOf(b.term)).slice(0, 12)
}
export async function locate(
  path: string,
  thread: string,
  terms: string[],
  signal: AbortSignal,
  inspect?: (path: string, source: string) => Promise<void>,
  history?: (token: string) => Promise<void>,
): Promise<Locations> {
  signal.throwIfAborted()
  const queries = keywords(terms)
  if (!path || !queries.length) return { places: [], partial: false }
  const { token, paths, partial } = await indexProject({ path, thread, mode: 'review', policy: 'read' })
  try {
    signal.throwIfAborted()
    await history?.(token)
    signal.throwIfAborted()
    const matches = await invoke<{ hits: [string, string][]; partial: boolean }>('project_search', {
      token,
      terms: queries,
    })
    signal.throwIfAborted()
    const allowed = new Set(paths)
    const picked = matches.hits
      .map(([p]) => p)
      .filter((p) => allowed.has(p))
      .slice(0, 12)
    const files = picked.length
      ? await invoke<Record<string, string>>('project_read', { token, paths: picked, automatic: true })
      : {}
    signal.throwIfAborted()
    const checked = Object.fromEntries(
      picked.filter((p) => Object.hasOwn(files, p)).map((p) => [p, files[p]]),
    )
    if (inspect)
      for (const [path, source] of Object.entries(checked)) {
        signal.throwIfAborted()
        if (!sensitive(path) && !sensitive(source)) await inspect(path, source)
      }
    signal.throwIfAborted()
    return {
      places: confirmLines(checked, queries),
      partial: partial || matches.partial || matches.hits.length > Object.keys(checked).length,
    }
  } finally {
    release(token)
  }
}
