import assert from 'node:assert/strict'
import test from 'node:test'
import { availableOperations, availableRoles, primaryAction, submissionView, submissionCopyText, type MediaSubmission } from '../src/creation/mediaFlow.ts'

test('base mediaFlow owns retry confirmation without site dependencies', () => {
  const base: MediaSubmission = { callId: 'c1', kind: 'image', state: 'blocked', reason: '参数不支持' }
  assert.deepEqual(primaryAction(base), { label: '重试', action: 'retry' })
  assert.deepEqual(primaryAction({ ...base, state: 'unknown' }), { label: '重新提交', action: 'resubmit', confirm: 'unknown' })
  assert.equal(primaryAction({ ...base, state: 'accepted', providerStatus: 'completed' })?.action, 'refresh')
})

test('base mediaFlow gates model-declared operations by host support', () => {
  const model = { generation_capability: { media_type: 'video' as const, modes: ['text_to_video', 'image_to_video', 'first_last_frame', 'motion'] } }
  const ops = availableOperations(model, 'video')
  assert.deepEqual(ops.find(item => item.id === 'generate'), { id: 'generate', label: '文生视频', available: true })
  assert.equal(ops.find(item => item.id === 'first_last_frame')?.available, false)
  assert.deepEqual(availableRoles('video', model), ['reference', 'first_frame'])
})

test('submission detail translates parameter keys while diagnostic copy keeps raw reason', () => {
  const sub: MediaSubmission = { callId: 'c9', kind: 'video', state: 'blocked', reason: '参数 `duration` 未经用户所选模型声明；aspect_ratio 无效' }
  assert.match(submissionView(sub).detail, /时长/)
  assert.doesNotMatch(submissionView(sub).detail, /duration/)
  assert.match(submissionCopyText(sub), /`duration`/)
})

test('failed submission detail keeps clean reason while identifiers stay in separate metadata', () => {
  const sub: MediaSubmission = { callId: 'c10', kind: 'image', state: 'failed', taskId: 't-100', requestId: 'r-100', reason: 'HTTP 401 Unauthorized' }
  const view = submissionView(sub)
  assert.equal(view.detail.includes('t-100'), false)
  assert.equal(view.detail.includes('r-100'), false)
  assert.deepEqual(view.identifiers, ['任务 t-100', '请求 r-100'])
})

test('delivered submission uses provided artifact count fallback instead of showing 0', () => {
  const sub: MediaSubmission = { callId: 'c11', kind: 'video', state: 'delivered', taskId: 't-200', artifactIds: [] }
  assert.equal(submissionView(sub).detail, '0 个文件')
  assert.equal(submissionView(sub, [], Date.now(), 1).detail, '1 个文件')
})
