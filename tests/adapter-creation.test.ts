import assert from 'node:assert/strict'
import test from 'node:test'
import {
  adapterParameterSpecs, buildAdapterSubmitRequest, materializeAdapterDefaults,
  runAdapterSubmit, runAdapterRefresh, runAdapterCancel, validateAdapterDraft,
  type AdapterDraftInput, type AdapterExecutor, type AdapterReference,
} from '../src/creation/adapterCreation.ts'
import type { MediaAdapterCapability, MediaAdapterExecution, MediaAdapterExecutionReply, MediaAdapterManifest } from '../src/models/mediaAdapterApi.ts'
import { primaryAction, secondaryAction, type MediaSubmission } from '../src/creation/mediaFlow.ts'
import { createThread, restoreChats, serialize, type Desk } from '../src/chat/state.ts'

const customManifest: MediaAdapterManifest = {
  schema_version: 'agent-workbench.media-adapter/v1',
  id: 'acme.media', name: 'Acme 协议', version: '1.0.0', protocol: 'acme-v2', auth: 'api_key', auth_header: 'x-acme-key',
  capabilities: {
    image: {
      modes: { generate: ['txt2img'], edit: ['img2img'] },
      parameter_targets: { quality: 'cfg.quality', ratio: 'cfg.aspect' },
      default_parameter_target: 'cfg.extra.{name}',
      request_targets: { model: 'engine', prompt: 'instruction' },
      reference_roles: ['reference'], reference_targets: { reference: 'refs' },
      endpoints: {
        submit: { method: 'POST', path: '/open/generate' },
        status: { method: 'GET', path: '/open/status/{task_id}' },
        cancel: { method: 'DELETE', path: '/open/cancel/{task_id}' },
        download: { method: 'GET', path: '/open/file/{task_id}' },
      },
      response: {
        task_id: ['/job/id'], status: ['/job/state'], progress: [], download_url: ['/job/url'], error: ['/err'],
        status_values: { WAITING: 'running', READY: 'succeeded', BROKEN: 'failed' },
      },
    },
    video: {
      modes: { generate: ['text-video'], first_frame: ['img-video'] },
      reference_roles: ['reference'],
      parameter_targets: { duration: 'cfg.seconds', ratio: 'cfg.aspect' },
      default_parameter_target: 'cfg.extra.{name}',
      endpoints: {
        submit: { method: 'POST', path: '/open/generate' },
        status: { method: 'GET', path: '/open/status/{task_id}' },
      },
      response: { task_id: ['/job/id'], status: ['/job/state'], progress: [], download_url: [], error: [] },
    },
  },
}

const draft: AdapterDraftInput = {
  kind: 'image', adapterId: 'acme.media', model: 'vendor-v2', baseUrl: 'http://127.0.0.1:18080',
  operation: 'generate', prompt: '雨夜霓虹街角', parameters: { quality: 'high', ratio: '16:9', seed: 0, blank: '' },
}

function pngReply(): MediaAdapterExecutionReply {
  return { outputPath: '/tmp/media-outputs/a.png', bytes: 68, dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }
}

test('adapter parameters and canonical request are manifest-driven without vendor branches', () => {
  const specs = adapterParameterSpecs(customManifest.capabilities.image)
  assert.ok(specs.some(s => s.name === 'quality'))
  assert.equal(specs.find(s => s.name === 'ratio')?.label, '画面比例')
  const defaults = materializeAdapterDefaults(customManifest.capabilities.video, { duration: 8 })
  assert.equal(defaults.duration, 8)
  assert.equal(validateAdapterDraft(customManifest, draft, []), '')
  const req = buildAdapterSubmitRequest(draft, [{ id: 'r1', name: 'a.png', dataUrl: 'data:image/png;base64,AA==', role: 'reference' }]) as any
  assert.equal(req.model, 'vendor-v2')
  assert.equal(req.quality, 'high')
  assert.equal(req.seed, 0, '0 must not be dropped')
  assert.equal('blank' in req, false)
  assert.deepEqual(req.inputs.reference, [{ type: 'image', url: 'data:image/png;base64,AA==' }])
})

