import test from 'node:test'
import assert from 'node:assert/strict'
import { sequence, validateSteps, type SequenceInput } from '../src/core/sequence.ts'
import type { Job, Agent } from '../src/core/runtime.ts'
import {
  delivery,
  deliveryInstructions,
  fileContext,
  prepareDelivery,
} from '../src/creation/delivery.ts'
import { officeActions } from '../src/creation/catalog.ts'
import { slideInstructions } from '../src/creation/skills/ppt/index.ts'
import { structuredSlides, outline } from '../src/creation/skills/ppt/scripts/schema.ts'
import { renderOffice } from '../src/creation/office.ts'
import { prepareSlides, slideCount } from '../src/creation/skills/ppt/scripts/author.ts'
import { confirmLines } from '../src/project/locate.ts'

const role: Agent = {
  id: 'summary',
  name: '整理',
  description: '',
  instructions: '不补数据',
  model: 'default',
  skills: ['text-reply'],
  workflow: 'text-reply/answer',
  steps: [
    { kind: 'model', label: '概括', instruction: '提取重点' },
    { kind: 'template', label: '排版', instruction: '小结 {{previous}}，原文 {{input}}' },
    { kind: 'model', label: '核查', instruction: '核对数字' },
  ],
}
function ordered(run: Job['run'], agent: Agent = role) {
  return sequence(
    {
      id: 'test',
      skillId: 'text-reply',
      title: '整理',
      entry: true,
      required: [],
      usesModel: true,
      input: 'prompt',
      output: 'reply',
      steps: [],
      run,
    },
    agent,
    officeActions,
  )
}
const input = { prompt: '新增 12 人', instructions: role.instructions }
test('optional steps pass intermediate results without injecting earlier model output into instructions', async () => {
  const prompts: string[] = []
  const result = await ordered(async (data) => {
    const { prompt, instructions } = data as SequenceInput
    prompts.push(prompt)
    assert.equal(instructions, prompts.length === 1 ? '不补数据\n提取重点' : '不补数据\n核对数字')
    return prompts.length === 1 ? '12' : '已核对'
  }).run(input, new AbortController().signal, () => {})
  assert.equal(result, '已核对')
  assert.deepEqual(prompts, ['新增 12 人', '小结 12，原文 新增 12 人'])
  assert.throws(() => validateSteps([role.steps![1]]), /至少需要/)
  assert.throws(
    () => validateSteps([{ kind: 'excel', instruction: '', label: '表格' }, role.steps![0]]),
    /最后一步/,
  )
})
test('error and cancellation both prevent subsequent steps', async () => {
  for (const cancel of [true, false]) {
    const control = new AbortController()
    const events: string[] = []
    const job = ordered(async () => {
      if (!cancel) throw Error('模型不可用')
      control.abort()
      return '不可发布'
    })
    await assert.rejects(
      job.run(input, control.signal, (e) => events.push(e.index + ' ' + e.state)),
      cancel ? /abort/i : /模型不可用/,
    )
    assert.deepEqual(events, ['0 running', cancel ? '0 cancelled' : '0 failed'])
  }
})
test('only complete file replies become attachments, preserving malformed sheet text for retry', async () => {
  const raw = '|编号|人数|\n|001|'
  const wrapped = fileContext('excel', raw)
  for (const invalid of [wrapped.slice(0, -1), '例如\n' + wrapped, wrapped + '\n' + wrapped])
    assert.equal(delivery(invalid), undefined)
  const result = await prepareDelivery(wrapped, new AbortController().signal)
  assert.equal(result.file, undefined)
  assert.match(result.fileError!, /已保留正文/)
  assert.equal(result.reply, raw)
})
const comparison = {
  title: '测试范围决定结果',
  layout: 'comparison',
  groups: [
    { title: '声明范围', bullets: ['123 项通过'] },
    { title: '直接运行', bullets: ['150 项中 14 项失败'] },
  ],
  insight: '两次测试覆盖范围不同',
}
const chart = {
  title: '直接运行的结果',
  layout: 'chart',
  chart: { type: 'bar', categories: ['通过', '失败'], series: [{ name: '项数', values: [136, 14] }] },
}
const deck = { title: '项目验收', preset: 'ink', slides: [comparison, chart] }

