import { maxToolCalls, modes, profileTitles, type Mode, type ProjectProfile } from '../project/modes.ts'
import { efforts, type Effort, type Service } from '../models/services.ts'
import type { VerificationPoint } from '../project/verification.ts'
import { requiresLocal } from './currentInstruction.ts'
import { proposal, type Format } from '../creation/skills/shared/proposal.ts'
export const engines = {
  pi: 'Pi',
  direct: '模型直连',
  codex: 'Codex',
  claude: 'Claude Code',
  dsh: 'dsh',
  freehand: 'FreeHand',
}
export type Engine = keyof typeof engines
export const legacyEngine: Engine = 'pi'
export const isEngine = (id: unknown): id is Engine => typeof id === 'string' && Object.hasOwn(engines, id)
export type Probe = { id: Engine; version: string; reason: string }
export type Project = { id: string; name: string; path: string; collapsed: boolean; preferred?: string }
export type Entry = { role: 'user' | 'assistant'; content: string }
export const draftLimit = 8000

export function startsWithQuestion(draft: string, question: string) {
  return draft.length > question.length && draft.startsWith(question + '\n\n')
}

export function mergeDraft(draft: string, text: string, position: 'before' | 'after') {
  const before = position === 'before'
  if (draft === text || (before ? startsWithQuestion(draft, text) : draft.endsWith('\n\n' + text)))
    return draft
  const merged = (before ? [text, draft] : [draft, text]).filter(Boolean).join('\n\n')
  if (merged.length > draftLimit)
    throw Error('合并后超过 ' + draftLimit + ' 字，请缩短内容。原草稿已保留。')
  return merged
}

const editStatus = { applied: '已写入', proposed: '仅提案，未写入', undone: '已撤销', none: '无修改' }
const testStatus = {
  passed: '测试命令成功退出',
  failed: '测试命令失败',
  idle: '未运行测试',
  unknown: '测试结果待核对',
}
export type Receipt = {
  edit: keyof typeof editStatus
  count: number
  test: keyof typeof testStatus
  point?: VerificationPoint
}
export function projectReceipt({ edit, count, test }: Receipt) {
  const files =
    edit === 'none'
      ? ''
      : edit === 'proposed'
        ? count + ' 个文件待修改，尚未写入'
        : editStatus[edit] + ' ' + count + ' 个文件'
  const tests = test === 'idle' && edit !== 'applied' ? '' : testStatus[test]
  return [files, tests].filter(Boolean).join(' · ')
}
import { valid, rateKey, type Sample } from './usage.ts'
import { fileContext } from '../creation/delivery.ts'
import { extension, type FileKind, type Template } from '../creation/office.ts'
import type { RecordItem } from '../creation/media.ts'
import type { MediaSubmission } from '../creation/mediaFlow.ts'
export type MediaCreationSnapshot = {
  kind: 'image' | 'video'
  adapterId: string
  serviceId: string
  model: string
  baseUrl: string
  operation: string
  prompt: string
  parameters: Record<string, unknown>
}
export type MediaTurnArtifact = {
  id: string
  name: string
  kind: 'image' | 'video'
  path?: string
  bytes?: number
  favorite?: boolean
}
export type Turn = {
  verify?: boolean
  mediaSubmissions?: MediaSubmission[]
  mediaCreation?: MediaCreationSnapshot
  mediaArtifacts?: MediaTurnArtifact[]
  privateTask?: boolean
  followDraft?: string
  file?: FileKind
  fileDigest?: string
  transientFile?: Uint8Array
  template?: Template
  fileError?: string
  fileSaveRequired?: true
  fileSavedAs?: string
  fileRevision?: { turn: string; digest: string }
  localMediaReview?: true
  localEffect?: true
  localVisual?: true
  localAudio?: 'speech' | 'music'
  transientMedia?: RecordItem
  localReviewParent?: string
  inspectedSource?: { turnId: string; kind: RecordItem['kind'] }
  mediaDigest?: string
  mediaPlan?: string
  mediaReview?: string
  mediaId?: string
  filenames?: string[]
  usage?: Sample[]
  receipt?: Receipt
  summary?: string
  steps?: string[]
  id: string
  prompt: string
  reply: string
  error: string
  state: 'running' | 'done' | 'failed' | 'stopped' | 'interrupted'
  target: string
  model: string
  service: string
  engine: Engine
  at: number
  agent: string
  context: number
  effort?: Effort
  scope?: string
  mode?: Mode
  profile?: ProjectProfile
  sources?: string[]
  notice?: string
  actions?: string[]
  step?: string
}
export type Thread = {
  id: string
  mode: Mode
  generation?: string
  levels?: Record<string, Effort>
  readonlyCode?: boolean
  memoryDisabled?: boolean
  project: string | null
  temporary: boolean
  title: string
  draft: string
  turns: Turn[]
  pinned: boolean
  archived: boolean
  engine: Engine
  model: string
  agent: string
  nativeFork?: { conversationId: string; turnId: string }
  nativeSeed?: { target: string; entries: Entry[] }
  updated: number
}
export type Desk = { projects: Project[]; threads: Thread[]; active: string }
const uid = () => crypto.randomUUID()
export function createThread(project: string | null = null, temporary = false, engine: Engine = legacyEngine): Thread {
  return {
    id: uid(),
    project,
    mode: project && !temporary ? 'code' : 'chat',
    temporary,
    title: '',
    draft: '',
    turns: [],
    pinned: false,
    archived: false,
    engine,
    model: 'default',
    agent: '',
    updated: Date.now(),
  }
}
export const caption = (t: Thread) =>
  t.title || t.draft.trim().slice(0, 24) || (t.temporary ? '临时聊天' : t.project ? '新任务' : '新会话')
