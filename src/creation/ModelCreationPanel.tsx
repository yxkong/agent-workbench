import { Image as ImageIcon, Film, Star, X, Columns2, RotateCcw, Plus, Download } from 'lucide-react'
import { createContext, useEffect, useMemo, useRef, useState } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import type { MediaAdapterCapability } from '../models/mediaAdapterApi.ts'
import { readMediaOutput } from '../models/mediaAdapterApi.ts'
import type { Service } from '../models/services.ts'
import type { MediaTurnArtifact, Thread, Turn } from '../chat/state.ts'
import { assignReferenceRole, coerceParameterValue, type CreationParameterSpec, type MediaKind, type MediaSubmission } from './mediaFlow.ts'
import { adapterOperations, deliveredMediaArtifactCount } from './mediaFlow.ts'
import {
  adapterParameterSpecs, materializeAdapterDefaults, type AdapterDraftInput, type AdapterReference,
} from './adapterCreation.ts'
import { MediaSubmissionList } from './MediaSubmissionList.tsx'
import type { AdapterMediaRunner } from './useAdapterMediaRunner.tsx'
import './creationWorkspace.css'

export const BaseMediaContext = createContext<{
  runner: AdapterMediaRunner
  openPanel: (kind: MediaKind, prefillTurn?: Turn) => void
} | null>(null)

export type ModelCreationPanelProps = {
  prefillNonce?: number
  runner: AdapterMediaRunner
  thread: Thread
  services: Service[]
  initialKind?: MediaKind
  kindNonce?: number
  initialPrompt?: string
  prefillTurn?: Turn | null
  onClose: () => void
  onOpenSettings?: () => void
}

