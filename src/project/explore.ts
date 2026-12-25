import { invoke } from '@tauri-apps/api/core'
import { deliveryQuestion } from './evidence.ts'
import { commandsAllowed, needsGrant, projectProfile, type Policy } from './modes.ts'
import { neighbors } from './links.ts'
import { verificationPoint, type VerificationPoint } from './verification.ts'
import {
  rank,
  LookupMiss,
  sections,
  sensitive,
  terms,
  type Index,
  type Lookup,
  type ProjectMode,
  type Selection,
} from './tasks.ts'

type Match = { hits: [string, string][]; partial: boolean }
type Input = {
  path: string
  mode: ProjectMode
  policy: Policy
  thread: string
  grant?: string
  prompt: string
  previous: string[]
  tools?: boolean
}
export function release(token: string) {
  void invoke('project_release', { token }).catch(() => {})
}

export async function indexProject({
  path,
  mode,
  thread,
  grant,
  policy,
}: Omit<Input, 'prompt' | 'previous'>) {
  const profile = projectProfile(mode, policy)
  if (needsGrant(profile) !== !!grant) throw Error('自动编辑授权已变更，请检查当前权限。')
  return invoke<Index>('project_index', { path, mode: profile, thread, grant: grant ?? null })
}

// A saved digest is only a comparison point. Acquire a fresh, approval-only host session.
export async function reopenVerification(path: string, thread: string, point: VerificationPoint) {
  const index = await indexProject({ path, thread, mode: 'code', policy: 'batch' })
  try {
    if (point.paths.some((name) => !index.paths.includes(name))) throw Error('原文件不在可读范围内')
    const files = await invoke<Selection['files']>('project_read', {
      token: index.token,
      paths: point.paths,
    })
    const current = await verificationPoint(path, files, point.paths, index.tests)
    if (!current || current.digest !== point.digest)
      throw Error('文件或测试命令已变化，请重新核对项目。')
    return index
  } catch (error) {
    release(index.token)
    throw error
  }
}

// Retain one native snapshot per turn, including after a supplemental lookup.
// The last read covers every proposed edit. No directory listing goes to the model.
export async function exploreProject(
  input: Input,
  signal: AbortSignal,
  progress: (step: string) => void,
) {
  const { mode, prompt, previous } = input
  if (sensitive(prompt)) throw Error('问题疑似包含密钥，请检查后重试。')
  if (prompt.length > 7520) throw Error('请缩短问题，为源码留出空间。')
  signal.throwIfAborted()
  progress('正在检索项目')
  const index = await indexProject(input)
  const { token, paths } = index
  const allowed = new Set(paths)
  const limit = Math.min(6, Math.floor((7700 - prompt.length) / 180))
  let prior: string[] = []
  const focus = new Map<string, string>()
  const unique = (paths: string[]) => [...new Set(paths)].filter((p) => allowed.has(p))
  async function read(names: string[], preserve: boolean) {
    signal.throwIfAborted()
    const files = await invoke<Selection['files']>('project_read', {
      token,
      paths: names,
      automatic: true,
      ...(preserve ? { preserve: true } : {}),
    })
    signal.throwIfAborted()
    const kept = names.filter(
      (p) => Object.hasOwn(files, p) && !!files[p] && !sensitive(files[p]) && !sensitive(p),
    )
    if (kept.length !== names.length) index.partial = true
    return Object.fromEntries(kept.map((p) => [p, files[p]]))
  }
  async function collect(request?: Lookup, preserve = false): Promise<Selection> {
    signal.throwIfAborted()
    if (!paths.length) throw Error('此目录没有可读取的源码，请检查目录与忽略规则。')
    const query = request?.search?.trim()
    const keys = request ? (query ? [query] : []) : terms(prompt)
    if (request) progress('正在补查相关实现')
    const match: Match = keys.length
      ? await invoke<Match>('project_search', { token, terms: keys })
      : { hits: [], partial: false }
    signal.throwIfAborted()
    index.partial ||= match.partial
    const hits = unique(
      match.hits.map(([p, t]) => {
        focus.set(p, t)
        return p
      }),
    )
    const requested = request?.paths ?? []
    if (requested.some((p) => !allowed.has(p)) || (request && !requested.length && !hits.length))
      throw new LookupMiss('在本次可读范围内没有找到补查目标，请指定函数名或手选文件。')
    if (query) for (const p of requested) focus.set(p, query)
    const ranked = rank(paths, prompt, mode)
    const named = ranked.filter((p) => prompt.includes(p) || prompt.includes(p.split('/').at(-1)!))
    const targets = unique([...requested, ...hits])
    const seed = unique(
      request
        ? [...targets.slice(0, 4), ...prior, ...hits]
        : [...named, ...hits.slice(0, 3), ...previous.slice(0, 2), ...ranked],
    )
    const essential = request ? requested : named.slice(0, limit)
    const first = seed.slice(0, Math.min(limit, Math.max(3, essential.length)))
    progress('正在读取相关源码')
    let files = await read(first, preserve)
    const links = neighbors(
      Object.entries(files).map(([path, text]) => ({ path, text, start: 1, end: 1 })),
      paths,
    )
    const names = unique([
      ...Object.keys(files),
      ...links.slice(0, 2),
      ...seed.slice(first.length),
    ]).slice(0, limit)
    if (!names.length || essential.some((p) => !Object.hasOwn(files, p)))
      throw new LookupMiss('未能安全读取所需源码，请检查敏感内容或手选文件。')
    if (names.length !== Object.keys(files).length) files = await read(names, preserve)
    prior = Object.keys(files)
    if (
      !prior.length ||
      essential.some((p) => !Object.hasOwn(files, p)) ||
      (request && !targets.some((p) => Object.hasOwn(files, p)))
    )
      throw new LookupMiss('没有可安全发送的匹配源码，请手选文件。')
    return { index, files, sections: sections(files, prompt, focus) }
  }
  try {
    if (
      input.tools &&
      mode === 'code' &&
      commandsAllowed(input.policy) &&
      (!paths.length || deliveryQuestion(prompt))
    )
      return { selection: { index, files: {}, sections: [] }, explore: collect }
    return { selection: await collect(), explore: collect }
  } catch (e) {
    release(token)
    throw e
  }
}