export const pending = (t: Thread) => t.turns.at(-1)?.state === 'running'
export function start(
  d: Desk,
  project: string | null = null,
  temporary = false,
  hasFiles?: (t: Thread) => boolean,
  defaultEngine: Engine = legacyEngine,
): Desk {
  const reuse = d.threads.find(
    (t) =>
      t.project === project &&
      t.temporary === temporary &&
      !t.archived &&
      !t.pinned &&
      !t.title &&
      t.engine === 'pi' &&
      !t.agent &&
      !hasFiles?.(t) &&
      !t.draft &&
      !t.turns.length,
  )
  // An unused shell can be reclaimed, but a new chat must have its own authority.
  const t = createThread(project, temporary, defaultEngine)
  if (project) t.model = d.projects.find((p) => p.id === project)?.preferred ?? 'default'
  return {
    ...d,
    projects: d.projects.map((p) => (p.id === project ? { ...p, collapsed: false } : p)),
    threads: [t, ...d.threads.filter((row) => row !== reuse)],
    active: t.id,
  }
}
export function ensure(d: Desk, defaultEngine: Engine = legacyEngine): Desk {
  const t = d.threads.find((t) => t.id === d.active && !t.archived) ?? d.threads.find((t) => !t.archived)
  return t ? { ...d, active: t.id } : start(d, null, false, undefined, defaultEngine)
}
export const empty = (defaultEngine: Engine = legacyEngine) => start({ projects: [], threads: [], active: '' }, null, false, undefined, defaultEngine)
export function change(d: Desk, id: string, update: (t: Thread) => Thread): Desk {
  return { ...d, threads: d.threads.map((t) => (t.id === id ? update(t) : t)) }
}
export function moveThread(d: Desk, id: string, project: string | null): Desk {
  const t = d.threads.find((row) => row.id === id)
  const destination = d.projects.find((row) => row.id === project)
  if (!t || t.temporary || pending(t) || (project && !destination)) return d
  const projects = d.projects.map((p) => (p === destination ? { ...p, collapsed: false } : p))
  if (t.project === project) return { ...d, projects }
  return change({ ...d, projects }, id, (row) => ({
    ...row,
    project,
    generation: uid(),
    ...(project && !row.project && row.mode === 'chat' && !row.agent && !row.turns.length
      ? { mode: 'code' as const }
      : {}),
    ...(!project && row.mode !== 'chat' ? { mode: 'chat' as const, agent: '' } : {}),
    model:
      !row.turns.length && row.model === 'default' ? (destination?.preferred ?? row.model) : row.model,
  }))
}
export function directory(d: Desk, path: string, id?: string, move?: string, defaultEngine: Engine = legacyEngine): Desk {
  const existing = d.projects.find((p) => p.path === path)
  if (existing && id && existing.id !== id) throw Error('此目录已在其他项目中')
  if (id) {
    if (d.projects.some((p) => p.id === id && p.path === path)) return d
    const generation = uid()
    return {
      ...d,
      projects: d.projects.map((p) => (p.id === id ? { ...p, path } : p)),
      threads: d.threads.map((t) => (t.project === id ? { ...t, generation } : t)),
    }
  }
  const p = existing ?? {
    id: uid(),
    path,
    name: path.split(/[\\/]/).filter(Boolean).at(-1) || path,
    collapsed: false,
  }
  if (move) {
    const thread = d.threads.find((t) => t.id === move)
    if (!thread || thread.temporary || pending(thread)) return d
    return moveThread(existing ? d : { ...d, projects: [p, ...d.projects] }, move, p.id)
  }
  if (existing) {
    const thread = d.threads.find((t) => t.project === existing.id && !t.archived)
    return thread
      ? {
          ...d,
          active: thread.id,
          projects: d.projects.map((p) => (p === existing ? { ...p, collapsed: false } : p)),
        }
      : start(d, existing.id, false, undefined, defaultEngine)
  }
  return start({ ...d, projects: [p, ...d.projects] }, p.id, false, undefined, defaultEngine)
}
export function removeProject(d: Desk, id: string): Desk {
  return {
    ...d,
    projects: d.projects.filter((p) => p.id !== id),
    threads: d.threads.map((t) => (t.project === id ? { ...t, project: null } : t)),
  }
}
export const target = rateKey