export function ModelCreationPanel({ runner, thread, services, initialKind = 'image', kindNonce = 0, initialPrompt, prefillTurn, prefillNonce = 0, onClose, onOpenSettings }: ModelCreationPanelProps) {
  const adapterServices = useMemo(() => services.filter(s => s.adapterId && s.enabled !== false), [services])
  const [serviceId, setServiceId] = useState('')
  const service = adapterServices.find(s => s.id === serviceId) || adapterServices[0]
  const manifest = service ? runner.manifests.find(m => m.id === service.adapterId) : undefined
  const allowedKinds = (['image', 'video'] as const).filter(kind => Boolean(manifest?.capabilities[kind]))
  const [kind, setKind] = useState<MediaKind>(initialKind)
  const effectiveKind: MediaKind = manifest && !manifest.capabilities[kind] && allowedKinds.length ? allowedKinds[0] : kind
  const capability: MediaAdapterCapability | undefined = manifest?.capabilities[effectiveKind]
  const operations = useMemo(() => adapterOperations(capability, effectiveKind), [capability, effectiveKind])
  const specs = useMemo(() => adapterParameterSpecs(capability), [capability])

  const [operation, setOperation] = useState('generate')
  const [prompt, setPrompt] = useState(initialPrompt || '')
  const [parameters, setParameters] = useState<Record<string, unknown>>({})
  const [refs, setRefs] = useState<AdapterReference[]>([])
  const [sessionKey, setSessionKey] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [notice, setNotice] = useState('')
  const [favoritesOnly, setFavoritesOnly] = useState(false)
  const [compareIds, setCompareIds] = useState<string[]>([])
  const [lightboxId, setLightboxId] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const seenInitialPrompt = useRef(initialPrompt)
  const seenKind = useRef({ value: initialKind, nonce: kindNonce })
  const seenPrefill = useRef<string | undefined>(undefined)

  useEffect(() => { runner.setVaultServices(services) }, [services, runner])

  useEffect(() => {
    if (initialPrompt !== undefined && initialPrompt !== seenInitialPrompt.current) {
      seenInitialPrompt.current = initialPrompt
      if (initialPrompt.trim()) setPrompt(initialPrompt)
    }
  }, [initialPrompt])

  useEffect(() => {
    if (manifest && !manifest.capabilities[kind] && allowedKinds.length) setKind(allowedKinds[0])
  }, [manifest?.id, kind, allowedKinds.join(',')])

  const capabilityKey = `${manifest?.id || ''}:${effectiveKind}`
  useEffect(() => {
    setParameters(prev => materializeAdapterDefaults(capability, prev))
    setOperation(prev => {
      const declared = operations.find(o => o.id === prev)
      if (declared?.available) return prev
      return operations.find(o => o.available)?.id || prev
    })
  }, [capabilityKey, manifest])

  function applyDraftFromTurn(turn: Turn) {
    const snap = turn.mediaCreation
    if (!snap) return
    if (adapterServices.some(s => s.id === snap.serviceId)) setServiceId(snap.serviceId)
    if (snap.kind) setKind(snap.kind)
    setOperation(snap.operation)
    setPrompt(snap.prompt)
    setParameters(prev => ({ ...prev, ...snap.parameters }))
    setNotice('已回填到创作面板')
  }

  useEffect(() => {
    const key = prefillTurn ? `${prefillTurn.id}:${prefillNonce}` : undefined
    if (prefillTurn && key !== seenPrefill.current) {
      seenPrefill.current = key
      applyDraftFromTurn(prefillTurn)
    }
  }, [prefillTurn, prefillNonce])

  useEffect(() => {
    if (initialKind !== seenKind.current.value || kindNonce !== seenKind.current.nonce) {
      seenKind.current = { value: initialKind, nonce: kindNonce }
      switchKind(initialKind)
    }
  }, [initialKind, kindNonce])

  function switchKind(next: MediaKind) {
    setKind(next)
    const nextOps = adapterOperations(manifest?.capabilities[next], next)
    setOperation(nextOps.find(o => o.available)?.id || 'generate')
  }

  function updateParameter(spec: CreationParameterSpec, raw: unknown) {
    setParameters(prev => ({ ...prev, [spec.name]: coerceParameterValue(spec, raw) }))
  }

  async function readFiles(files: FileList | File[] | undefined) {
    if (!files?.length) return
    const list = Array.from(files).filter(f => f.type.startsWith('image/')).slice(0, Math.max(0, 4 - refs.length))
    for (const file of list) {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error('读取图片失败'))
        reader.readAsDataURL(file)
      })
      setRefs(prev => prev.length < 4 ? [...prev, { id: crypto.randomUUID(), name: file.name, dataUrl, role: 'reference' }] : prev)
    }
  }

  const specNames = new Set(specs.map(s => s.name))
  const draftInput: AdapterDraftInput = {
    kind: effectiveKind,
    adapterId: manifest?.id || service?.adapterId || '',
    model: service?.model || '',
    baseUrl: service?.baseUrl || '',
    operation,
    prompt,
    parameters: Object.fromEntries(Object.entries(parameters).filter(([key]) => specNames.has(key))),
  }
  const canSubmit = Boolean(service && manifest) && !submitting

  async function submit() {
    if (!service || !manifest || submitting) return
    setSubmitting(true)
    setNotice('')
    try {
      await runner.startNew(draftInput, service, refs, sessionKey.trim() || undefined)
    } finally {
      setSubmitting(false)
    }
  }

  const submissionItems: { submission: MediaSubmission; artifactCount: number }[] = thread.turns
    .flatMap(turn => (turn.mediaSubmissions || [])
      .filter(submission => submission.kind === effectiveKind)
      .map(submission => ({ submission, artifactCount: deliveredMediaArtifactCount(turn.mediaArtifacts, submission.kind) })))
    .reverse()
  const ownersByCall = new Map<string, Turn>()
  for (const turn of thread.turns) for (const sub of turn.mediaSubmissions || []) ownersByCall.set(sub.callId, turn)

  const allArtifacts: { artifact: MediaTurnArtifact; turnId: string }[] = thread.turns
    .flatMap(turn => (turn.mediaArtifacts || []).filter(artifact => artifact.kind === effectiveKind).map(artifact => ({ artifact, turnId: turn.id })))
    .reverse()
  const visibleArtifacts = favoritesOnly ? allArtifacts.filter(a => a.artifact.favorite) : allArtifacts
  const compared = compareIds.map(id => allArtifacts.find(a => a.artifact.id === id)).filter(Boolean) as { artifact: MediaTurnArtifact; turnId: string }[]
  const lightbox = lightboxId ? allArtifacts.find(a => a.artifact.id === lightboxId) : undefined

  useEffect(() => {
    if (!lightboxId) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setLightboxId(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightboxId])

  const basicParams = specs.filter(s => !s.advanced)
  const advancedParams = specs.filter(s => s.advanced)
  const showFirstFrameRole = effectiveKind === 'video' && (capability?.reference_roles || []).includes('first_frame')

  function renderParameter(spec: CreationParameterSpec) {
    const value = parameters[spec.name] ?? spec.defaultValue ?? (spec.control === 'switch' ? false : '')
    if (spec.control === 'switch') {
      return (
        <div className="mc-field creation-param creation-param-switch" key={spec.name}>
          <label><input type="checkbox" aria-label={spec.label} checked={Boolean(value)} onChange={e => updateParameter(spec, e.target.checked)} /><span>{spec.label}</span></label>
        </div>
      )
    }
    return (
      <div className="mc-field" key={spec.name}>
        <label className="mc-field-label" htmlFor={`mc-param-${spec.name}`}>{spec.label}</label>
        {spec.control === 'select' && spec.choices?.length ? (
          <select id={`mc-param-${spec.name}`} className="mc-select" value={String(value)} onChange={e => updateParameter(spec, e.target.value)}>
            {spec.choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        ) : (
          <div className="creation-number-input">
            <input id={`mc-param-${spec.name}`} aria-label={spec.label} className="mc-input" type={spec.control === 'number' ? 'number' : 'text'}
              min={spec.min} max={spec.max} step={spec.step} value={String(value)}
              placeholder={spec.name === 'aspect_ratio' || spec.name === 'ratio' ? '16:9' : spec.name === 'size' ? '如 1024x1024' : spec.name === 'quality' || spec.name === 'resolution' ? '如 480p 或 720p' : undefined}
              onChange={e => updateParameter(spec, e.target.value)} />
            {spec.unit ? <span className="creation-unit">{spec.unit}</span> : null}
          </div>
        )}
      </div>
    )
  }

  return (
    <section className="model-creation-panel mc-surface" aria-label="创作面板" data-kind={effectiveKind}>
      <div className="model-creation-head">
        <div className="model-creation-title">
          <span>创作</span>
          <em className="creation-inline-badge">当前会话</em>
        </div>
        <div className="model-creation-head-actions">
          <div className="creation-kind-switch" role="group" aria-label="生成类型">
            <button type="button" aria-pressed={effectiveKind === 'image'} onClick={() => switchKind('image')}><ImageIcon size={14} />图片</button>
            <button type="button" aria-pressed={effectiveKind === 'video'} onClick={() => switchKind('video')}><Film size={14} />视频</button>
          </div>
          <button type="button" className="mc-btn mc-btn-icon" title="收起创作面板" aria-label="收起创作面板" onClick={onClose}><X size={14} /></button>
        </div>
      </div>

      {!adapterServices.length ? (
        <div className="model-creation-status">
          <p>还没有可用的媒体模型服务连接。</p>
          {onOpenSettings ? <button type="button" className="mc-btn mc-btn-primary" onClick={onOpenSettings}>去配置模型服务</button> : null}
        </div>
      ) : (
        <div className="model-creation-body">
          <div className="model-creation-controls">
            <div className="mc-field">
              <label className="mc-field-label" htmlFor="mc-service-select">生成模型</label>
              <select id="mc-service-select" aria-label="生成模型" className="mc-select" value={service?.id || ''} onChange={e => setServiceId(e.target.value)}>
                {adapterServices.map(s => <option key={s.id} value={s.id}>{s.model} · {s.name || s.id}</option>)}
              </select>
            </div>

            <div className="mc-field">
              <span className="mc-field-label">操作</span>
              <div className="creation-operations" role="group" aria-label="操作">
                {operations.map(item => (
                  <button type="button" key={item.id} aria-pressed={operation === item.id} disabled={!item.available}
                    aria-label={item.reason ? `${item.label} · ${item.reason}` : undefined} title={item.reason || item.label}
                    onClick={() => setOperation(item.id)}><span>{item.label}</span></button>
                ))}
              </div>
            </div>

            <div className="mc-field">
              <div className="mc-field-head">
                <span className="mc-field-label">参考图 <span className="mc-hint">{refs.length}/4</span></span>
                <button type="button" className="mc-btn" onClick={() => fileInput.current?.click()}><Plus size={12} />添加</button>
              </div>
              <input ref={fileInput} type="file" accept="image/*" multiple hidden onChange={e => { if (e.target.files) void readFiles(e.target.files); e.target.value = '' }} />
              {refs.length ? (
                <div className="model-creation-refs">
                  {refs.map(ref => (
                    <div key={ref.id} className="model-creation-ref" title={ref.name}>
                      <img src={ref.dataUrl} alt={ref.name} />
                      <button type="button" aria-label={`移除 ${ref.name}`} onClick={() => setRefs(prev => prev.filter(r => r.id !== ref.id))}>×</button>
                      {showFirstFrameRole ? (
                        <select aria-label={`参考图角色 ${ref.name}`} value={ref.role} onChange={e => {
                          const role = e.target.value as 'reference' | 'first_frame'
                          setRefs(prev => {
                            const roles = assignReferenceRole(Object.fromEntries(prev.map(r => [r.id, r.role])), ref.id, role)
                            return prev.map(r => ({ ...r, role: roles[r.id] || 'reference' }))
                          })
                        }} className="model-creation-ref-role">
                          <option value="reference">参考</option>
                          <option value="first_frame">首帧</option>
                        </select>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : <p className="model-creation-status">可添加或粘贴参考图，最多 4 张。</p>}
            </div>

            <div className="mc-field">
              <label className="mc-field-label" htmlFor="mc-panel-prompt">提示词</label>
              <textarea id="mc-panel-prompt" aria-label="生成提示词" className="mc-input mc-textarea" value={prompt}
                placeholder="描述画面、主体和用途，也可以直接粘贴图片"
                onChange={e => setPrompt(e.target.value)}
                onPaste={e => {
                  const files = Array.from(e.clipboardData.files).filter(f => f.type.startsWith('image/'))
                  if (files.length) { e.preventDefault(); void readFiles(files) }
                }} />
            </div>

            {specs.length ? (
              <div className="mc-field">
                <span className="mc-field-label">参数</span>
                <div className="model-creation-params">{basicParams.map(renderParameter)}</div>
                {advancedParams.length ? (
                  <details className="creation-advanced">
                    <summary>高级参数 · {advancedParams.length}</summary>
                    <div className="model-creation-params model-creation-advanced-body">{advancedParams.map(renderParameter)}</div>
                  </details>
                ) : null}
              </div>
            ) : null}

            {manifest?.auth !== 'none' ? (
              <div className="mc-field">
                <label className="mc-field-label" htmlFor="mc-session-key">本次会话密钥 <span className="mc-hint">{service?.credentialId ? '已配置连接凭据，可留空' : '可选，不保存到磁盘'}</span></label>
                <input id="mc-session-key" className="mc-input" type="password" autoComplete="off" value={sessionKey} placeholder={service?.credentialId ? '使用连接已保存凭据' : '粘贴密钥（仅本次面板使用）'} onChange={e => setSessionKey(e.target.value)} />
              </div>
            ) : null}

            <div className="model-creation-submit-row">
              <button type="button" className="mc-btn" onClick={() => { setPrompt(''); setRefs([]); setParameters(materializeAdapterDefaults(capability, {})) }}>清空输入</button>
              <button type="button" className="mc-btn mc-btn-primary" disabled={!canSubmit} onClick={() => void submit()}>{submitting ? '提交中…' : `生成${effectiveKind === 'image' ? '图片' : '视频'}`}</button>
            </div>
            {notice ? <p className="model-creation-status model-creation-inline-status" role="status">{notice}</p> : null}
          </div>

          <div className="model-creation-results">
            <div className="creation-results-column">
              <div className="model-creation-results-head">
                <strong className="model-creation-results-title">结果 · {allArtifacts.length}</strong>
                <div className="model-creation-result-actions">
                  <button type="button" className={`mc-btn${favoritesOnly ? ' mc-btn-primary' : ''}`} aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly(v => !v)}><Star size={12} />只看收藏</button>
                  <button type="button" className={`mc-btn${compareIds.length ? ' mc-btn-primary' : ''}`} disabled={compareIds.length < 2} onClick={() => setCompareIds([])}><Columns2 size={12} />{compareIds.length >= 2 ? '退出对比' : '选择 2 项对比'}</button>
                </div>
              </div>
              {visibleArtifacts.length ? (
                <div className="model-creation-result-grid">
                  {visibleArtifacts.map(({ artifact, turnId }) => (
                    <div key={artifact.id} className="model-creation-card">
                      <button type="button" className="model-creation-card-preview" onClick={() => setLightboxId(artifact.id)} aria-label={`预览 ${artifact.name}`}>
                        <ArtifactVisual artifact={artifact} preview={runner.previews[artifact.id]} />
                      </button>
                      <div className="model-creation-card-foot">
                        <button type="button" title={artifact.favorite ? '取消收藏' : '收藏'} aria-label={artifact.favorite ? `取消收藏 ${artifact.name}` : `收藏 ${artifact.name}`} className={`mc-btn mc-btn-quiet${artifact.favorite ? ' mc-btn-primary' : ''}`} onClick={() => runner.toggleFavorite(turnId, artifact.id)}><Star size={12} /></button>
                        <button type="button" aria-label={`对比 ${artifact.name}`} className={`mc-btn mc-btn-quiet${compareIds.includes(artifact.id) ? ' mc-btn-primary' : ''}`} onClick={() => setCompareIds(prev => prev.includes(artifact.id) ? prev.filter(id => id !== artifact.id) : [...prev.slice(-1), artifact.id])}>对比</button>
                        <button type="button" aria-label={`回填参数 ${artifact.name}`} title="回填参数到面板" className="mc-btn mc-btn-quiet" onClick={() => { const t = thread.turns.find(t => t.id === turnId); if (t) applyDraftFromTurn(t) }}><RotateCcw size={12} /></button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : <p className="model-creation-status">还没有结果。提交成功后结果会出现在这里。</p>}

              {compared.length >= 2 ? (
                <div className="model-creation-compare" data-compare-view>
                  {compared.map(item => <div key={item!.artifact.id} className="model-creation-compare-item">
                    <ArtifactVisual artifact={item!.artifact} preview={runner.previews[item!.artifact.id]} />
                    <div className="model-creation-compare-name">{item!.artifact.name}</div>
                  </div>)}
                </div>
              ) : null}
            </div>

            <MediaSubmissionList items={submissionItems} label="提交记录" flat hideKind
              onCopy={text => { if (navigator.clipboard) void navigator.clipboard.writeText(text) }}
              onAction={(submission, action) => {
                const owner = ownersByCall.get(submission.callId)
                if (owner) runner.requestAction(owner, submission, action, {
                  refs, apiKey: sessionKey.trim() || undefined, services,
                  ...(action === 'retry' ? { draft: { serviceId: service?.id, adapterId: manifest?.id, model: draftInput.model, baseUrl: draftInput.baseUrl, operation, prompt, parameters: draftInput.parameters } } : {}),
                })
              }} />
            {manifest ? <p className="model-creation-status model-creation-inline-status">结果保存在本机媒体目录</p> : null}
          </div>
        </div>
      )}

      {lightbox ? (
        <div className="model-creation-lightbox" role="dialog" aria-modal="true" aria-label={`大图预览 ${lightbox.artifact.name}`} onClick={e => { if (e.target === e.currentTarget) setLightboxId(null) }}>
          <div>
            <div className="model-creation-lightbox-head">
              <strong className="model-creation-lightbox-title">{lightbox.artifact.name}</strong>
              <div className="model-creation-result-actions">
                {lightbox.artifact.path && isTauri() ? <button type="button" className="mc-btn" onClick={() => void revealPathHint(lightbox.artifact.path!, setNotice)}><Download size={12} />位置</button> : null}
                <button type="button" className="mc-btn" onClick={() => setLightboxId(null)}>关闭</button>
              </div>
            </div>
            <ArtifactVisual artifact={lightbox.artifact} preview={runner.previews[lightbox.artifact.id]} large />
          </div>
        </div>
      ) : null}
    </section>
  )
}

async function revealPathHint(path: string, setNotice: (text: string) => void) {
  setNotice(`文件已保存：${path}`)
}

function ArtifactVisual({ artifact, preview, large = false }: { artifact: MediaTurnArtifact; preview?: string; large?: boolean }) {
  const [loaded, setLoaded] = useState<string>()
  useEffect(() => {
    if (preview || loaded || !artifact.path || !isTauri()) return
    let alive = true
    readMediaOutput(artifact.path).then(url => { if (alive) setLoaded(url) }).catch(() => {})
    return () => { alive = false }
  }, [artifact.path, preview, loaded])
  const src = preview || loaded
  if (!src) return <div className={`model-creation-visual-empty${large ? ' model-creation-visual-empty-large' : ''}`}>{artifact.kind === 'video' ? '视频已保存到本机' : '图片已保存到本机'}</div>
  return artifact.kind === 'video'
    ? <video src={src} controls playsInline className={large ? 'model-creation-large-media' : undefined} />
    : <img src={src} alt={artifact.name} />
}
