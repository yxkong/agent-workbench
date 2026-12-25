import { officePlaceholder,suite,officeKind,officeAgent,formatChoices } from '../creation/catalog'
import {MediaProposal} from '../creation/MediaProposal'
import { BaseMediaContext, ModelCreationPanel } from '../creation/ModelCreationPanel'
import { useAdapterMediaRunner } from '../creation/useAdapterMediaRunner'
import { MediaSubmissionList } from '../creation/MediaSubmissionList'
import { deliveredMediaArtifactCount, type MediaKind } from '../creation/mediaFlow'
import { LocalEffectOutput } from '../creation/MediaStudio'
import { Attachment } from '../creation/Attachment'
import { TemplatePicker } from '../creation/TemplatePicker'
import { requiresPanel } from '../core/studio'
import { MessageComposer, ComposerModelButton, TaskComposer } from './MessageComposer'
import { TaskHistory } from './TaskHistory'
import { InspectionMemory } from './InspectionMemory'
import { turnOutcome } from './taskSummary'
import type { TaskRef } from '../core/tasks'
import { Meter, TurnUsage } from './Meter'
import { Live, Reasoning, Formatted } from './Live'
import { ChatTools, useMenus } from './menus'
import {
  policies,
  profileTitles,
  permissionHint,
  supportsTools,
  testsAllowed,
  customPolicy,
  type Policy,
} from '../project/modes'
import { ActiveProject } from '../project/ActiveProject'
import { UseInChat } from '../project'
import { Context } from '../project/Context'
import { Changes } from '../project/Changes'
import { modes, suggestsProject, projectFlow, type Mode } from '../project/tasks'
import { Dialog } from '../Dialog'
import { isTauri } from '@tauri-apps/api/core'
import { PersonalMemory } from './PersonalMemory'
import {
  ShieldCheck,
  Map,
  Code2,
  ScanSearch,
  ArrowRight,
  Sparkles,
  Image as ImageIcon,
  Film,
  Cable,
  ArrowDown,
} from 'lucide-react'
import { ModelMenu } from '../models/Picker'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Folder,
  FolderPlus,
  GitFork,
  MessageCircle,
  MessageCircleDashed,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  X,
} from 'lucide-react'
import product from '@product'
import type { Agent } from '../core/runtime'
import { hasKey, protocols, efforts, type Effort } from '../models/services'
import { localReviewOutcome } from './taskSummary'
import { draftLimit, engines, history, isEngine, legacyEngine, startsWithQuestion, type Engine, type Turn } from './state'
import { blocked, engineMode } from './execute'
import { currentInstruction, guidanceOnly, officePreference } from './currentInstruction'
import { useDesk, type Controller } from './useDesk'
import { Sidebar } from './Sidebar'