// A refreshed managed catalog may reissue its opaque id. Never match by model name alone.
export function restoredService(turn: Turn, items: Service[]) {
  if (!turn.privateTask) return
  try {
    const [id] = JSON.parse(turn.target)
    if (typeof id !== 'string') return
    const matches = items.filter((s) => s.managed && s.owner && target({ ...s, id }) === turn.target)
    if (matches.length === 1) return matches[0]
  } catch {
    return
  }
}
function scope(t: Thread) {
  return JSON.stringify([t.project, t.generation ?? '', t.mode, t.agent])
}
export function canResumeVerification(t: Thread, turn: Turn, service?: Service) {
  return !!(
    service &&
    !t.archived &&
    t.project &&
    !t.temporary &&
    !turn.privateTask &&
    t.mode === 'code' &&
    !t.readonlyCode &&
    turn.mode === 'code' &&
    t.engine === turn.engine &&
    turn.state !== 'running' &&
    turn.scope === scope(t) &&
    turn.target === target(service) &&
    turn.receipt?.edit === 'applied' &&
    turn.receipt.test === 'idle' &&
    turn.receipt.point &&
    ['batch', 'auto', 'full'].includes(turn.profile ?? '')
  )
}
export function history(t: Thread, s: Service, freshOriginal=false): Entry[] {
  const seed = t.nativeSeed?.target === target(s) ? t.nativeSeed.entries : []
  const rows: Entry[] = [...seed]
  let bytes = rows.reduce((total, row) => total + new TextEncoder().encode(row.content).length, 0)
  const enc = new TextEncoder()
  for (const turn of [...t.turns].reverse()) {
    if (turn.privateTask || turn.localMediaReview || turn.localEffect || turn.localVisual || turn.inspectedSource || requiresLocal(turn.prompt)) break
    if (turn.target !== target(s) || turn.scope !== scope(t) || (freshOriginal && turn.template)) break
    if (turn.state !== 'done') continue
    const r = turn.receipt
    const terminal = (turn.actions ?? [])
      .filter((a) => a.startsWith('终端'))
      .map((a) => a.split(' · ').at(-1))
      .join('，')
    const answer =
      (turn.fileError
        ? '[工作台回执 · 文件未交付；模型回复不能作为生成或保存凭据]'
        : turn.file ? fileContext(turn.file, turn.reply) : turn.mediaPlan??turn.reply) +
      (turn.mediaReview ? '\n[工作台复核 · '+turn.mediaReview+']':'') +
      (terminal ? '\n[工作台终端回执 · ' + terminal + ']' : '')
    const content = r
      ? answer +
        '\n\n[工作台回执 · ' +
        editStatus[r.edit] +
        ' · ' +
        r.count +
        ' 个文件 · ' +
        testStatus[r.test] +
        ']'
      : answer
    bytes += enc.encode(turn.prompt).length + enc.encode(content).length
    if (bytes > 65536 || rows.length >= 24) break
    rows.unshift({ role: 'user', content: turn.prompt }, { role: 'assistant', content })
  }
  return rows
}
/** Scoped confirmed facts are selected before model history truncation.
 *  No raw tool output, payload, project path, or identifiers are returned.
 */