test('synthetic second protocol flows submit -> running -> succeeded+download and cancel via one executor', async () => {
  const calls: { input: MediaAdapterExecution; vault: unknown }[] = []
  let statusCalls = 0
  const execute: AdapterExecutor = async (input, vault) => {
    calls.push({ input, vault })
    if (input.action === 'submit') return { taskId: 'job-100', status: 'queued' }
    if (input.action === 'status') {
      statusCalls++
      return statusCalls === 1 ? { taskId: 'job-100', status: 'running' } : { taskId: 'job-100', status: 'succeeded', downloadUrl: 'https://cdn.example/x.png' }
    }
    if (input.action === 'download') return pngReply()
    if (input.action === 'cancel') return { taskId: input.taskId, status: 'cancelled' }
    throw new Error('unexpected')
  }

  let res = await runAdapterSubmit({ callId: 'c1', kind: 'image', state: 'sent' }, draft, [], customManifest, { execute, vault: { id: 'v1' } })
  assert.equal(res.submission.state, 'accepted')
  assert.equal(res.submission.taskId, 'job-100')

  const r1 = await runAdapterRefresh(res.submission, draft, { execute })
  assert.equal(r1.submission.state, 'accepted')
  assert.equal(r1.submission.providerStatus, 'running')
  const r2 = await runAdapterRefresh(r1.submission, draft, { execute })
  assert.equal(r2.submission.state, 'delivered')
  assert.equal(r2.artifact?.path, '/tmp/media-outputs/a.png')
  assert.ok(r2.submission.artifactIds?.includes(r2.artifact!.id))

  const cancelTarget = await runAdapterSubmit({ callId: 'c2', kind: 'image', state: 'sent' }, draft, [], customManifest, { execute })
  const cancelled = await runAdapterCancel(cancelTarget.submission, draft, { execute })
  assert.equal(cancelled.submission.state, 'cancelled')
  assert.equal(calls.length, 6)
  assert.deepEqual(calls[0].vault, { id: 'v1' })
  assert.deepEqual(calls[3].input.request, { downloadUrl: 'https://cdn.example/x.png' })
})

test('failure classification and retry confirmation rules follow WB-76-02', async () => {
  // Local validation failure never calls network -> blocked, direct retry without confirm.
  let networkCalls = 0
  const neverCalled: AdapterExecutor = async () => { networkCalls++; throw new Error('should not run') }
  const bad = await runAdapterSubmit({ callId: 'c', kind: 'image', state: 'sent' }, { ...draft, prompt: '' }, [], customManifest, { execute: neverCalled })
  assert.equal(bad.submission.state, 'blocked')
  assert.equal(networkCalls, 0)
  assert.equal(primaryAction(bad.submission)?.confirm, undefined)

  // HTTP 400 explicit rejection -> failed, regenerate requires confirm.
  const http400: AdapterExecutor = async () => { throw new Error('媒体服务失败：HTTP 400 · bad prompt') }
  const rejected = await runAdapterSubmit({ callId: 'c', kind: 'image', state: 'sent' }, draft, [], customManifest, { execute: http400 })
  assert.equal(rejected.submission.state, 'failed')
  assert.equal(primaryAction(rejected.submission)?.confirm, 'regenerate')
  assert.ok(secondaryAction(rejected.submission))

  // Network timeout -> unknown, resubmit requires confirm.
  const timeout: AdapterExecutor = async () => { throw new Error('媒体服务请求失败: operation timed out') }
  const unknown = await runAdapterSubmit({ callId: 'c', kind: 'image', state: 'sent' }, draft, [], customManifest, { execute: timeout })
  assert.equal(unknown.submission.state, 'unknown')
  assert.equal(primaryAction(unknown.submission)?.confirm, 'unknown')

  // 2xx without taskId -> unknown.
  const noId: AdapterExecutor = async () => ({ status: 'queued' })
  const missing = await runAdapterSubmit({ callId: 'c', kind: 'image', state: 'sent' }, draft, [], customManifest, { execute: noId })
  assert.equal(missing.submission.state, 'unknown')

  // Download failure keeps task recoverable: refresh action without confirm.
  let dlFailed = true
  const partial: AdapterExecutor = async (input) => {
    if (input.action === 'submit') return { taskId: 'task-dl', status: 'queued' }
    if (input.action === 'status') return { taskId: input.taskId, status: 'succeeded', downloadUrl: 'https://cdn.example/a.png' }
    if (dlFailed) throw new Error('网络中断')
    return pngReply()
  }
  const submitted = await runAdapterSubmit({ callId: 'c', kind: 'image', state: 'sent' }, draft, [], customManifest, { execute: partial })
  const failedDl = await runAdapterRefresh(submitted.submission, draft, { execute: partial })
  assert.equal(failedDl.submission.state, 'accepted')
  assert.equal(failedDl.submission.providerStatus, 'download_failed')
  assert.equal(primaryAction(failedDl.submission)?.confirm, undefined)
  assert.equal(primaryAction(failedDl.submission)?.action, 'refresh')
  dlFailed = false
  const retriedDl = await runAdapterRefresh(failedDl.submission, draft, { execute: partial })
  assert.equal(retriedDl.submission.state, 'delivered')
})