type Props = {
  page: number
  navigate: (i: number) => void
  agents: Agent[]
  choose: (a: Agent) => void
  remember: (method: Agent, turn: Turn) => void
  editor: ReactNode
  warning: string
  children: ReactNode
}
export type FrameProps = Pick<Props, 'page' | 'navigate' | 'children'> & { c: Controller }
export function Workbench({
  page,
  navigate,
  agents,
  choose,
  warning,
  children,
  remember,
  editor,
}: Props) {
  const [fold, toggle] = useState(false)
  const c = useDesk(agents, () => navigate(-1), remember)
  const jump = useRef<TaskRef | null>(null)
  const main = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    main.current?.scrollTo({ top: 0 })
  }, [page])
  const error = c.warn || warning || c.error
  const activeProject = {
    thread: c.thread.id,
    engine: c.thread.engine,
    engineReason: c.reason,
    current: c.project,
    projects: c.data.projects,
  }
  const content = (
    <main ref={main}>
      {error && (
        <p role="alert" className="error banner">
          {error}
          {c.error && (
            <button className="mini" onClick={() => c.show('')}>
              <X />
            </button>
          )}
        </p>
      )}
      {page === -1 ? (
        <ActiveProject.Provider value={activeProject}>
          {c.retainedChats.length > 0 && (
            <details className="history-recovery">
              <summary>保留的旧会话（{c.retainedChats.length}）</summary>
              <p>这些记录不会用于新任务。缺少或损坏的记录已隔离，未改写原始记录。</p>
              {c.retainedChats.some(({ view }) => !view) && (
                <p>待恢复：{c.retainedChats.filter(({ view }) => !view).length} 条</p>
              )}
              {c.retainedChats.flatMap(({ id, view }) => view ? [
                <details key={id}>
                  <summary>{view.title} · 只读</summary>
                  <p>当前版本不支持的引擎：{view.engines.join('、')}</p>
                  {view.draft && <p className="history-recovery-text">草稿：{view.draft}</p>}
                  {view.turns.map((turn) => (
                    <div key={turn.id}>
                      <p className="history-recovery-text">你：{turn.prompt}</p>
                      {turn.reply && <p className="history-recovery-text">回复：{turn.reply}</p>}
                    </div>
                  ))}
                </details>,
              ] : [])}
            </details>
          )}
          <Chat key={c.thread.id} jump={jump} c={c} choose={choose} catalog={() => navigate(1)} history={() => navigate(3)} />
        </ActiveProject.Provider>
      ) : (
        <>
          <button className="back-chat" onClick={c.focus}>
            <MessageCircle />
            返回聊天
          </button>
          {page === 3 ? (
            <TaskHistory
              productId={product.identifier}
              threads={c.data.threads}
              reviewModelRef={c.thread.model}
              onOpen={(ref) => {
                jump.current = ref
                c.select(ref.threadId)
              }}
            />
          ) : (
            <ActiveProject.Provider value={{ ...activeProject, add: () => void c.add() }}>
              <UseInChat.Provider value={c.launchAgent}>{children}</UseInChat.Provider>
            </ActiveProject.Provider>
          )}
        </>
      )}
      <ActiveProject.Provider value={activeProject}>
        <UseInChat.Provider value={c.launchAgent}>{editor}</UseInChat.Provider>
      </ActiveProject.Provider>
    </main>
  )
  if (product.Frame)
    return (
      <product.Frame c={c} page={page} navigate={navigate}>
        {content}
      </product.Frame>
    )
  return (
    <div className={'shell' + (fold ? ' folded' : '')}>
      <Sidebar c={c} page={page} navigate={navigate} fold={fold} toggle={() => toggle(!fold)} />
      {content}
    </div>
  )
}
const icons = { chat: MessageCircle, plan: Map, review: ScanSearch, code: Code2 }
type Menu = 'permission' | 'effort' | 'executor' | 'model' | 'agent' | 'project' | ''
function Chat({
  jump,
  c,
  choose,
  catalog,
  history: openTaskHistory,
}: {
  jump: { current: TaskRef | null }
  c: Controller
  choose: (a: Agent) => void
  catalog: () => void
  history: () => void
}) {
  const { thread: t, project, area, service, agent, busy, book, reason } = c
  const [menu, open] = useState<Menu>('')
  const engineTrigger = useRef<HTMLButtonElement>(null)
  const [showMemory, setShowMemory] = useState<{ thread: string; project?: string; proposed?: boolean; proposedFormat?: import('../creation/office').FileKind; projectPreferred?: boolean }>()
  const [engineSettings, setEngineSettings] = useState<{ expected: string | null; value: string; error?: string }>()
  function openEngineSettings() {
    let expected: string | null
    try {
      expected = c.readDefaultEngine()
    } catch {
      c.show('无法读取默认执行器，未改变当前会话。')
      return
    }
    open('')
    setEngineSettings({ expected, value: expected ?? legacyEngine })
  }
  const [query, search] = useState('')
  const [revoked, reportRevoked] = useState(false)
  const [verify, setVerify] = useState(false)
  const canVerify =
    !!project &&
    t.mode === 'code' &&
    !c.activeSkill &&
    supportsTools(t.engine) &&
    testsAllowed(c.access.policy)
  useEffect(
    () => setVerify(false),
    [t.id, t.engine, t.model, t.agent, t.mode, t.project, c.access.policy, c.access.destination, busy],
  )
  function pickFiles() {
    c.requestReview(true)
  }
  const ModeIcon = icons[t.mode]
  const mode = modes[t.mode]
  const [baseCreation, setBaseCreation] = useState<{ mounted: boolean; open: boolean; kind: MediaKind; prefill?: Turn; nonce: number }>({ mounted: false, open: false, kind: 'image', nonce: 0 })
  const baseRunner = useAdapterMediaRunner({
    thread: t,
    onPatchTurns: (turns) => c.patch({ turns }),
    onRefillToPanel: (turn) => setBaseCreation({ mounted: true, open: true, kind: turn.mediaCreation?.kind || 'image', prefill: turn, nonce: Date.now() }),
  })
  function openBasePanel(kind: MediaKind, prefillTurn?: Turn) {
    if (product.createAsset) { void openSiteCreation(kind); return }
    setBaseCreation(s => ({ mounted: true, open: true, kind, prefill: prefillTurn || s.prefill, nonce: s.nonce + 1 }))
  }
  useEffect(() => {
    setBaseCreation(s => ({ ...s, open: false, prefill: undefined }))
  }, [t.id])
  async function openSiteCreation(kind: 'image' | 'video') {
    if (!product.createAsset) return
    c.show('')
    try {
      const images = (c.files.payload ?? []).filter((item) => item.mime.startsWith('image/')).slice(0, 4)
      await product.createAsset(kind, { prompt: t.draft, images })
    } catch (error) {
      c.show(error instanceof Error ? error.message : '无法打开创作面板')
    }
  }
  function submit() {
    if (c.files.reading || busy) return
    if (c.localReview || c.localEffect || c.localVisual) return void c.send()
    const preference = c.files.files.length || c.files.template ? undefined : officePreference(t.draft)
    if (preference) {
      const projectPreferred=preference.scope==='project'
      if (isTauri() && !t.temporary && !c.bound && (projectPreferred ? !!project : (!t.project && t.mode === 'chat'))) {
        setShowMemory({thread:t.id,project:project?.id,proposed:preference.reuseLayout,
          proposedFormat:preference.format,projectPreferred})
      } else {
        c.show('此偏好需要在对应的本机聊天或已授权项目中确认，当前草稿未发送。')
      }
      return
    }
    const direct = currentInstruction(t.draft)
    if (t.mode === 'chat' && !t.temporary && !guidanceOnly(t.draft) &&
      /(?:用|让|请)模型/u.test(direct) && /(?:核验|复核|验证)/u.test(direct) &&
      /(?:Excel|xlsx|工作簿)/iu.test(direct) && /原件|原版/u.test(direct)) {
      c.show('请选择已交付的本机 Excel 工作簿，再确认本轮模型和发送范围。草稿已保留，未发送。')
      openTaskHistory()
      return
    }
    if (!c.files.prompt(t.draft)) return
    const previous = t.turns.at(-1)
    if (
      previous &&
      !t.temporary &&
      !c.files.files.length &&
      c.canReuse(previous) &&
      /^(?:请|帮我)?(?:将|把)?(?:刚才|上面|这次|这套|这个|刚刚)?(?:的)?(?:工作|排查|制作|处理)?(?:流程|方法|步骤|操作|任务)?(?:保存|存|做|封装)(?:为|成)(?:一个)?(?:新的?)?(?:智能体|助手)[。！!]?$/u.test(
        t.draft.trim(),
      )
    ) {
      c.reuse(previous, true)
      return
    }
    if (reason) return toggle('executor')
    if (!service || needsKey) return open('model')
    if (t.mode !== 'chat' && !project && !t.temporary) return toggle('project')
    void c.send(undefined, canVerify && verify)
  }
  function beginMode(next: Mode, prompt = '') {
    if (t.temporary && next !== 'chat') return
    if (prompt && !t.draft) c.patch({ draft: prompt })
    c.activate(undefined, next)
    done()
  }
  const started = !!t.turns.length
  const completed = t.turns.filter((r) => r.state === 'done').length
  const context = service ? history(t, service).length / 2 : 0
  const [advanced, showAdvanced] = useState(false)
  const [customizing, customize] = useState(false)
  function toggle(next: Menu) {
    showAdvanced(false)
    open(menu === next ? '' : next)
    search('')
  }
  function done() {
    open('')
    c.focus()
  }
  function manage() {
    open('')
    c.manage()
  }
  function setEngine(engine: Engine) {
    c.patch({ engine })
    done()
  }
  const chatTools = useContext(ChatTools)
  const root = useRef<HTMLElement>(null)
  useMenus(root, menu, () => open(''))
  const [move, confirmMove] = useState<{ id?: string | null; name: string }>()
  function moveProject(id?: string | null) {
    open('')
    if (id === t.project) return
    if (started)
      confirmMove({
        id,
        name:
          id === undefined ? '新目录' : (c.data.projects.find((p) => p.id === id)?.name ?? '独立聊天'),
      })
    else if (id === undefined) void c.add(undefined, t.id)
    else c.moveTo(id)
  }
  const timeline = useRef<HTMLDivElement>(null)
  const [taskInput, mountTaskInput] = useState<HTMLDivElement | null>(null)
  const [attached, attach] = useState(false)
  const lastTurn = t.turns.at(-1)
  const preparing = lastTurn?.privateTask && lastTurn.state === 'running' ? lastTurn : undefined
  const followDraft = lastTurn?.followDraft
  const outlet = useMemo(
    () => (taskInput ? { node: taskInput, attach, draft: followDraft } : null),
    [taskInput, followDraft],
  )
  useEffect(() => {
    if (attached && lastTurn && followDraft) c.setFollowDraft(lastTurn, '')
  }, [attached, lastTurn, followDraft])
  const taskSkill = c.activeSkill ?? (c.bound ? product.conversation : undefined)
  const [away, setAway] = useState(false)
  const follow = useRef(true)
  const lastTop = useRef(0)
  const previous = useRef<string | undefined>(undefined)
  function bottom() {
    follow.current = true
    setAway(false)
    const el = timeline.current
    if (el) {
      el.scrollTop = el.scrollHeight
      lastTop.current = el.scrollTop
    }
  }
  useLayoutEffect(() => {
    if (follow.current || t.turns.at(-1)?.id !== previous.current) bottom()
    previous.current = t.turns.at(-1)?.id
  }, [t.turns])
  useLayoutEffect(() => {
    const ref = jump.current
    jump.current = null
    if (!ref || ref.threadId !== t.id) return
    const el = Array.from(timeline.current?.querySelectorAll<HTMLElement>('[data-turn]') ?? []).find(
      (node) => node.dataset.turn === ref.taskId,
    )
    if (el) {
      follow.current = false
      el.scrollIntoView({ block: 'start' })
    }
  }, [jump, t.id])
  useEffect(() => {
    const viewport = timeline.current
    const content = viewport?.firstElementChild
    if (!viewport || !content) return
    const watch = new ResizeObserver(() => {
      if (follow.current) bottom()
    })
    watch.observe(viewport)
    watch.observe(content)
    return () => watch.disconnect()
  }, [started])
  const list = (Object.keys(engines) as Engine[]).filter(
    (id) =>
      (advanced || id === t.engine || (supportsTools(id) && !blocked(id, c.probes))) &&
      engines[id].toLowerCase().includes(query.trim().toLowerCase()),
  )
  const needsKey = !c.localReview && !c.localEffect && !c.localVisual && service?.needsKey && !hasKey(service)
  const contextHint =
    completed > context ? (context ? '仅带入最近 ' + context + ' 轮' : '本轮不带入历史') : ''
  const status = service
    ? service.name + ' · ' + protocols[service.protocol].label + ' · ' + service.baseUrl
    : ''
  return (
    <section ref={root} className={'chat ' + (started ? 'has-turns' : 'welcome')}>
      <header className="top">
        {chatTools}
        <div className="line crumbs">
          <div className="popup projects">
            <button
              className="pick"
              title={project?.path ?? '选择项目'}
              aria-label="选择项目"
              aria-expanded={menu === 'project'}
              disabled={busy || c.approval || t.temporary}
              onClick={() => toggle('project')}
            >
              {t.temporary ? <MessageCircleDashed /> : <Folder />}
              <span>{project?.name ?? (t.temporary ? '临时聊天' : '选择项目')}</span>
              {!t.temporary && <ChevronDown />}
            </button>
            {menu === 'project' && (
              <div className="options-pop">
                <button aria-pressed={!project} onClick={() => moveProject(null)}>
                  独立聊天
                </button>
                {c.data.projects.map((p) => (
                  <button key={p.id} aria-pressed={p.id === t.project} onClick={() => moveProject(p.id)}>
                    <span>
                      {p.name}
                      <em>{p.path}</em>
                    </span>
                    {p.id === t.project && <Check />}
                  </button>
                ))}
                <button aria-label="选择新的项目目录" onClick={() => moveProject()}>
                  <FolderPlus />
                  添加项目
                </button>
                <p>
                  {started
                    ? '移动聊天会保留记录，后续请求不跨项目带入历史。'
                    : '选择目录会保留输入。项目任务可自动检索或手选文件。'}
                </p>
              </div>
            )}
          </div>
          {t.title && (
            <>
              <ChevronRight />
              <b title={t.title}>{t.title}</b>
            </>
          )}
        </div>
        <div className="popup engines">
          <Meter c={c} />
          <button
            className={'pick permission' + (c.access.policy === 'full' ? ' full-access' : '')}
            aria-label="查看权限"
            title="本次会话权限"
            aria-expanded={menu === 'permission'}
            onClick={() => {
              customize(false)
              reportRevoked(false)
              toggle('permission')
            }}
          >
            <ShieldCheck />
            {'权限 · ' + (t.mode === 'chat'
              ? project
                ? '不读项目'
                : '仅对话'
              : c.access.policy === 'auto'
                ? '自动编辑'
                : policies[c.access.policy].title)}
            <ChevronDown />
          </button>
          {menu === 'permission' && (
            <div className="options-pop permission-menu" aria-label="本次会话权限">
              <p>
                {mode.title} · {engines[t.engine]}
                {project ? ' · ' + project.name : ''}
              </p>
              {customizing && (
                <button className="permission-return" onClick={() => customize(false)}>
                  ‹ 返回权限 · 自定义
                </button>
              )}
              {(
                (customizing
                  ? ['batch', 'auto', 'patch', 'assist']
                  : ['read', 'batch', 'auto', 'full']) as Policy[]
              ).map((id) => (
                <button
                  key={id}
                  aria-label={policies[id].title}
                  aria-pressed={c.access.policy === id}
                  className={id === 'full' ? 'full-access' : ''}
                  disabled={
                    busy ||
                    c.approval ||
                    c.access.waiting ||
                    (!project && id !== 'read') ||
                    (id === 'full' && !supportsTools(t.engine))
                  }
                  onClick={async () => {
                    if (await c.access.choose(id)) done()
                  }}
                >
                  <span>
                    {customizing ? permissionHint(id) : policies[id].title}
                    <em>
                      {id === 'full' && !supportsTools(t.engine)
                        ? '请先切换到 Pi、Codex、Claude Code 或 dsh'
                        : policies[id].hint}
                    </em>
                  </span>
                  {id === c.access.policy && <Check />}
                </button>
              ))}
              {!customizing && (
                <button
                  aria-label="自定义"
                  aria-pressed={customPolicy(c.access.policy)}
                  disabled={!project || busy || c.approval || c.access.waiting}
                  onClick={() => customize(true)}
                >
                  <span>
                    自定义<em>分别设置文件修改和测试权限。</em>
                  </span>
                  <ChevronRight />
                </button>
              )}
              {c.access.error && <p role="alert">{c.access.error}</p>}
              {c.access.policy === 'full' && <p>已开启完全访问，离开会话后失效。</p>}
              {project &&
                (revoked ? (
                  <p role="status">已撤销。再次使用需信任此目录。</p>
                ) : (
                  <button
                    className="revoke"
                    title={project.path}
                    disabled={!c.canRevoke || c.access.waiting}
                    onClick={async () => {
                      if (await c.revoke()) reportRevoked(true)
                      else done()
                    }}
                  >
                    撤销项目访问
                  </button>
                ))}
            </div>
          )}

          <button
            className="pick"
            ref={engineTrigger}
            aria-label="切换执行器"
            aria-expanded={menu === 'executor'}
            disabled={busy}
            title="执行器：负责运行工具与代码的本机引擎"
            onClick={() => toggle('executor')}
          >
            <Cpu />
            {'执行器 · ' + engines[t.engine]}
            <ChevronDown />
          </button>
          {menu === 'executor' && (
            <div className="options-pop">
              <div className="find">
                <Search />
                <input
                  autoFocus
                  placeholder="搜索执行器"
                  aria-label="搜索执行器"
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
                <button className="mini" title="重新检测" onClick={() => void c.detect()}>
                  <RefreshCw />
                </button>
              </div>
              {list.map((id) => {
                const unavailable = blocked(id, c.probes)
                const info = c.probes.find((x) => x.id === id)
                return (
                  <button
                    key={id}
                    disabled={!!unavailable}
                    aria-pressed={t.engine === id}
                    aria-label={engines[id]}
                    onClick={() => setEngine(id)}
                  >
                    <span>
                      {engines[id]}
                      <em>{[info?.version, unavailable || engineMode(id, info?.version)].filter(Boolean).join(' · ')}</em>
                    </span>
                    {t.engine === id && <Check />}
                  </button>
                )
              })}
              {!list.length && <p>未找到执行器</p>}
              <button className="link" onClick={() => showAdvanced(!advanced)} aria-expanded={advanced}>
                {advanced ? '收起高级选项' : '高级选项'}
              </button>
              <button className="link" onClick={openEngineSettings}>新会话默认执行器</button>
              {isTauri() && !t.temporary && !c.bound && <button className="link" onClick={() => { open(''); setShowMemory({ thread:t.id, project:project?.id }) }}>本机记忆</button>}
            </div>
          )}
        </div>
      </header>
      {showMemory && showMemory.thread === t.id && showMemory.project === project?.id && !t.temporary && !c.bound && <PersonalMemory key={t.id+':' + (project?.id ?? '')}
        proposed={showMemory.proposed} proposedFormat={showMemory.proposedFormat} projectPreferred={showMemory.projectPreferred} project={project}
        paused={!!t.memoryDisabled} pause={(memoryDisabled) => c.patch({memoryDisabled})}
        close={() => setShowMemory(undefined)} returnFocusTo={engineTrigger.current ?? undefined} />}
      {engineSettings && (
        <Dialog title="新会话默认执行器" close={() => setEngineSettings(undefined)} returnFocusTo={engineTrigger.current ?? undefined}>
          <div className="modal-body overview">
            <p>只应用到随后新建的会话，不更改当前会话、草稿或在途任务。</p>
            <label>
              默认执行器
              <select value={engineSettings.value} onChange={(e) => setEngineSettings({ ...engineSettings, value: e.currentTarget.value, error: '' })}>
                {!isEngine(engineSettings.value) && <option disabled value={engineSettings.value}>当前版本不支持原默认设置</option>}
                {(Object.keys(engines) as Engine[]).map((id) => {
                  const current = c.probes.find((probe) => probe.id === id)
                  const reason = blocked(id, c.probes)
                  return <option key={id} value={id} disabled={!!reason}>{[engines[id], current?.version, reason].filter(Boolean).join(' · ')}</option>
                })}
              </select>
            </label>
            {engineSettings.error && <p role="alert">{engineSettings.error}</p>}
          </div>
          <footer className="modal-foot">
            <button className="sub" onClick={() => setEngineSettings(undefined)}>取消</button>
            <button className="primary" disabled={!isEngine(engineSettings.value) || !!blocked(engineSettings.value as Engine, c.probes)} onClick={() => {
              if (!isEngine(engineSettings.value)) return
              const error = c.setDefaultEngine(engineSettings.value, engineSettings.expected)
              setEngineSettings(error ? { ...engineSettings, error } : undefined)
            }}>保存默认</button>
          </footer>
        </Dialog>
      )}
      {move && (
        <Dialog title="移动当前聊天" close={() => confirmMove(undefined)}>
          <div className="modal-body overview">
            <p>
              将「{t.title || '当前聊天'}」移到「{move.name}
              」？现有记录和草稿会保留，后续请求不会带入原项目的历史。当前编辑授权和待应用的修改将失效。
            </p>
          </div>
          <footer className="modal-foot">
            <button className="sub" onClick={() => confirmMove(undefined)}>
              取消
            </button>
            <button
              className="primary"
              onClick={() => {
                confirmMove(undefined)
                if (move.id === undefined) void c.add(undefined, t.id)
                else c.moveTo(move.id)
              }}
            >
              {move.id === undefined ? '选择新目录' : '确认移动'}
            </button>
          </footer>
        </Dialog>
      )}
      {c.review && project && service && t.mode !== 'chat' && (
        <Context
          key={c.access.destination + t.id + t.mode}
          root={project.path}
          policy={c.access.policy}
          grant={c.access.token}
          thread={t.id}
          mode={t.mode}
          prompt={c.files.prompt(t.draft)}
          attachments={c.files.files.map((f) => f.name)}
          service={service}
          history={context}
          role={c.role?.name ?? mode.title}
          cancel={() => c.requestReview(false)}
          send={(selection) => {
            c.requestReview(false)
            void c.send(selection)
          }}
        />
      )}
      {started ? (
        <div
          className="timeline"
          ref={timeline}
          onScroll={(e) => {
            const el = e.currentTarget
            // A queued scroll event may observe a taller answer or a smaller viewport.
            // Only stop following if the reader actually moved up.
            const movedUp = el.scrollTop < lastTop.current - 1
            lastTop.current = el.scrollTop
            if (follow.current && !movedUp) return
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
            setAway(!follow.current)
          }}
        >
          <BaseMediaContext.Provider value={{ runner: baseRunner, openPanel: openBasePanel }}>
          <div className="measure" aria-live="polite">
            {t.turns.map((r) => (
              <TaskComposer.Provider
                key={r.id}
                value={
                  r.privateTask &&
                  r === t.turns.at(-1) &&
                  c.canReuse(r) &&
                  !t.draft &&
                  !c.files.files.length &&
                  !t.agent
                    ? outlet
                    : null
                }
              >
                <Exchange turn={r} c={c} />
              </TaskComposer.Provider>
            ))}
          </div>
          </BaseMediaContext.Provider>
        </div>
      ) : null}
      <div className="compose-area measure">
        {started && away && (
          <button className="to-last sub" onClick={bottom}>
            <ArrowDown />
            回到最新
          </button>
        )}
        {!started && (
          <div className="greeting">
            <img src={product.mark} alt="" />
            <h1>
              {taskSkill
                ? (c.available?.name ?? taskSkill.label)
                : agent && t.mode === 'chat'
                  ? agent.name
                  : t.temporary
                    ? '临时聊天'
                    : project
                      ? '在 ' + project.name + ' 中开始任务'
                      : '今天想做什么？'}
            </h1>
            {t.temporary && !agent && <p>关闭窗口后不保留这段对话。</p>}
            {agent && t.mode === 'chat' && agent.description && (
              <p className="agent-intro">{agent.description}</p>
            )}
          </div>
        )}
        {!taskSkill && t.mode !== 'chat' && (t.mode !== 'code' || t.agent || !project) && (
          <div className="task-banner">
            <ModeIcon />
            <b>{c.role?.name ?? mode.title}</b>
            {project && c.access.policy !== 'full' && (
              <button
                className="link"
                disabled={busy || c.approval || !t.draft.trim() || !service || needsKey || !!reason}
                title="只发送本次选中的源码"
                onClick={pickFiles}
              >
                手选文件
              </button>
            )}
            {!project && !t.temporary && (
              <button className="link" onClick={() => toggle('project')}>
                选择目录
              </button>
            )}
            <button
              className="mini"
              aria-label="使用默认助手"
              disabled={busy || c.approval}
              onClick={() => beginMode(project ? 'code' : 'chat')}
            >
              <X />
            </button>
          </div>
        )}
        {t.mode === 'chat' && !t.agent && project && !busy && suggestsProject(t.draft) && (
          <div className="task-banner">
            <Map />
            <span>当前仅使用对话和附件</span>
            <button className="link" onClick={() => beginMode('plan')}>
              结合项目分析
            </button>
          </div>
        )}
        {taskSkill && (
          <div className="line task-scope">
            <ScanSearch />
            {taskSkill.label} ·{' '}
            {c.available ? '只读查证' + (project ? ' · ' + project.name : '') : '当前账号不可用'}
            {c.available && taskSkill.budget && <small>{taskSkill.budget}</small>}
            {c.available && (
              <button className="link" disabled={busy} onClick={() => choose(c.available!)}>
                排查范围
              </button>
            )}
            <button className="link" onClick={c.skipSkill}>
              仅讨论
            </button>
          </div>
        )}
        <div className="private-entry" ref={mountTaskInput} />
        {!attached && (
          <>
            {baseCreation.mounted && (
              <div hidden={!baseCreation.open} style={{ marginBottom: 10 }}>
                <ModelCreationPanel
                  key={t.id}
                  runner={baseRunner}
                  thread={t}
                  services={book.items}
                  initialKind={baseCreation.kind}
                  kindNonce={baseCreation.nonce}
                  initialPrompt={t.draft}
                  prefillTurn={baseCreation.prefill}
                  prefillNonce={baseCreation.nonce}
                  onClose={() => setBaseCreation(s => ({ ...s, open: false }))}
                  onOpenSettings={() => c.manage()}
                />
              </div>
            )}
            {baseRunner.confirmElement}
            <MessageComposer
              files={c.files}
              context={
                  <>
                  {t.mode === 'chat' && <div className="office-formats media-create-entry" role="group" aria-label="会话创作">
                    <span className="media-create-label">创作</span>
                    <button type="button" aria-pressed={!product.createAsset && baseCreation.open && baseCreation.kind === 'image'} disabled={busy || c.files.reading} onClick={() => openBasePanel('image')} title="打开图片创作面板，原聊天草稿保留"><ImageIcon />生图</button>
                    <button type="button" aria-pressed={!product.createAsset && baseCreation.open && baseCreation.kind === 'video'} disabled={busy || c.files.reading} onClick={() => openBasePanel('video')} title="打开视频创作面板，原聊天草稿保留"><Film />生视频</button>
                  </div>}
                  {(t.agent===suite.id||officeKind(t.agent))&&<div className="office-formats" role="group" aria-label="办公套件格式">
                  <button disabled={busy||c.files.reading} aria-pressed={t.agent===suite.id} onClick={()=>{if(t.agent!==suite.id)c.activate(suite)}}>自动</button>
                  {formatChoices.map(k=>{const a=officeAgent(k)
                    return <button key={k} disabled={busy||c.files.reading} aria-pressed={a.id===t.agent} onClick={()=>{if(t.agent!==a.id)c.activate(a)}}>{a.name}</button>
                  })}</div>}
                  {c.files.templates&&<TemplatePicker
                    key={[t.id, t.project, c.files.kind].join(':')}
                    files={c.files}
                    disabled={busy || !!c.approval}
                    show={c.files.showTemplates(t.draft) || !!t.agent}
                    useDefault={!!officeKind(t.agent) && !t.turns.length}
                    personalMemory={isTauri() && !t.temporary && !c.bound && !t.memoryDisabled}
                    memoryProject={project?.path}
                  />}</>
              }
              filesDisabled={busy || c.approval}
              inputRef={area}
              maxLength={preparing ? 700 : draftLimit}
              autoFocus
              label="聊天输入"
              readOnly={c.steeringPending}
              placeholder={
                busy
                  ? '可以先写下一条，本轮结束后再发送…'
                  : t.mode !== 'chat'
                    ? '描述要完成的任务…'
                    : started && agent
                      ? '继续提问或说明要修改的内容…'
                      : (officePlaceholder(agent) ??
                        (project || agent ? '输入消息或粘贴附件…' : '描述任务，或粘贴材料制作文件…'))
              }
              draft={preparing ? (followDraft ?? '') : t.draft}
              onDraftChange={(draft) => {
                if (preparing) return c.setFollowDraft(preparing, draft)
                c.show('')
                c.patch({ draft })
              }}
              canSend={!busy && !!c.files.prompt(t.draft) && !c.access.waiting && !c.approval}
              onSend={submit}
              sendLabel="发送消息"
              sendTitle={
                c.localEffect
                  ? '制作本机音频'
                  : c.localVisual
                    ? '准备本机制作'
                  : c.localReview
                  ? '发送本机复核请求'
                  : reason
                    ? '选择可用执行器'
                  : !service || needsKey
                    ? '选择可用模型'
                    : t.mode === 'chat'
                      ? '发送消息'
                      : '发送项目任务'
              }
              needsSetup={!c.localReview && !c.localEffect && !c.localVisual && (!!reason || !service || needsKey || (t.mode !== 'chat' && !project))}
              onStop={busy ? () => c.stop() : undefined}
              stopDisabled={c.committing}
            >
              <div className="popup agents">
                <button
                  className="pick"
                  aria-label="选择智能体"
                  aria-expanded={menu === 'agent'}
                  disabled={busy || c.approval}
                  onClick={() => toggle('agent')}
                >
                  <Bot />
                  <span>
                    {(taskSkill ? c.available?.name : agent?.name) ??
                      (t.agent
                        ? '已失效'
                        : project
                          ? t.mode === 'chat'
                            ? '仅用对话'
                            : t.mode === 'code'
                              ? (c.role?.name ?? mode.title)
                              : mode.title
                          : '默认助手')}
                  </span>
                  <ChevronDown />
                </button>
                {menu === 'agent' && (
                  <div className="options-pop">
                    <div className="find">
                      <Search />
                      <input
                        autoFocus
                        aria-label="搜索智能体"
                        placeholder="按任务或名称查找"
                        value={query}
                        onChange={(e) => search(e.target.value)}
                      />
                    </div>
                    <button type="button" aria-pressed={!t.agent && !taskSkill} onClick={() => beginMode('chat')}>
                      <span><strong>默认助手</strong><em>通用对话与文本处理，不套用特定角色</em></span>
                      {!t.agent && !taskSkill && <Check />}
                    </button>
                    <div className="agent-menu-bar">
                      <span>助手与工作流</span>
                      <button type="button" className="link" onClick={catalog}>
                        <Settings2 />
                        管理智能体
                      </button>
                    </div>
                    {project && !query && (
                      <>
                        <button
                          onClick={() => {
                            done()
                            void c.attach()
                          }}
                        >
                          添加项目文本
                        </button>
                        {t.mode === 'code' && !t.agent && c.access.policy !== 'full' && (
                          <button
                            disabled={!t.draft.trim() || !service || needsKey || !!reason}
                            onClick={() => {
                              open('')
                              pickFiles()
                            }}
                          >
                            手选文件
                          </button>
                        )}
                        <button onClick={() => beginMode('chat')}>仅用对话内容</button>
                      </>
                    )}
                    {c.agents
                      .filter(
                        (a) =>
                          a.model &&
                          (a.name + a.description).toLowerCase().includes(query.trim().toLowerCase()),
                      )
                      .map((a) => {
                        let available = true
                        try {
                          product.prepare(a)
                        } catch {
                          available = false
                        }
                        const flow = projectFlow(a)
                        return (
                          <button
                            key={a.id}
                            aria-label={a.name}
                            disabled={!available || (!!flow && t.temporary)}
                            aria-pressed={c.role?.id === a.id}
                            onClick={() => {
                              if (a === c.available && !t.temporary && !t.draft && !c.files.files.length)
                                c.chooseSkill()
                              else if (requiresPanel(a)) choose(a)
                              else if (project && a.id === 'coding-partner') beginMode('code')
                              else c.activate(a)
                              done()
                            }}
                          >
                            <span>
                              {a.name} {flow && flow.mode !== 'code' && <small>只读</small>}
                              <em>
                                {flow && t.temporary
                                  ? '请在项目聊天中使用'
                                  : available
                                    ? a.description
                                    : '请先修复智能体配置'}
                              </em>
                            </span>
                            {t.agent === a.id && <Check />}
                          </button>
                        )
                      })}
                    {!c.agents.some((a) =>
                      (a.name + a.description).toLowerCase().includes(query.trim().toLowerCase()),
                    ) && <p>没有匹配的智能体</p>}
                  </div>
                )}
              </div>
              <div className="popup models">
                <ComposerModelButton
                  title={status || '设置模型'}
                  label="选择模型"
                  model={service?.model}
                  fallback={book.items.length ? '重新选择模型' : '连接模型'}
                  expanded={menu === 'model'}
                  disabled={busy}
                  onClick={() => toggle('model')}
                />
                {menu === 'model' && (
                  <ModelMenu
                    project={project}
                    remember={c.preferModel}
                    value={t.model}
                    choose={(model) => {
                      c.patch({ model })
                      done()
                    }}
                    manage={manage}
                  />
                )}
              </div>
              {service && (
                <div className="popup reasoning">
                  <button
                    className="pick"
                    aria-label="推理强度"
                    title={'推理强度 · ' + efforts[c.level]}
                    aria-expanded={menu === 'effort'}
                    disabled={busy}
                    onClick={() => toggle('effort')}
                  >
                    {c.level === 'auto' ? <Settings2 /> : '推理 · ' + efforts[c.level]}
                    <ChevronDown />
                  </button>
                  {menu === 'effort' && (
                    <div className="options-pop">
                      <button
                        aria-pressed={!t.levels?.[service.id]}
                        onClick={() => {
                          const levels = { ...t.levels }
                          delete levels[service.id]
                          c.patch({ levels: Object.keys(levels).length ? levels : undefined })
                          done()
                        }}
                      >
                        跟随模型 · {efforts[service.effort ?? 'auto']}
                        {!t.levels?.[service.id] && <Check />}
                      </button>
                      {(Object.keys(efforts) as Effort[])
                        .filter(
                          (id) =>
                            id !== 'auto' ||
                            (service.effort ?? 'auto') !== 'auto' ||
                            t.levels?.[service.id] === 'auto',
                        )
                        .map((id) => (
                          <button
                            aria-label={'推理强度 ' + efforts[id]}
                            key={id}
                            aria-pressed={t.levels?.[service.id] === id}
                            onClick={() => {
                              c.patch({ levels: { ...t.levels, [service.id]: id } })
                              done()
                            }}
                          >
                            {id === 'auto' ? '服务默认' : efforts[id]}
                            {t.levels?.[service.id] === id && <Check />}
                          </button>
                        ))}
                    </div>
                  )}
                </div>
              )}
            </MessageComposer>
            <div className="under">
              {!busy && canVerify && !!t.draft.trim() && (
                <label
                  className="verify-option"
                  title="仅本次自动项目任务。结构化写入后申请测试，失败时最多修正一次并复测。沿用当前权限。"
                >
                  <input
                    type="checkbox"
                    checked={verify}
                    onChange={(event) => setVerify(event.target.checked)}
                  />
                  改后测试并修复
                </label>
              )}
              {!busy && canVerify && verify && !!t.draft.trim() && (
                <span className="draft-status">会将测试失败摘要发给模型，最多修正一次</span>
              )}
              {preparing && followDraft && (
                <span role="status" className="draft-status">
                  已保留追问，排查结束后可发送。
                </span>
              )}
              {busy && t.draft.trim() && (
                <span role="status" className="draft-status">
                  {c.steeringPending
                    ? '等待本轮接收，已开始的操作不会撤销。'
                    : c.steer
                      ? '草稿未发送，可补充本轮或等结束后发送。'
                      : '草稿未发送，不影响本轮。结束后可手动发送。'}
                </span>
              )}
              {c.steeringPending ? (
                <button onClick={c.withdraw}>撤回补充</button>
              ) : (
                busy &&
                c.steer &&
                !!t.draft.trim() && (
                  <button
                    disabled={c.committing}
                    onClick={c.steer}
                    title="在下一次模型调用前更新要求，可能增加模型费用。已执行的操作会保留。"
                  >
                    补充本轮
                  </button>
                )
              )}
              {c.undoMerge && (
                <>
                  {!busy && <span role="status">已合并，尚未发送</span>}
                  <button onClick={c.undoMerge}>撤销合并</button>
                </>
              )}
              {t.temporary && <span>仅当前窗口保留</span>}
              {reason && (
                <button onClick={() => toggle('executor')}>
                  {reason} <ArrowRight />
                </button>
              )}
              {!service && t.model !== 'default' && (
                <button onClick={() => toggle('model')}>
                  模型已停用或移除，请重新选择 <ArrowRight />
                </button>
              )}
              {contextHint && !busy && (
                <span
                  className="context-warning"
                  title="切换项目、模式、角色、模型或超出预算时会缩短历史"
                >
                  {contextHint}
                </span>
              )}
              {t.draft.length > draftLimit * 0.9 && (
                <span>
                  {t.draft.length} / {draftLimit}
                </span>
              )}
            </div>
          </>
        )}
        {!started && project && t.mode === 'code' && !t.agent && !t.draft && (
          <div className="suggestions">
            <button onClick={() => beginMode('plan', '梳理项目架构，说明入口、依赖关系与核心调用链。')}>
              <Map />
              梳理架构
            </button>
            <button
              onClick={() => beginMode('review', '审查项目代码，按影响列出问题、依据与回归用例。')}
            >
              <ScanSearch />
              审查代码
            </button>
            {c.available ? (
              <button onClick={c.chooseSkill}>
                <ScanSearch />
                {product.conversation?.label}
              </button>
            ) : (
              <button
                onClick={() => beginMode('code', '查看最近的提交和发布记录，总结变更与待核实项。')}
              >
                <Code2 />
                核对发布
              </button>
            )}
          </div>
        )}
        {!started && !project && !t.temporary && !t.draft && t.mode === 'chat' && !agent && (
          <div className="starters">
            {!service || needsKey ? (
              <button onClick={() => toggle('model')}>
                <Cable />
                <span>
                  选择模型
                  <em>{book.items.length ? '管理连接和可用模型' : '连接服务，启用模型'}</em>
                </span>
              </button>
            ) : (
              <button onClick={() => c.create(null, true)}>
                <MessageCircleDashed />
                <span>
                  临时聊天<em>仅当前窗口保留</em>
                </span>
              </button>
            )}
            <button aria-label="选择目录并创建项目" onClick={() => moveProject()}>
              <FolderPlus />
              <span>
                打开项目<em>规划、审查和编码</em>
              </span>
            </button>
            <button aria-label="浏览智能体" onClick={catalog}>
              <Sparkles />
              <span>
                探索智能体<em>写作、办公与开发</em>
              </span>
            </button>
          </div>
        )}
      </div>
    </section>
  )
}
function Exchange({ turn: r, c }: { turn: Turn; c: Controller }) {
  const [copied, set] = useState(false)
  const [details, expand] = useState(false)
  const merging = !!c.thread.draft && c.thread.draft !== r.prompt
  const included = merging && startsWithQuestion(c.thread.draft, r.prompt)
  const outcome = turnOutcome(r)
  const info =
    r.usage?.length ||
    r.sources?.length ||
    r.actions?.length ||
    r.context ||
    r.notice ||
    r.steps?.length ||
    r.summary
  const continuation = r.localReviewParent && c.thread.turns.some((p) =>
    p.id === r.localReviewParent && p.localMediaReview && p.prompt === r.prompt,
  )
  const copyText = r.localMediaReview ? outcome.summary : r.reply
  async function copy() {
    if (!copyText) return
    try {
      await navigator.clipboard.writeText(copyText)
      set(true)
      setTimeout(() => set(false), 1600)
    } catch {
      c.show('复制失败，请手动选择文本复制。')
    }
  }
  return (
    <article className="exchange" data-turn={r.id}>
      {!continuation && <div className="question">
        {r.filenames?.length ? <small className="sent-files">{r.filenames.join(' · ')}</small> : null}
        {r.prompt}
      </div>}
      {!continuation && <div className="byline">
        <img src={product.mark} alt="" />
        <b
          title={[
            r.localMediaReview || r.localEffect || r.localVisual ? '不调用模型' : r.service,
            !r.localMediaReview && !r.localEffect && !r.localVisual && r.engine && engines[r.engine],
            r.profile && profileTitles[r.profile],
            r.effort && efforts[r.effort],
          ]
            .filter(Boolean)
            .join(' · ')}
        >
          {r.localMediaReview ? '本机复核' : r.localEffect || r.localVisual ? '本机制作' : r.agent || engines[r.engine]}
        </b>
        {r.model && r.model + ' · '}{new Date(r.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
      </div>}
      {r.state !== 'done' && (
        <Live feed={c.streams.get(r.id)} step={r.step} partial={r.state !== 'running'} />
      )}
      {r.state !== 'running' && (
        <>
          {r.state === 'done' ? (
            r.privateTask ? (
              (c.transient.get(r.id) ?? <p>{r.reply}</p>)
            ) : r.localEffect && r.mediaId && r.mediaDigest ? (
              <LocalEffectOutput id={r.mediaId} digest={r.mediaDigest} temporary={r.transientMedia} action={r.localAudio} />
            ) : r.mediaPlan && (r.localMediaReview || !c.thread.temporary) ? (
              <MediaProposal value={r.mediaPlan} receipt={r.localMediaReview ? outcome.summary : r.mediaReview} id={r.mediaId} localOnly={r.localVisual}
                local={r.localMediaReview ? { request: r.id, temporary: !!c.thread.temporary, digest: r.mediaDigest, status: localReviewOutcome(r).label } : undefined}
                report={(id,text,digest)=>c.reportMedia(r,id,text,digest)}/>
            ) : r.inspectedSource ? (
              <InspectionMemory kind={r.inspectedSource.kind} related={c.thread.turns.filter((item)=>item.scope===r.scope && item.at<=r.at)}
                origin={c.thread.turns.find((item) =>
                item.id === r.inspectedSource?.turnId && item.scope === r.scope && item.at <= r.at)} />
            ) : r.file ? (
              <>
                {r.fileRevision && <p className="muted">工作簿修订版 · 已核对原件并保留上一版</p>}
                <Attachment body={r.reply} kind={r.file} template={r.template}
                  productId={product.identifier} turnId={r.id} digest={r.fileDigest} transient={r.transientFile}
                  savedAs={r.fileSavedAs} onSaved={(name) => c.reportOfficeSaved(r, name)} />
              </>
            ) : r.mediaSubmissions?.length ? null : (
              <>
                {r.fileError && (
                  <p role="alert" className="error">
                    {r.fileError}
                  </p>
                )}
                {r.fileError
                  ? <details><summary>查看未验证的原始回复</summary><Formatted text={r.reply} /></details>
                  : <Formatted text={r.reply} />}
              </>
            )
          ) : (
            <>
              <p role="alert" className={r.state === 'failed' ? 'error' : ''}>{r.error}</p>
              {r.state === 'stopped' && r.localEffect && r.mediaId && r.mediaDigest && (
                <>
                  <p>已停止继续工作；本机已生成的文件仍可打开，没有重新制作。</p>
                  <LocalEffectOutput id={r.mediaId} digest={r.mediaDigest} action={r.localAudio} />
                </>
              )}
            </>
          )}
          {r.mediaSubmissions?.length ? <BaseTurnMedia turn={r} /> : null}
          {r.privateTask && r.followDraft && !c.canReuse(r) && (
            <p className="receipt">未发送的追问 · {r.followDraft}</p>
          )}
          {!r.localMediaReview && outcome.summary && (
            <p className={'receipt outcome' + (outcome.attention ? ' attention' : '')}>
              {outcome.summary}
            </p>
          )}
          {!!info && (
            <div className="turn-details" hidden={!details}>
              {r.state === 'done' && <Reasoning trace={r} />}
              <TurnUsage turn={r} />
              {!!r.sources?.length && (
                <details className="sources">
                  <summary>本轮依据 · {r.sources.length} 份选段</summary>
                  {c.evidence[r.id]?.map((s, i) => (
                    <details key={i}>
                      <summary>
                        {s.path} · L{s.start}–{s.end}
                      </summary>
                      <pre>
                        {s.text
                          .split('\n')
                          .map((line, i) => s.start + i + '  ' + line)
                          .join('\n')}
                      </pre>
                    </details>
                  )) ?? r.sources.map((x) => <code key={x}>{x}</code>)}
                </details>
              )}
              {!!r.actions?.length && (
                <details className="sources">
                  <summary>
                    执行记录 · {r.actions.length} 项{outcome.commandIssue ? ' · 有未完成项' : ''}
                  </summary>
                  {r.actions.map((a, i) => (
                    <p className="receipt" key={i}>
                      {a}
                    </p>
                  ))}
                </details>
              )}
              {r.notice && <p className="receipt">{r.notice}</p>}
              {r.context > 0 && <small>已带入 {r.context} 轮</small>}
            </div>
          )}
          {c.operations[r.id] &&
          c.operations[r.id].root === c.project?.path &&
          c.thread.mode === 'code' &&
          c.access.policy !== 'read' ? (
            <Changes
              value={c.operations[r.id]}
              canTest={
                !customPolicy(c.access.policy) &&
                (c.operations[r.id].profile !== 'full' || c.access.policy === 'full')
              }
              disabled={c.approval || c.busy}
              recover={c.recover}
              update={(v, s) => c.updateOps(r.id, v, s)}
            />
          ) : c.canResume(r) ? (
            <button
              className="sub"
              disabled={c.approval || c.busy || c.access.waiting}
              onClick={() => void c.resumeVerification(r)}
              title="核对原文件和命令，重新申请测试，不会重放修改"
            >
              <RotateCcw /> {c.resuming === r.id ? '正在核对文件…' : '从已写入处继续验证'}
            </button>
          ) : (
            r.mode === 'code' &&
            r.state === 'done' &&
            !!r.receipt &&
            r.receipt.edit !== 'none' &&
            r.profile !== 'suggest' &&
            r.profile !== 'full' &&
            !r.notice?.includes('只读 ·') && (
              <p className="receipt">本轮修改授权已结束。重新发送以读取最新文件。</p>
            )
          )}
          <div className="response-buttons">
            {r.state === 'done' && !r.privateTask && copyText && (
              <button onClick={() => void copy()} aria-label="复制回复">
                {copied ? <Check /> : <Copy />}
                {copied ? '已复制' : ''}
              </button>
            )}
            {r.state === 'done' &&
              !c.thread.temporary &&
              c.thread.turns.at(-1)?.id === r.id &&
              c.canReuse(r) && (
                <button onClick={() => c.reuse(r)}>
                  <Bot />
                  保存为智能体
                </button>
              )}
            {c.canBranch(r) && (
              <button
                onClick={() => c.branch(r)}
                disabled={c.busy}
                title="以这一已确认轮次建立新会话；下一条提问使用新任务和独立原生线程"
              >
                <GitFork />
                从此处分叉
              </button>
            )}
            {r.privateTask ? (
              !c.transient.has(r.id) &&
              c.available &&
              c.thread.turns.at(-1) === r && (
                <button disabled={c.busy} onClick={() => void c.reopen(r)}>
                  <RotateCcw />
                  恢复排查范围（仅读取）
                </button>
              )
            ) : !continuation && (
              <button
                onClick={() => c.recover(r)}
                disabled={included || c.steeringPending}
                title={
                  included
                    ? undefined
                    : merging
                      ? '将原问题放在草稿前，不会发送'
                      : '放回输入框，编辑后再发送'
                }
              >
                {included ? <Check /> : <RotateCcw />}
                {included
                  ? '已在草稿中'
                  : merging
                    ? '合并到草稿'
                    : r.state === 'done'
                      ? '编辑重发'
                      : '恢复输入'}
              </button>
            )}
            {!!info && (
              <button aria-expanded={details} aria-label="回复详情" onClick={() => expand(!details)}>
                {details ? '收起详情' : '详情'}
                <ChevronRight />
              </button>
            )}
          </div>
        </>
      )}
    </article>
  )
}

function BaseTurnMedia({ turn }: { turn: Turn }) {
  const bridge = useContext(BaseMediaContext)
  if (!bridge || !turn.mediaSubmissions?.length) return null
  return (
    <div className="base-turn-media" data-media-turn={turn.id}>
      <MediaSubmissionList items={turn.mediaSubmissions.map(submission => ({ submission, artifactCount: deliveredMediaArtifactCount(turn.mediaArtifacts, submission.kind) }))}
        onAction={(sub, action) => bridge.runner.requestAction(turn, sub, action)} />
      <div className="turn-creation-actions mc-surface creation-turn-actions">
        <button type="button" className="mc-btn mc-btn-primary" onClick={() => bridge.openPanel(turn.mediaCreation?.kind || 'image', turn)}>在创作面板打开</button>
      </div>
    </div>
  )
}