test('real slide replies with or without a transport fence use the same preview and preserve untouched pages', async () => {
  const signal = new AbortController().signal
  const body = JSON.stringify(deck)
  const initial = fileContext('ppt', body)
  for (const reply of [initial, body, initial.replace('pptx', 'json')]) {
    const result = await prepareDelivery(reply, signal, '做两页 PPT')
    assert.equal(result.file, 'ppt', result.fileError)
    assert.match(outline(structuredSlides(result.reply)!), /两次测试覆盖范围不同[\s\S]*通过 · 136/)
  }
  for (const ask of ['只讨论怎么做 PPT', '生成一个 JSON 示例', '做 PPT，只返回 JSON'])
    assert.deepEqual(await prepareDelivery(body, signal, ask), { reply: body })
  const next = { ...comparison, title: '两种范围不能直接比较' }
  const changed = JSON.stringify({ ...deck, preset: 'crimson', slides: [next, comparison] })
  const edit = await prepareDelivery(changed, signal, '只修改第一页标题', initial)
  assert.deepEqual(JSON.parse(edit.reply), { ...deck, slides: [next, chart] })
})

test('structured pages paginate with the engine and reject invalid series and host operations', async () => {
  const rows = [['结果'], ...Array.from({ length: 8 }, (_, i) => [i])]
  const table = { layout: 'table', title: '明细', table: rows, insight: '逐条复核' }
  const one = (slide: object) => JSON.stringify({ ...deck, slides: [slide] })
  const body = one(table)
  assert.equal(slideCount(body), 2)
  const page = structuredSlides(body)!.slides[1]
  assert.ok(page.layout === 'table')
  assert.deepEqual(page.table, [['结果'], [7]])
  assert.match(outline(structuredSlides(body)!), /逐条复核/)
  assert.throws(() => prepareSlides(body, '做一页 PPT'), /实际排版为 2 页/)
  for (const raw of [
    one({ ...chart, chart: { ...chart.chart, categories: ['通过'] } }),
    one({ ...table, table: [['标题'], [1, 2]] }),
    one({ ...comparison, image: 'local.png' }),
    JSON.stringify({ ...deck, template: 'other.potx' }),
  ]) {
    const result = await prepareDelivery(fileContext('ppt', raw), new AbortController().signal)
    assert.equal(result.file, undefined)
    assert.match(result.fileError!, /已保留正文/)
    assert.equal(result.reply, raw)
  }
})

test('chat, built-in PPT and custom model-to-PPT steps share the authoring rules', async () => {
  assert.ok(deliveryInstructions('生成 PPT').includes(slideInstructions))
  assert.ok(deliveryInstructions('制作', undefined, 'office-ppt').includes(slideInstructions))
  assert.ok(!deliveryInstructions('帮我梳理错误').includes(slideInstructions))
  assert.doesNotMatch(deliveryInstructions('帮我梳理错误'), /Markdown 表格|整理为结构完整的文档/)
  assert.match(deliveryInstructions('做成工作簿'), /Markdown 表格/)
  assert.match(deliveryInstructions('做成会议纪要'), /整理为结构完整的文档/)
  const result = await ordered(
    async (data) => {
      assert.ok((data as SequenceInput).instructions.includes(slideInstructions))
      return '```json\n' + JSON.stringify(deck) + '\n```'
    },
    {
      ...role,
      skills: ['text-reply', 'create-ppt'],
      steps: [role.steps![0], { kind: 'ppt', label: '制作 PPT', instruction: '' }],
    },
  ).run(input, new AbortController().signal, () => {})
  const file = await prepareDelivery(result, new AbortController().signal)
  assert.equal(file.file, 'ppt')
  assert.deepEqual(JSON.parse(file.reply), deck)
})

