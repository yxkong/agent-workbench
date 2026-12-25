import { useEffect, useRef, useState, type ReactNode } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { listMediaAdapters, type MediaAdapterManifest } from '../models/mediaAdapterApi.ts'
import type { Service } from '../models/services.ts'
import type { MediaCreationSnapshot, Thread, Turn } from '../chat/state.ts'
import { submissionCopyText, primaryAction, type MediaAction, type MediaSubmission } from './mediaFlow.ts'
import {
  makeMediaSubmission, runAdapterCancel, runAdapterRefresh, runAdapterSubmit,
  type AdapterDraftInput, type AdapterExecutor, type AdapterReference,
} from './adapterCreation.ts'
import { Dialog } from '../Dialog.tsx'
import './creationWorkspace.css'

type ConfirmState = { title: string; description: string; confirmLabel: string; run: () => Promise<void> } | null

export function useAdapterMediaRunner({
  thread,
  onPatchTurns,
  execute,
  initialManifests,
  onRefillToPanel,
}: {
  thread: Thread
  onPatchTurns: (turns: Turn[]) => void
  execute?: AdapterExecutor
  initialManifests?: MediaAdapterManifest[]
  onRefillToPanel?: (turn: Turn) => void
}) {
  const [manifests, setManifests] = useState<MediaAdapterManifest[]>(initialManifests || [])
  const [previews, setPreviews] = useState<Record<string, string>>({})
  const [busyIds, setBusyIds] = useState<Record<string, true>>({})
  const [confirm, setConfirm] = useState<ConfirmState>(null)
  const latest = useRef(thread)
  latest.current = thread
  const serviceKeys = useRef(new Map<string, string>())
  const refsCache = useRef(new Map<string, AdapterReference[]>())
  const inflight = useRef(new Set<string>())

  useEffect(() => {
    if (initialManifests || !isTauri()) return
    let alive = true
    listMediaAdapters().then(book => {
      if (alive) setManifests([...book.builtin, ...book.custom.filter(record => record.enabled)].map(record => record.manifest))
    }).catch(() => {})
    return () => { alive = false }
  }, [Boolean(initialManifests)])

  function commitTurns(nextTurns: Turn[]) {
    latest.current = { ...latest.current, turns: nextTurns }
    onPatchTurns(nextTurns)
  }

  function updateSubmission(turnId: string, callId: string, nextSub: MediaSubmission, summary: string, artifact?: import('../chat/state.ts').MediaTurnArtifact) {
    const turns = latest.current.turns.map(turn => turn.id !== turnId ? turn : {
      ...turn,
      reply: summary,
      mediaSubmissions: (turn.mediaSubmissions || []).map(item => item.callId === callId ? nextSub : item),
      mediaArtifacts: artifact ? [...(turn.mediaArtifacts || []), artifact] : turn.mediaArtifacts,
    })
    commitTurns(turns)
  }

  // For vault-backed calls, pass the vault reference of the original connection service.
  function vaultFor(turn: Turn, services: Service[] = [], apiKeyOverride?: string): unknown {
    const key = apiKeyOverride || (turn.mediaCreation ? serviceKeys.current.get(turn.mediaCreation.serviceId) : undefined)
    if (key || !turn.mediaCreation) return undefined
    const svc = services.find(s => s.id === turn.mediaCreation?.serviceId)
    if (!svc?.credentialId) return undefined
    return { id: svc.credentialId, connection: svc.id, auth: svc.protocol }
  }

  async function startNew(draft: AdapterDraftInput, service: Service, refs: AdapterReference[], apiKey?: string) {
    const snapshot: MediaCreationSnapshot = {
      kind: draft.kind, adapterId: draft.adapterId, serviceId: service.id, model: draft.model,
      baseUrl: draft.baseUrl, operation: draft.operation, prompt: draft.prompt, parameters: { ...draft.parameters },
    }
    const sub = makeMediaSubmission(draft.kind)
    if (apiKey) serviceKeys.current.set(service.id, apiKey)
    refsCache.current.set(sub.callId, refs)
    const turnId = crypto.randomUUID()
    const newTurn: Turn = {
      id: turnId, prompt: draft.prompt.trim() || `生成${draft.kind === 'video' ? '视频' : '图片'}`, reply: '', error: '',
      state: 'done', target: draft.model, model: draft.model, service: service.id, engine: latest.current.engine,
      at: Date.now(), agent: '', context: 0,
      mediaSubmissions: [sub], mediaCreation: snapshot,
    }
    commitTurns([...latest.current.turns, newTurn])
    setBusyIds(prev => ({ ...prev, [sub.callId]: true }))
    try {
      const result = await runAdapterSubmit(sub, draft, refs, manifests.find(m => m.id === draft.adapterId), {
        execute,
        apiKey: apiKey || serviceKeys.current.get(service.id),
        vault: apiKey || serviceKeys.current.get(service.id) ? undefined : (service.credentialId ? { id: service.credentialId, connection: service.id, auth: service.protocol } : undefined),
        onPreview: (id, url) => setPreviews(prev => ({ ...prev, [id]: url })),
      })
      updateSubmission(turnId, sub.callId, result.submission, result.summary)
      return result.submission
    } finally {
      setBusyIds(prev => { const next = { ...prev }; delete next[sub.callId]; return next })
    }
  }

  type LiveRetryDraft = Partial<Pick<AdapterDraftInput, 'adapterId' | 'operation' | 'prompt' | 'parameters' | 'model' | 'baseUrl'>> & { serviceId?: string }
  async function executeAction(turn: Turn, submission: MediaSubmission, action: MediaAction, opts: { refs?: AdapterReference[]; apiKey?: string; services?: Service[]; draft?: LiveRetryDraft } = {}) {
    const snap = turn.mediaCreation
    if (!snap) return
    // Blocked submissions never reached the provider, so a panel retry uses the user's edited form values.
    const live = action === 'retry' ? opts.draft : undefined
    const draft: AdapterDraftInput = {
      kind: snap.kind, adapterId: live?.adapterId ?? snap.adapterId, model: live?.model ?? snap.model, baseUrl: live?.baseUrl ?? snap.baseUrl,
      operation: live?.operation ?? snap.operation, prompt: live?.prompt ?? snap.prompt,
      parameters: live?.parameters ? { ...live.parameters } : snap.parameters,
    }
    const serviceId = live?.serviceId ?? snap.serviceId
    const manifest = manifests.find(m => m.id === draft.adapterId)
    const service = opts.services?.find(s => s.id === serviceId)
    const apiKey = opts.apiKey || serviceKeys.current.get(serviceId)
    const vault = apiKey ? undefined : (service?.credentialId
      ? { id: service.credentialId, connection: service.id, auth: service.protocol }
      : (!live || serviceId === snap.serviceId ? vaultFor(turn, opts.services || []) : undefined))
    const deps = {
      execute,
      apiKey,
      vault,
      onPreview: (id: string, url: string) => setPreviews(prev => ({ ...prev, [id]: url })),
    }
    setBusyIds(prev => ({ ...prev, [submission.callId]: true }))
    try {
      if (action === 'refresh') {
        const result = await runAdapterRefresh(submission, draft, deps)
        updateSubmission(turn.id, submission.callId, result.submission, result.summary, result.artifact)
      } else if (action === 'cancel') {
        const result = await runAdapterCancel(submission, draft, deps)
        updateSubmission(turn.id, submission.callId, result.submission, result.summary)
      } else if (['retry', 'resubmit', 'regenerate'].includes(action)) {
        const refs = opts.refs || refsCache.current.get(submission.callId) || []
        if (refs.length) refsCache.current.set(submission.callId, refs)
        const result = await runAdapterSubmit({ ...submission, callId: submission.callId, state: 'sent', submittedAt: Date.now() }, draft, refs, manifest, deps)
        updateSubmission(turn.id, submission.callId, result.submission, result.summary)
      }
    } finally {
      setBusyIds(prev => { const next = { ...prev }; delete next[submission.callId]; return next })
    }
  }

  function requestAction(turn: Turn, submission: MediaSubmission, action: MediaAction, opts: { refs?: AdapterReference[]; apiKey?: string; services?: Service[]; draft?: LiveRetryDraft } = {}) {
    if (action === 'copy') {
      const text = submissionCopyText(submission)
      if (typeof navigator !== 'undefined' && navigator.clipboard) void navigator.clipboard.writeText(text)
      return
    }
    if (action === 'modify') {
      onRefillToPanel?.(turn)
      return
    }
    const primary = primaryAction(submission)
    const needsConfirm = (action === 'resubmit' || action === 'regenerate' || action === 'cancel') ||
      (action === 'retry' && !!primary?.confirm)
    if (!needsConfirm) {
      if (!inflight.current.has(submission.callId)) {
        inflight.current.add(submission.callId)
        void executeAction(turn, submission, action, opts).finally(() => inflight.current.delete(submission.callId))
      }
      return
    }
    const copy = action === 'cancel'
      ? { title: '取消这个任务？', description: '已提交的任务取消后可能仍会计费。', confirmLabel: '取消任务' }
      : submission.state === 'unknown'
        ? { title: '上次提交结果未知', description: '上次提交没有返回任务号，可能已经计费。重新提交会创建新任务。', confirmLabel: '重新提交' }
        : { title: '重新生成？', description: '会创建新的付费任务，已使用的参考图和提示词不变。', confirmLabel: '重新生成' }
    setConfirm({
      ...copy,
      run: async () => {
        setConfirm(null)
        if (!inflight.current.has(submission.callId)) {
          inflight.current.add(submission.callId)
          await executeAction(turn, submission, action, opts).finally(() => inflight.current.delete(submission.callId))
        }
      },
    })
  }

  function toggleFavorite(turnId: string, artifactId: string) {
    commitTurns(latest.current.turns.map(turn => turn.id !== turnId ? turn : {
      ...turn,
      mediaArtifacts: (turn.mediaArtifacts || []).map(item => item.id === artifactId ? { ...item, favorite: !item.favorite } : item),
    }))
  }

  // Background status polling: free queries never prompt and never duplicate in flight.
  const serviceVaults = useRef<Service[]>([])
  useEffect(() => {
    if (isTauri() === false && !execute) return
    const timer = window.setInterval(() => {
      for (const turn of latest.current.turns) {
        for (const sub of turn.mediaSubmissions || []) {
          if (sub.state !== 'accepted' || !sub.taskId || sub.providerStatus === 'downloading' || inflight.current.has(sub.callId) || busyIds[sub.callId]) continue
          inflight.current.add(sub.callId)
          void executeAction(turn, sub, 'refresh', { services: serviceVaults.current }).finally(() => inflight.current.delete(sub.callId))
        }
      }
    }, 4000)
    return () => window.clearInterval(timer)
  }, [manifests, busyIds, execute])

  const confirmElement: ReactNode = confirm ? (
    <Dialog title={confirm.title} close={() => setConfirm(null)}>
      <p className="creation-status">{confirm.description}</p>
      <footer className="modal-foot">
        <button type="button" className="sub" onClick={() => setConfirm(null)}>返回</button>
        <button type="button" className="primary" onClick={() => void confirm.run()}>{confirm.confirmLabel}</button>
      </footer>
    </Dialog>
  ) : null

  return {
    manifests, previews, busyIds, confirmElement,
    startNew, requestAction, toggleFavorite, refsCache,
    setVaultServices: (services: Service[]) => { serviceVaults.current = services },
  }
}
export type AdapterMediaRunner = ReturnType<typeof useAdapterMediaRunner>