test('two connections stay isolated and root Turn media fields persist safely', async () => {
  const seenUrls: string[] = []
  const execute: AdapterExecutor = async (input) => { seenUrls.push(input.baseUrl + ':' + String((input as any).apiKey || '')); return { taskId: 't-' + input.baseUrl.length, status: 'queued' } }
  const s1: AdapterDraftInput = { ...draft, baseUrl: 'https://one.example/v1', apiKey: undefined } as any
  const s2: AdapterDraftInput = { ...draft, baseUrl: 'https://two.example/custom' }
  await runAdapterSubmit({ callId: '1', kind: 'image', state: 'sent' }, s1, [], customManifest, { execute, apiKey: 'key-one' })
  await runAdapterSubmit({ callId: '2', kind: 'image', state: 'sent' }, s2, [], customManifest, { execute, apiKey: 'key-two' })
  assert.equal(seenUrls[0], 'https://one.example/v1:key-one')
  assert.equal(seenUrls[1], 'https://two.example/custom:key-two')

  const thread = createThread(null, false)
  thread.title = '媒体回合持久化'
  thread.turns.push({
    id: 'turn-media-1', prompt: draft.prompt, reply: '生成中', error: '', state: 'done', target: draft.model,
    model: draft.model, service: 'model-11111111-1111-4111-8111-111111111111', engine: thread.engine, at: Date.now(), agent: '', context: 0,
    mediaSubmissions: [
      { callId: 'a', kind: 'image', state: 'accepted', taskId: 't-1', providerStatus: 'running' },
      { callId: 'b', kind: 'video', state: 'sent' },
    ],
    mediaCreation: { kind: 'image', adapterId: 'acme.media', serviceId: 'model-11111111-1111-4111-8111-111111111111', model: draft.model, baseUrl: draft.baseUrl, operation: 'generate', prompt: draft.prompt, parameters: { quality: 'high' } },
    mediaArtifacts: [{ id: 'art-1', name: 'a.png', kind: 'image', path: '/tmp/a.png', bytes: 100, favorite: true }],
  })
  const desk: Desk = { projects: [], threads: [thread], active: thread.id }
  const restored = restoreChats(serialize(desk), false).data
  const saved = restored.threads.find(t => t.id === thread.id)!
  assert.equal(saved.turns[0].mediaSubmissions?.length, 2)
  assert.equal(saved.turns[0].mediaSubmissions?.[1].state, 'unknown', 'interrupted sent becomes unknown after restore')
  assert.equal(saved.turns[0].mediaArtifacts?.[0].favorite, true)
  assert.equal(saved.turns[0].mediaCreation?.model, draft.model)

  // Attempt to smuggle apiKey into mediaCreation is isolated rather than loaded as executable thread.
  const raw = JSON.parse(serialize(desk))
  raw.threads[0].turns[0].mediaCreation.parameters.apiKey = 'sk-secret'
  const isolated = restoreChats(JSON.stringify(raw), true)
  assert.equal(isolated.data.threads.some(t => t.id === thread.id), false)
  assert.ok(isolated.retained.some(t => t.id === thread.id))
})

test('adapter specs deduplicate aliases sharing one target path and keep custom targets', () => {
  const video = adapterParameterSpecs(customManifest.capabilities.video)
  assert.equal(video.filter(s => s.name === 'duration').length, 1)
  const dup: MediaAdapterCapability = {
    ...customManifest.capabilities.video!,
    parameter_targets: { size: 'resolution', resolution: 'resolution', quality: 'resolution', ratio: 'aspect_ratio', aspect_ratio: 'aspect_ratio', duration: 'duration' },
  }
  const names = adapterParameterSpecs(dup).map(s => s.name)
  assert.deepEqual(names, ['resolution', 'aspect_ratio', 'duration'])
})

test('video preview mime detects non-aligned ftyp box in MP4 base64', async () => {
  const bytes = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  let bin = ''; for (const b of bytes) bin += String.fromCharCode(b)
  const b64 = btoa(bin)
  assert.equal(b64.slice(0, 20).includes('ZnR5c'), false, 'ftyp is not aligned in base64 slice')
  const prev: MediaSubmission = { callId: 'v1', kind: 'video', state: 'accepted', taskId: 'job-mp4' }
  let previewUrl = ''
  const out = await runAdapterRefresh(prev, { ...draft, kind: 'video' }, {
    execute: async (input) => input.action === 'status'
      ? { taskId: 'job-mp4', status: 'succeeded' }
      : { outputPath: '/tmp/media-outputs/a.mp4', bytes: bytes.length, dataBase64: b64 },
    onPreview: (_, url) => { previewUrl = url },
  })
  assert.equal(out.submission.state, 'delivered')
  assert.ok(previewUrl.startsWith('data:video/mp4;base64,'))
})