export function projectContinuity(t: Thread, s: Service, current: string): 'unknown' | 'failed' | undefined {
  if (!t.project || t.mode !== 'code' || t.temporary ||
      !/继续|接着|恢复|沿用|上一轮|上次|resume|continue/i.test(current)) return
  let failed = false
  for (const turn of [...t.turns].reverse()) {
    if (turn.target !== target(s) || turn.scope !== scope(t) || turn.engine !== t.engine ||
      turn.privateTask || turn.localMediaReview || turn.localEffect || turn.localVisual || turn.inspectedSource || requiresLocal(turn.prompt)) break
    if (turn.receipt?.test === 'unknown') return 'unknown'
    if (turn.receipt?.test === 'failed') failed = true
  }
  return failed ? 'failed' : undefined
}
export function begin(t: Thread, s: Service, agent: string): Turn {
  if (pending(t) || !t.draft.trim() || t.draft.length > draftLimit)
    throw Error('请输入 1 到 ' + draftLimit + ' 个字符并等待上一轮结束')
  return {
    id: uid(),
    prompt: t.draft.trim(),
    reply: '',
    error: '',
    state: 'running',
    at: Date.now(),
    engine: t.engine,
    agent,
    target: target(s),
    effort: t.levels?.[s.id] ?? s.effort,
    scope: scope(t),
    mode: t.mode,
    model: s.model,
    service: s.name,
    context: history(t, s).length / 2,
  }
}
export function beginLocalReview(t: Thread, mediaPlan: string): Turn {
  if (pending(t) || !t.draft.trim() || t.draft.length > draftLimit)
    throw Error('请输入有效的复核要求并等待上一轮结束')
  return {
    id: uid(), prompt: t.draft.trim(), reply: '', error: '', state: 'done',
    at: Date.now(), engine: t.engine, agent: '', target: '', scope: scope(t),
    mode: t.mode, model: '', service: '', context: 0, localMediaReview: true, mediaPlan,
  }
}
export function reopenInspection(t: Thread, format: Format) {
  if (t.temporary || t.memoryDisabled || t.project || t.mode !== 'chat') return
  const kind = format === 'image' || format === 'video' ? format : 'audio'
  const source = t.turns.findLast((turn) => {
    if (!turn.localMediaReview || turn.scope !== scope(t) || !turn.mediaId?.startsWith(kind + '-') ||
      !turn.mediaDigest || !turn.mediaReview || turn.state !== 'done' || !turn.mediaPlan) return false
    try {
      const plan = proposal(turn.mediaPlan)
      return plan?.kind === kind && (kind !== 'audio' || plan.input.action === format)
    } catch { return false }
  })
  if (!source) return
  return {
    ...beginLocalReview(t, ''),
    localMediaReview: undefined,
    mediaPlan: undefined,
    inspectedSource: { turnId: source.id, kind },
  } satisfies Turn
}
export function beginLocalVisual(t: Thread, mediaPlan: string): Turn {
  return { ...beginLocalReview(t,mediaPlan), localMediaReview:undefined, localVisual:true }
}
export function beginLocalEffect(t: Thread, action?: 'speech' | 'music'): Turn {
  if (pending(t) || !t.draft.trim() || t.draft.length > draftLimit) throw Error('请确认有效的本机音频要求。')
  return {
    id: uid(), prompt: t.draft.trim(), reply: '', error: '', state: 'running', localEffect: true, localAudio: action,
    at: Date.now(), engine: t.engine, agent: '', target: '', scope: scope(t), mode: 'chat',
    model: '', service: '', context: 0,
  }
}
export function append(t: Thread, turn: Turn): Thread {
  return {
    ...t,
    title: t.title || (turn.privateTask ? turn.agent : turn.prompt.replace(/\s+/g, ' ').slice(0, 30)),
    draft: '',
    turns: [...t.turns, turn],
    updated: turn.at,
  }
}
export function finish(
  t: Thread,
  id: string,
  state: 'done' | 'failed' | 'stopped',
  text: string,
): Thread {
  if (!pending(t) || t.turns.at(-1)?.id !== id) return t
  return {
    ...t,
    turns: t.turns.map((r) =>
      r.id === id
        ? { ...r, state, reply: state === 'done' ? text : '', error: state === 'done' ? '' : text }
        : r,
    ),
  }
}
export function serialize(d: Desk, privateDraft?: (text: string) => boolean, privateAgent?: string, retained: RetainedChat[] = []) {
  const threads = d.threads.filter(
    (t) =>
      !t.temporary &&
      (t.title ||
        t.draft ||
        t.turns.length ||
        t.pinned ||
        t.project ||
        t.agent ||
        t.model !== 'default' ||
        t.engine !== 'pi' ||
        t.levels ||
        t.readonlyCode ||
        t.memoryDisabled ||
        t.mode !== 'chat'),
  )
  return JSON.stringify({
    projects: d.projects,
    threads: [...threads.map((t) => ({
      ...t,
      draft: (privateAgent && t.agent === privateAgent) || privateDraft?.(t.draft) ? '' : t.draft,
      turns: t.turns.map(({ filenames, followDraft, transientFile, transientMedia, ...turn }) =>
        turn.privateTask
          ? {
              ...turn,
              prompt: turn.agent,
              step: undefined,
              steps: undefined,
              summary: undefined,
              error: turn.error ? '企业排查已中断，请核对后继续。' : '',
              reply: '企业详情仅在当前窗口可用。',
            }
          : turn,
      ),
    })), ...retained.map((r) => r.record)],
    active: threads.some((t) => t.id === d.active) ? d.active : '',
  })
}
export const emptyStorage = JSON.stringify({ projects: [], threads: [], active: '' })
type RetainedChat = {
  id: string
  project: string | null
  record: Thread
  view?: { title: string; engines: string[]; draft: string; turns: Pick<Turn, 'id' | 'prompt' | 'reply'>[] }
}

