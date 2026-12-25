import test from 'node:test'
import assert from 'node:assert/strict'
import { parseForm, reconcile, submitValues, type Form } from '../src/core/forms.ts'
import { candidate, verifyBase, upgrade } from '../src/core/studio.ts'
import { exportTemplate, importTemplate } from '../src/core/templates.ts'
import { createCatalog } from '../src/core/runtime.ts'
import skill from '../src/models/workflow.json' with { type: 'json' }
import { modelActions } from '../src/models/transport.ts'

const form: Form = {
  version: 1,
  fields: [
    {
      key: 'scope',
      label: '范围',
      type: 'select',
      dictionary: 'choices',
      default: 'one',
      required: true,
    },
    { key: 'q', label: '问题', type: 'text', when: { field: 'scope', equals: 'one' }, default: '示例' },
    { key: 'count', label: '次数', type: 'number', required: true },
  ],
  dictionaries: [
    {
      key: 'choices',
      name: '范围',
      options: [
        { value: 'one', label: '一项' },
        { value: 'all', label: '全部' },
      ],
    },
  ],
}
test('preserve visible values and discard hidden branch and unknown runtime keys', () => {
  const first = reconcile(form, { ...reconcile(form), q: '编辑', count: 0 })
  assert.equal(first.q, '编辑')
  const next = submitValues(form, { ...first, scope: 'all', ignore: 'bad' })
  assert.deepEqual(next, { scope: 'all', count: 0 })
  assert.equal(reconcile(form, { ...next, scope: 'one' }).q, '示例')
  assert.throws(() => submitValues(form, { scope: 'unknown' }))
  assert.throws(() => submitValues(form, { count: Infinity }))
  assert.throws(() => submitValues(form, {}), /次数/)
})
test('invalid schemas, bad conditional reorder, duplicate options and code fail closed', () => {
  for (const bad of [
    { ...form, fields: form.fields.slice().reverse() },
    { ...form, fields: form.fields.slice(1) },
    { ...form, fields: [...form.fields, form.fields[0]] },
    { ...form, script: 'test' },
    { ...form, dictionaries: [] },
    { ...form, fields: [{ ...form.fields[0], default: 'bad' }] },
    {
      ...form,
      dictionaries: [
        {
          ...form.dictionaries[0],
          options: [...form.dictionaries[0].options, form.dictionaries[0].options[1]],
        },
      ],
    },
    ...['__proto__', 'constructor', 'prototype'].map((key) => ({
      ...form,
      fields: [{ ...form.fields[0], key }],
    })),
  ])
    assert.throws(() => parseForm(bad))
  assert.throws(() => verifyBase(form, { ...form, fields: [] }))
})
test('model draft binds installed dependencies, cannot grant actions, roundtrips only the declarative template', () => {
  const jobs = createCatalog([skill], modelActions).entries
  const id = 'local-' + crypto.randomUUID()
  const data = {
    name: '日报',
    description: '总结',
    instructions: '总结数据',
    workflow: 'text-reply/answer',
    form,
  }
  const make = (extra: object) => candidate(JSON.stringify({ ...data, ...extra }), id, 'default', jobs)
  for (const extra of [
    { model: 'x' },
    { workflow: 'bad/action' },
    { command: 'bad' },
    { form: { ...form, version: 2 } },
  ])
    assert.throws(() => make(extra))
  const row = make({})
  assert.deepEqual(row.skills, ['text-reply'])
  const saved = exportTemplate(row, [skill])
  assert.equal(JSON.parse(saved).version, 2)
  assert.deepEqual(importTemplate(saved, [skill]).form, form)
  assert.equal(upgrade(row, jobs), row)
})