test('PPT total includes titles and automatic page breaks, single-page edits retain the rest', async () => {
  const extra = '## 试点\n\n## 进度\n- 第一组\n## 后续\n- 访谈 8 人'
  const initial = prepareSlides(extra, '制作一份可编辑的两页 PPT 文件。第一页进度，第二页后续。')
  assert.equal(slideCount(initial), 2)
  assert.match(initial, /^## 试点：进度/)
  assert.equal(prepareSlides(extra, '单独封面，共三页'), extra)
  assert.throws(() => prepareSlides(extra, '另加封面，共两页'), /实际排版为 3 页/)
  assert.equal(prepareSlides(extra, '介绍第二页 PPT 的内容'), extra)
  const modified = prepareSlides('## 被改写\n- 其他组\n## 后续\n- 访谈 12 人', '只改第 2 页', initial)
  assert.equal(modified, initial.replace('8 人', '12 人'))
  assert.throws(() => prepareSlides(initial, '只改第 3 页', initial), /页码/)
  const overflow = '## 概览\n' + '- 事实\n'.repeat(6)
  const rejected = await prepareDelivery(
    fileContext('ppt', overflow),
    new AbortController().signal,
    '制作 1 页幻灯片',
  )
  assert.equal(rejected.file, undefined)
  assert.match(rejected.fileError!, /实际排版为 2 页/)
  assert.equal(rejected.reply, overflow.trim())
})
test('不要单独封面时合并标题，要求只把第二页改掉时保留第一页', () => {
  const draft = '## 工作台验收\n\n## 范围\n- 123 项通过\n\n## 裸跑\n- 14 项失败'
  const initial = prepareSlides(draft, '做两页 PPT，不要单独封面')
  assert.equal(initial, '## 工作台验收：范围\n- 123 项通过\n\n## 裸跑\n- 14 项失败')
  const edit = '## 其他标题\n- 150 项通过\n\n## 测试范围决定结果\n- 136 项通过、14 项失败'
  assert.equal(
    prepareSlides(edit, '只把第 2 页的标题改成“测试范围决定结果”，正文补充通过数。', initial),
    '## 工作台验收：范围\n- 123 项通过\n\n## 测试范围决定结果\n- 136 项通过、14 项失败',
  )
  assert.equal(prepareSlides(edit, '只把第一部分压缩，重写第 2 页和摘要', initial), edit)
})
test('a printed Excel report keeps skipped counts beside totals and lets long tables paginate', async () => {
  const Excel = (await import('exceljs')).default
  const bytes = await renderOffice(
    'excel',
    '|范围|总数|通过|失败|跳过|\n|完整副本直接运行 node --test|150|136|14|0|\n|共享宿主|60|53|0|7|',
  )
  const book = new Excel.Workbook()
  await book.xlsx.load(bytes.slice().buffer)
  const sheet = book.worksheets[0]
  assert.deepEqual(sheet.getRow(3).values, [, '共享宿主', 60, 53, 0, 7])
  assert.equal(sheet.views[0].state, 'frozen')
  assert.equal(sheet.autoFilter, 'A1:E3')
  assert.equal(sheet.pageSetup.fitToPage, true)
  assert.equal(sheet.pageSetup.fitToWidth, 1)
  assert.equal(sheet.pageSetup.fitToHeight, 0)
  assert.equal(sheet.pageSetup.printTitlesRow, '1:1')
  const wide = await renderOffice('excel', '字段|'.repeat(20) + '\n' + '1|'.repeat(20))
  const other = new Excel.Workbook()
  await other.xlsx.load(wide.slice().buffer)
  assert.equal(other.worksheets[0].pageSetup.fitToPage, false)
})
test('local confirmation requires a matching line outside comments, near matches and sensitive sources', () => {
  const hits = confirmLines(
    {
      'store.ts': '// logs\nconst catalogs = []\nread("logs")',
      'note.md': 'logs',
      'cfg.ts': 'password = "sample-value"\nlogs',
      'example.ts': 'const logs_backup = "demo"\nfoo.bar()',
    },
    ['logs', 'foo.bar'],
  )
  assert.deepEqual(
    hits.map((h) => [h.path, h.term, h.line]),
    [
      ['store.ts', 'logs', 3],
      ['example.ts', 'foo.bar', 2],
    ],
  )
})
