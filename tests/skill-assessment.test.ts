import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCatalog, type Registry, type Event } from '../src/core/runtime.ts'
import { assess, type Check } from '../src/core/assessment.ts'
import { proposal, mediaInstructions } from '../src/creation/skills/shared/proposal.ts'
import { mediaSkills, mediaActions } from '../src/creation/media.ts'
import { arrange, fitMusic, quietTail, moods } from '../src/creation/skills/audio/scripts/score.ts'
import { storyboard, durations, fps } from '../src/creation/skills/video/scripts/storyboard.ts'
import { suite } from '../src/creation/catalog.ts'

test('检查失败、检查异常和取消均阻断下游，动作只执行一次，事件保留失败证据', async () => {
  for (const mode of ['failure', 'cancel', 'throw', 'success']) {
    let calls = 0,
      next = 0
    const events: Event[] = []
    const ctrl = new AbortController()
    const registry: Registry = {
      first: {
        input: 'task',
        output: 'draft',
        execute: async (x) => {
          calls++
          return x + '!'
        },
        async verify(input, output) {
          assert.equal(input, '目标')
          assert.equal(output, '目标!')
          if (mode === 'cancel') ctrl.abort()
          if (mode === 'throw') throw Error('读取失败')
          return [
            {
              name: '同目标',
              status: mode === 'failure' ? 'failed' : 'passed',
              evidence: '实测',
              next: '检查源文件',
            },
          ]
        },
      },
      last: {
        input: 'draft',
        output: 'done',
        execute: async () => {
          next++
          return '完成'
        },
      },
    }
    const catalog = createCatalog(
      [
        {
          id: 'sample',
          version: '1.0.0',
          title: '测量',
          workflows: {
            run: {
              title: '验证',
              entry: false,
              steps: [
                { action: 'first', label: '输出' },
                { action: 'last', label: '消费' },
              ],
            },
          },
        },
      ],
      registry,
    )
    const task = catalog
      .subflow('sample/run', ['sample'])
      .run('目标', ctrl.signal, (e) => events.push(e))
    if (mode === 'success') assert.equal(await task, '完成')
    else
      await assert.rejects(
        task,
        mode === 'failure' ? /实测.*检查源文件/ : mode === 'cancel' ? /abort/i : /读取失败/,
      )
    assert.equal(calls, 1)
    assert.equal(next, mode === 'success' ? 1 : 0)
    if (mode === 'failure') assert.equal(events.at(-1)?.assessment?.outcome, 'failed')
    assert.equal(
      events.at(-1)?.state,
      mode === 'success' ? 'done' : mode === 'cancel' ? 'cancelled' : 'failed',
    )
  }
  const human: Check = { name: '情绪', status: 'unverified', evidence: '需试听' }
  assert.equal(assess([human]).outcome, 'review')
  for (const checks of [[], [human, human], [{ ...human, evidence: '' }]])
    assert.throws(() => assess(checks))
})

const media = (v: unknown) => ['\x60\x60\x60media', JSON.stringify(v), '\x60\x60\x60'].join('\n')
test('五种会话方案只预填已装配技能，拒绝未知权限或替换服务', () => {
  const catalog = createCatalog(Object.values(mediaSkills), mediaActions)
  for (const data of [
    { kind: 'music', seconds: 11, style: '夜航' },
    { kind: 'effect', style: '低频冲击' },
    { kind: 'speech', text: '一段话' },
    { kind: 'video', text: '标题', seconds: 12 },
    { kind: 'image', text: '书摘', aspect: '9:16' },
  ]) {
    const item = proposal(media(data))!
    const skill = mediaSkills[item.kind]
    assert.ok(catalog.subflow(skill.id + '/' + item.input.action, [skill.id]))
    assert.equal(item.input.speech, undefined)
    assert.equal(proposal(media({ kind: data.kind, review: true }))?.review, true)
    assert.throws(() => proposal(media(data), suite))
  }
  assert.equal(mediaInstructions(suite), '')
  assert.equal(proposal('只讨论视频的节奏'), undefined)
  for (const data of [
    { kind: 'video', text: '标题', file: 'local' },
    { kind: 'music', seconds: 11, bars: 2 },
    { kind: 'speech', text: '正文', speech: { id: 'x' } },
    { kind: 'effect', seconds: 20 },
    { kind: 'music', review: true, style: '夜航' },
    { kind: 'music', review: true, id: 'a' },
    { kind: 'image', text: '', review: true },
    { kind: 'video', text: 'a', seconds: 9 },
    { kind: 'none' },
  ])
    assert.throws(() => proposal(media(data)))
})

test('器乐目标秒数对应完整小节，所有速度末拍有实际落音，声尾检查覆盖双声道', () => {
  for (let seconds = 4; seconds <= 32; seconds++) {
    const fit = fitMusic(seconds)
    assert.ok(fit.tempo >= 60 && fit.tempo <= 150)
    assert.ok(Math.abs(arrange({ ...fit, style: '清晨' }).seconds - seconds) < 1e-9)
  }
  for (const style of moods)
    for (const tempo of [60, 92, 150])
      for (const bars of [2, 4, 8]) {
        const { seconds, events } = arrange({ bars, tempo, style })
        assert.equal(seconds, (bars * 240) / tempo)
        assert.ok(events.every((e) => e.time >= 0 && e.time < seconds))
        assert.ok(
          events.some((e) => e.instrument === 'p' && e.gain > 0.32 && e.time >= seconds - 60 / tempo),
        )
      }
  const left = new Float32Array(11000)
  const right = left.slice()
  right.fill(0.5, 0, 8000)
  assert.equal(quietTail([left, right], 1000), 3)
  right.fill(0.5, 8000)
  assert.equal(quietTail([left, right], 1000), 0)
  assert.throws(() => quietTail([left], 1000))
})
test('视频按帧完整覆盖，末镜留标题，声画时长一致，单镜不虚报转场', () => {
  for (const duration of durations) {
    for (const src of ['shore', 'image', 1, 2, 3, Math.min(duration, 5)] as const) {
      const plan = storyboard(duration, src)
      assert.equal(plan.frames, duration * fps)
      assert.ok(plan.frames - plan.title >= fps * 1.15)
      assert.equal(arrange(plan.score).seconds, duration)
      let cursor = 0
      for (const [i, s] of plan.shots.entries()) {
        assert.equal(s.start, cursor)
        assert.ok(s.end > s.start)
        if (src === 'shore') {
          const end = s.from + s.end - s.start + (plan.shots[i + 1]?.dissolve ?? 0)
          assert.ok(end <= 12 * fps)
          if (s.label === '浪击礁石') assert.ok(end <= 36)
        }
        cursor = s.end
      }
      assert.equal(cursor, plan.frames)
      if (src !== 'shore') assert.equal(plan.shots.length, src === 'image' ? 1 : src)
    }
  }
  assert.throws(() => storyboard(3, 4))
  assert.throws(() => storyboard(5, 6))
  assert.equal(storyboard(12).shots.length, 4)
})