// Keep unreadable records outside Desk, which is the only executable conversation context.
export function restoreChats(raw: string, isolate = true, defaultEngine: Engine = legacyEngine): { data: Desk; retained: RetainedChat[] } {
  const d = JSON.parse(raw) as Desk
  const ids = new Set<string>()
  const unique = (id: string) => typeof id === 'string' && !!id && !ids.has(id) && !!ids.add(id)
  const strings = (...fields: unknown[]) => fields.every((v) => typeof v === 'string')
  const bool = (...fields: unknown[]) => fields.every((v) => typeof v === 'boolean')
  const invalid = () => {
    throw Error('聊天数据异常，原始内容已保留，本窗口暂停保存')
  }
  const record = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)
  if (!record(d) || !Array.isArray(d.projects) || !Array.isArray(d.threads) || !strings(d.active)) return invalid()
  for (const p of d.projects)
    if (
      !record(p) ||
      !unique(p.id) ||
      !strings(p.name, p.path) ||
      (p.preferred !== undefined && !strings(p.preferred)) ||
      !p.path ||
      !bool(p.collapsed)
    )
      return invalid()
  // IDs and references are properties of the whole store, including isolated records.
  for (const t of d.threads) {
    if (!record(t) || !unique(t.id) || !Array.isArray(t.turns) ||
        (t.project !== null && !d.projects.some((p) => p.id === t.project))) return invalid()
    for (const r of t.turns)
      if (!record(r) || !unique(r.id)) return invalid()
  }
  if (d.active && !d.threads.some((t) => t.id === d.active)) return invalid()
  const threads: Thread[] = []
  const retained: RetainedChat[] = []
  const validEngineId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(id)
  for (const original of d.threads) {
    if (original.temporary !== false) return invalid()
    const t = { ...original, turns: original.turns.map((r) => ({ ...r })) }
    const values = [t.engine, ...t.turns.map((r) => r.engine)]
    const validIds = values.every(validEngineId)
    const unknown = validIds ? [...new Set(values.filter((id) => !Object.hasOwn(engines, id)))] : []
    const valid = validateThread(t)
    if (valid && validIds && !unknown.length) {
      threads.push(t)
    } else {
      if (!isolate) return invalid()
      retained.push({
        id: original.id,
        project: original.project,
        record: original,
        // Text only: no rich content, private task context, or runnable receipt is projected.
        ...(valid && validIds ? { view: {
          title: t.title || '未命名会话', engines: unknown, draft: t.draft,
          turns: t.turns.map(({ id, prompt, reply, privateTask }) => privateTask
            ? { id, prompt: '企业排查', reply: '企业详情仅在原窗口可用。' }
            : { id, prompt, reply }),
        } } : {}),
      })
    }
  }
  return { data: ensure({ ...d, threads }, defaultEngine), retained }
  function validateThread(t: Thread) {
      if (t.mode === undefined) t.mode = 'chat'
      if (
        (t.readonlyCode !== undefined && typeof t.readonlyCode !== 'boolean') ||
        (t.memoryDisabled !== undefined && typeof t.memoryDisabled !== 'boolean') ||
        (t.levels !== undefined &&
          (!t.levels ||
            typeof t.levels !== 'object' ||
            Array.isArray(t.levels) ||
            Object.values(t.levels).some((l) => typeof l !== 'string' || !Object.hasOwn(efforts, l)))) ||
        !strings(t.mode) ||
        !Object.hasOwn(modes, t.mode) ||
        (t.generation !== undefined && !strings(t.generation)) ||
        (t.nativeFork !== undefined &&
          (!record(t.nativeFork) ||
            typeof t.nativeFork.conversationId !== 'string' ||
            typeof t.nativeFork.turnId !== 'string' ||
            !/^[a-f0-9-]{36}$/.test(t.nativeFork.conversationId) ||
            !/^[a-f0-9-]{36}$/.test(t.nativeFork.turnId) ||
            t.engine !== 'codex')) ||
        (t.nativeSeed !== undefined &&
          (!record(t.nativeSeed) ||
            !strings(t.nativeSeed.target) ||
            !t.nativeSeed.target ||
            t.engine !== 'codex' ||
            !Array.isArray(t.nativeSeed.entries) ||
            t.nativeSeed.entries.length > 24 ||
            t.nativeSeed.entries.length % 2 !== 0 ||
            t.nativeSeed.entries.some((entry, index) =>
              !record(entry) ||
              entry.role !== (index % 2 === 0 ? 'user' : 'assistant') ||
              typeof entry.content !== 'string' ||
              !entry.content.trim()) ||
            new TextEncoder().encode(t.nativeSeed.entries.map((entry) => entry.content).join('')).length > 65536)) ||
        t.draft?.length > draftLimit ||
        !strings(t.title, t.draft, t.model, t.agent) ||
        t.temporary !== false ||
        !bool(t.archived, t.pinned) ||
        !Number.isFinite(t.updated) ||
        !Array.isArray(t.turns)
      )
        return false
      for (const r of t.turns) {
        delete r.filenames
        const point = r.receipt?.point
        if (
          point !== undefined &&
          (!point ||
            !Array.isArray(point.paths) ||
            !point.paths.length ||
            point.paths.length !== r.receipt?.count ||
            point.paths.some((p) => typeof p !== 'string' || !p) ||
            new Set(point.paths).size !== point.paths.length ||
            typeof point.digest !== 'string' ||
            !/^[a-f0-9]{64}$/.test(point.digest))
        )
          return false
        if (
          (r.verify !== undefined && r.verify !== true) ||
          (r.privateTask !== undefined && r.privateTask !== true) ||
          (r.file !== undefined &&
            (typeof r.file !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(r.file))) ||
          (r.localMediaReview !== undefined && (r.localMediaReview !== true || !r.mediaPlan)) ||
          (r.localEffect !== undefined && (r.localEffect !== true || !!r.localMediaReview || (r.mediaId ? !r.mediaDigest : !!r.mediaDigest))) ||
          (r.localVisual !== undefined && (r.localVisual !== true || !r.mediaPlan || r.localMediaReview || r.localEffect)) ||
          (r.localAudio !== undefined && (!r.localEffect || !['speech','music'].includes(r.localAudio))) ||
          (r.transientMedia !== undefined) ||
          (r.inspectedSource !== undefined && (!r.inspectedSource || !['image','video','audio'].includes(r.inspectedSource.kind) ||
            typeof r.inspectedSource.turnId !== 'string' || !/^[a-f0-9-]{36}$/.test(r.inspectedSource.turnId))) ||
          (r.localReviewParent !== undefined && (!r.localMediaReview || typeof r.localReviewParent !== 'string')) ||
          (r.mediaDigest !== undefined &&
            ((!r.localMediaReview && !r.localEffect && !r.localVisual) || !r.mediaId || !/^[a-f0-9]{64}$/.test(r.mediaDigest))) ||
          (r.mediaPlan!==undefined&&(typeof r.mediaPlan!=='string'||r.mediaPlan.length>5100))||
          (r.mediaReview!==undefined&&(typeof r.mediaReview!=='string'||r.mediaReview.length>1400))||
          (r.mediaId!==undefined&&(typeof r.mediaId!=='string'||!/^(image|audio|video)-[0-9]+-[a-f0-9-]{36}$/.test(r.mediaId)))||
          (r.fileDigest !== undefined && (typeof r.fileDigest !== 'string' || !/^[a-f0-9]{64}$/.test(r.fileDigest))) ||
          (r.transientFile !== undefined) ||
          (r.fileError !== undefined && typeof r.fileError !== 'string') ||
          (r.fileSaveRequired !== undefined && (r.fileSaveRequired !== true || !r.file)) ||
          (r.fileRevision !== undefined &&
            (!r.file || !r.fileDigest || !r.fileRevision || typeof r.fileRevision.turn !== 'string' ||
              !/^[a-f0-9]{64}$/.test(r.fileRevision.digest))) ||
          (r.fileSavedAs !== undefined &&
            (!r.file || !r.fileDigest || typeof r.fileSavedAs !== 'string' || !r.fileSavedAs.trim() ||
              r.fileSavedAs.length > 255 || /[\\/\r\n\u0000]/u.test(r.fileSavedAs))) ||
          (r.usage !== undefined &&
            (!Array.isArray(r.usage) || r.usage.length > maxToolCalls + 1 || !r.usage.every(valid))) ||
          (r.receipt !== undefined &&
            (!r.receipt ||
              !Number.isInteger(r.receipt.count) ||
              r.receipt.count < 0 ||
              r.receipt.count > 4 ||
              typeof r.receipt.edit !== 'string' ||
              typeof r.receipt.test !== 'string' ||
              !Object.hasOwn(editStatus, r.receipt.edit) ||
              !Object.hasOwn(testStatus, r.receipt.test))) ||
          (r.profile !== undefined && !Object.hasOwn(profileTitles, r.profile)) ||
          (r.effort !== undefined && !Object.hasOwn(efforts, r.effort)) ||
          ![r.summary, r.notice, r.step, r.scope, r.mode].every(
            (v) => v === undefined || typeof v === 'string',
          ) ||
          ![r.steps, r.actions, r.sources].every(
            (v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string')),
          ) ||
          !strings(r.prompt, r.reply, r.error, r.target, r.service, r.model, r.agent, r.state) ||
          !Number.isFinite(r.at) ||
          !Number.isInteger(r.context) ||
          !['running', 'stopped', 'interrupted', 'failed', 'done'].includes(r.state)
        )
          return false
        if (r.mediaSubmissions !== undefined) {
          if (!Array.isArray(r.mediaSubmissions) || r.mediaSubmissions.length > 100) return false
          const states = ['blocked', 'sent', 'unknown', 'accepted', 'delivered', 'failed', 'cancelled', 'abandoned']
          const providerStates = ['running', 'completed', 'failed', 'downloading', 'download_failed']
          for (const item of r.mediaSubmissions) {
            if (!record(item) || Object.keys(item).some(key => !['callId', 'kind', 'state', 'taskId', 'requestId', 'reason', 'providerStatus', 'submittedAt', 'artifactIds'].includes(key))) return false
            if (typeof item.callId !== 'string' || !item.callId || item.callId.length > 160 || !['image', 'video'].includes(item.kind) || !states.includes(item.state)) return false
            if (![item.taskId, item.requestId, item.reason].every(v => v === undefined || (typeof v === 'string' && v.length <= 2000))) return false
            if (item.providerStatus !== undefined && !providerStates.includes(item.providerStatus)) return false
            if (item.submittedAt !== undefined && (typeof item.submittedAt !== 'number' || !Number.isFinite(item.submittedAt))) return false
            if (item.artifactIds !== undefined && (!Array.isArray(item.artifactIds) || item.artifactIds.length > 100 || !item.artifactIds.every(v => typeof v === 'string' && v.length <= 160))) return false
            if (item.state === 'sent') { item.state = 'unknown'; item.reason = item.reason || '应用退出时提交未完成，结果待核对' }
          }
        }
        if (r.mediaCreation !== undefined) {
          const m = r.mediaCreation
          if (!record(m) || Object.keys(m).some(key => !['kind', 'adapterId', 'serviceId', 'model', 'baseUrl', 'operation', 'prompt', 'parameters'].includes(key))) return false
          if (!['image', 'video'].includes(m.kind) || ![m.adapterId, m.serviceId, m.model, m.baseUrl, m.operation, m.prompt].every(v => typeof v === 'string')) return false
          if (!record(m.parameters) || JSON.stringify(m.parameters).length > 65536) return false
          if (Object.keys(m.parameters).some(key => /api.?key|token|password|secret/i.test(key))) return false
        }
        if (r.mediaArtifacts !== undefined) {
          if (!Array.isArray(r.mediaArtifacts) || r.mediaArtifacts.length > 200) return false
          for (const item of r.mediaArtifacts) {
            if (!record(item) || Object.keys(item).some(key => !['id', 'name', 'kind', 'path', 'bytes', 'favorite'].includes(key))) return false
            if (typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || !['image', 'video'].includes(item.kind)) return false
            if (item.path !== undefined && typeof item.path !== 'string') return false
            if (item.bytes !== undefined && (typeof item.bytes !== 'number' || !Number.isFinite(item.bytes) || item.bytes < 0)) return false
            if (item.favorite !== undefined && typeof item.favorite !== 'boolean') return false
          }
        }
        if (r.file && !Object.hasOwn(extension, r.file)) {
          delete r.file
          r.fileError = '当前版本未安装该文件技能，已保留正文。'
        }
        const ref = r.template
        if (
          ref &&
          (!r.file ||
            ref.kind !== r.file ||
            typeof ref.name !== 'string' ||
            typeof ref.id !== 'string' ||
            !/^[a-z0-9-]{1,64}$/.test(ref.id) ||
            !Number.isInteger(ref.pages) ||
            ref.pages < 1 ||
            ref.pages > 50 ||
            !['style', 'fill'].includes(ref.mode))
        )
          delete r.template
        if (r.state === 'running') {
          r.state = 'interrupted'
          r.error =
            r.receipt?.edit === 'applied'
              ? '上次运行中断，文件已写入。请先核对结果，避免重复修改。'
              : '上次运行中断，服务可能已收到请求。可恢复输入后重新发送。'
        }
      }
    return true
  }
}
export function restore(raw: string): Desk {
  return restoreChats(raw, false).data
}
