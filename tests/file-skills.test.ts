import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import JSZip from 'jszip'
import catalog from '../src/creation/skills/ppt/assets/catalog.json' with { type: 'json' }
import {
  inspect,
  paragraphs,
  fill,
  changes,
  prepareChanges,
} from '../src/creation/skills/ppt/scripts/template.ts'
import { renderOffice } from '../src/creation/office.ts'
import { prepareDelivery, fileContext } from '../src/creation/delivery.ts'
import { generate } from '../src/creation/skills/html/scripts/generate.ts'
import Excel from 'exceljs'
import { freezeNumberChange } from '../src/creation/skills/excel/scripts/template.ts'
import { explicitNumberChange } from '../src/creation/skills/excel/index.ts'

test('editable styled Excel revision retains sheets, merged cells and formulas, refuses an unauthorized change', async () => {
  const original = new Excel.Workbook()
  const sheet = original.addWorksheet('计划')
  sheet.addRows([['项目', '人数'], ['青禾', 120], ['合计', { formula: 'SUM(B2:B2)', result: 120 }]])
  sheet.getCell('B2').numFmt = '0.00'
  sheet.mergeCells('D1:E1')
  sheet.getCell('D1').value = '保持'
  original.addWorksheet('不修改').addRow(['原样'])
  const source = new Uint8Array(await original.xlsx.writeBuffer())
  const load = async (source: Uint8Array) => {
    const book = new Excel.Workbook()
    await book.xlsx.load(Uint8Array.from(source).buffer)
    return book
  }
  const request = explicitNumberChange('把刚才的人数从120改成121，其他内容保持不变')!
  const revision = await freezeNumberChange(source, request)
  assert.equal(revision.label, '计划!B2')
  const wanted = await load(source)
  wanted.getWorksheet('计划')!.getCell('B2').value = 121
  const bytes = await revision.verifyAndApply(new Uint8Array(await wanted.xlsx.writeBuffer()))
  const published = await load(bytes)
  assert.deepEqual(published.worksheets.map((item) => item.name), ['计划', '不修改'])
  assert.equal(published.getWorksheet('计划')!.getCell('B2').numFmt, '0.00')
  assert.equal(published.getWorksheet('计划')!.getCell('B3').formula, 'SUM(B2:B2)')
  assert.equal(published.getWorksheet('计划')!.getCell('E1').master.address, 'D1')
  assert.equal(published.getWorksheet('计划')!.getCell('A2').value, '青禾')
  assert.equal(published.getWorksheet('计划')!.getCell('B2').value, 121)
  wanted.getWorksheet('计划')!.getCell('B3').value = { formula: 'SUM(B2:B4)' }
  await assert.rejects(revision.verifyAndApply(new Uint8Array(await wanted.xlsx.writeBuffer())), /未获准/)
  assert.equal((await load(source)).getWorksheet('计划')!.getCell('B2').value, 120)
})

test('所有内置 POTX 直接填充，保留母版、媒体、图表和未指定页', async () => {
  assert.equal(catalog.templates.length, 5)
  for (const item of catalog.templates) {
    const source = await readFile('src/creation/skills/ppt/' + item.file)
    const file = await inspect(source)
    assert.equal(file.parsed.size, item.slides)
    const original = await JSZip.loadAsync(source)
    const title = (await paragraphs(file)).find((p) => p.page === 1 && p.title)!
    assert.ok(title)
    const output = await JSZip.loadAsync(
      await fill(file, JSON.stringify({ title: '修订', updates: [{ id: title.id, text: '沿用版式' }] })),
    )
    const part = file.slots[title.id - 1].part
    for (const name of [part, '[Content_Types].xml']) {
      assert.equal(output.file(name)!.date.valueOf(), original.file(name)!.date.valueOf())
    }
    assert.match(await output.file(part)!.async('string'), /沿用版式/)
    assert.match(
      await output.file('[Content_Types].xml')!.async('string'),
      /presentationml\.presentation\.main/,
    )
    for (const p of Object.keys(original.files)) {
      if (original.files[p].dir || p === part || p === '[Content_Types].xml') continue
      assert.deepEqual(
        await output.file(p)!.async('uint8array'),
        await original.file(p)!.async('uint8array'),
      )
    }
  }
})

test('实际页序由演示关系决定，小号栏目和大号指标不能抢占主标题', async () => {
  const deck = {
    title: '周报',
    slides: [
      { layout: 'kpi', title: '复测结果', kicker: '第一组', kpis: [{ value: 98, label: '运行数' }] },
      { layout: 'statement', title: '复核' },
    ],
  }
  const src = await renderOffice('ppt', JSON.stringify(deck))
  const zip = await JSZip.loadAsync(src)
  const path = 'ppt/presentation.xml'
  const order = await zip.file(path)!.async('string')
  const ids = order.match(/<p:sldId [^>]*\/>/g)!
  assert.equal(ids.length, 2)
  zip.file(path, order.replace(ids.join(''), [...ids].reverse().join('')))
  const file = await inspect(await zip.generateAsync({ type: 'uint8array' }))
  const slots = await paragraphs(file)
  assert.equal(slots.find((s) => s.page === 2 && s.title)?.text, '复测结果')
  assert.equal(slots.find((s) => s.page === 1 && s.title)?.text, '复核')
  const edit = (id: number, text = '新标题') =>
    JSON.stringify({ title: '修订', updates: [{ id, text }] })
  const merged = await prepareChanges(edit(2), edit(1))
  assert.equal(changes(merged).updates.length, 2)
  await assert.rejects(fill(file, edit(9999)), /没有第/)
  assert.throws(() => changes(edit(1, '两行\n标题')))
  assert.throws(() =>
    changes(
      JSON.stringify({
        title: 'x',
        updates: [
          { id: 1, text: 'a' },
          { id: 1, text: 'b' },
        ],
      }),
    ),
  )
  zip.file('ppt/vbaProject.bin', 'bad')
  await assert.rejects(inspect(await zip.generateAsync({ type: 'uint8array' })), /Macro/)
})
test('离线 HTML 保留表格原值，拒绝脚本或任意链接，失败可找回正文', async () => {
  const content =
    '# 复核\n## 明细\n|结果|项数|\n|---|---|\n|通过|136|\n|失败|14|\n\n[链接](https://example.org) <img src=x onerror=alert(1)>'
  const page = new TextDecoder().decode(generate(content))
  assert.match(page, /default-src 'none'/)
  assert.match(page, /href="#page-2"/)
  assert.doesNotMatch(page, /<img|<script|href="http|<iframe/)
  assert.match(page, /width:10\.29%/)
  const receive = (s: string) =>
    prepareDelivery(fileContext('html', s), new AbortController().signal, '做网页')
  const failure = await receive('# 测试\n<script>bad()</script>')
  assert.ok(failure.fileError)
  assert.match(failure.reply, /script/)
  assert.equal((await receive(content)).file, 'html')
  const mismatch = await prepareDelivery(
    fileContext('html', content),
    new AbortController().signal,
    '做 HTML，先用一屏给结论，再用三屏解释。',
  )
  assert.match(mismatch.fileError!, /要求 4 屏，实际 2 屏/)
  const answer = await prepareDelivery(
    '# 示例\n代码',
    new AbortController().signal,
    'HTML 怎么做？只讨论',
  )
  assert.equal(answer.file, undefined)
})
import documents from '../src/creation/skills/word/assets/catalog.json' with { type: 'json' }
import { inspect as wordFile } from '../src/creation/skills/word/scripts/template.ts'
import {
  inspect as workbook,
  library as sheets,
  prepareCells,
} from '../src/creation/skills/excel/scripts/template.ts'
import { inspect as webFile } from '../src/creation/skills/html/scripts/template.ts'
import { prepareText } from '../src/creation/skills/shared/updates.ts'
import { officeSkills, suite, skillGroups } from '../src/creation/catalog.ts'

test('套件仅合并目录，四条制作流程都能解析', () => {
  assert.equal(skillGroups(officeSkills).length, 1)
  assert.deepEqual(
    suite.skills.slice(1),
    officeSkills.map((s) => s.id),
  )
  assert.equal(Object.keys(skillGroups(officeSkills)[0].workflows).length, 4)
})
test('四份 Word 原件可以解析并保留版心、页眉和插图', async () => {
  assert.equal(documents.templates.length, 4)
  for (const item of documents.templates) {
    const file = await wordFile(await readFile('src/creation/skills/word/' + item.file))
    assert.ok(file.slots.length > 1)
    assert.ok(await file.zip.file('word/styles.xml')?.async('string'))
    assert.ok(
      await file.zip
        .file('[Content_Types].xml')
        ?.async('string')
        .then((x) => x.includes('template.main')),
    )
  }
  const v = prepareText('{"title":"一","updates":[{"id":1,"text":"甲"}]}')
  const v2 = prepareText('{"title":"二","updates":[{"id":2,"text":"乙"}]}', v)
  assert.deepEqual(
    JSON.parse(v2).updates.map((u: { text: string }) => u.text),
    ['甲', '乙'],
  )
})
test('工作表按单元格补丁追改，拒绝公式覆盖、越界和对象，未改公式仍在', async () => {
  const template = { kind: 'excel', id: 'budget', name: '预算', pages: 1, mode: 'fill' } as const
  const src = await workbook(await sheets.preview(template))
  const payload = (id: string, value: unknown) =>
    JSON.stringify({ title: '表格', updates: [{ id, value }] })
  const initial = payload('预算!B2', 120)
  const next = prepareCells(payload('预算!A2', '=1+2'), initial)
  const actual = await workbook(await renderOffice('excel', next, template))
  for (const name of ['xl/workbook.xml', 'xl/worksheets/sheet1.xml']) {
    assert.equal(actual.zip.file(name)!.date.valueOf(), src.zip.file(name)!.date.valueOf())
  }
  const find = (address: string) => actual.slots.find((s) => s.address === address)!
  assert.equal(find('B2').text, '120')
  assert.equal(find('A2').text, '=1+2')
  assert.equal(find('A2').formula, undefined)
  assert.equal(find('B8').formula, 'SUM(B2:B7)')
  assert.equal(find('C8').formula, src.slots.find((s) => s.address === 'C8')!.formula)
  for (const address of ['预算!B8', '预算!B909'])
    await assert.rejects(renderOffice('excel', payload(address, 1), template), /非公式/)
  assert.throws(() => prepareCells(payload('预算!B2', { formula: 'SUM(A1)' })))
  assert.doesNotMatch(await sheets.instructions({ ...template, mode: 'style' }), /项目 1|预算!/)
  assert.ok((await renderOffice('excel', 'a|b\n1|2', { ...template, mode: 'style' })).length)
})
test('HTML 导入保留静态排版，文字转义，脚本与远程资源在预览前拦截', () => {
  const bytes = (s: string) => new TextEncoder().encode(s)
  const source = webFile(
    bytes(
      '<html><style>h1{color:#113355}</style><body><main><section><h1>项目</h1></section><section><p style="color: red">保留</p></section></main></body></html>',
    ),
  )
  assert.equal(source.pages, 2)
  const html = new TextDecoder().decode(
    source.serialize('{"title":"交接","updates":[{"id":1,"text":"<script>注入</script>"}]}'),
  )
  assert.match(html, /h1\{color:#113355\}/)
  assert.match(html, /&lt;script&gt;/)
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /保留/)
  assert.throws(() => source.serialize('{"title":"错误","updates":[{"id":3,"text":"越界"}]}'))
  for (const part of [
    '<script>alert(1)</script>',
    '<img src="x">',
    '<a href="https://example.org">链接</a>',
    '<div onclick="alert()">点击</div>',
    '<style>@import "test";</style>',
    '<p style="background:u/**/rl(test)">内容</p>',
    '<style>:host{position:fixed}</style>',
  ])
    assert.throws(() => webFile(bytes('<h1>正文</h1>' + part)))
  const pages = webFile(generate('# 标题\n一段材料\n## 结论\n- 后续行动'))
  assert.equal(pages.pages, 2)
  assert.equal(webFile(pages.serialize()).pages, 2)
})

test('A11 本机 Excel 受限出表保留表头，只写按顺序授权的前 N 行', async () => {
  const { render, verifyTable } = await import('../src/creation/skills/excel/scripts/author.ts')
  const original = '| 项目 | 人数 |\n|---|---|\n|青禾|120|\n|竹林|30|\n|海风|12|'
  const narrower = await render(original, {}, 1)
  await verifyTable(original, narrower, 1)
  const independent = new Excel.Workbook()
  await independent.xlsx.load(Uint8Array.from(narrower).buffer)
  const rows = independent.worksheets[0]
  assert.equal(rows.rowCount, 2)
  assert.equal(rows.getCell('A1').value, '项目')
  assert.equal(rows.getCell('B2').value, 120)
  assert.equal(rows.getCell('A3').value, null)
  const general = await render(original)
  await verifyTable(original, general)
  await assert.rejects(verifyTable(original, general, 1), /原值|不匹配/)
  await assert.rejects(render(original, {}, 0), /行范围/)
})

test('A32 同名工作表位置先拒绝歧义，明确工作表与地址只修改一个精确目标', async () => {
  const template=new Excel.Workbook()
  for (const sheet of ['一月 计划','备份']) {
    template.addWorksheet(sheet).addRows([['项目','人数'],['青禾',120],['合计',{formula:'SUM(B2:B2)',result:120}]])
  }
  const original=new Uint8Array(await template.xlsx.writeBuffer())
  const vague=explicitNumberChange('把刚才的B2从120改成121，其他不变')!
  await assert.rejects(freezeNumberChange(original,vague),/多个匹配/)
  const request=explicitNumberChange("把刚才的'一月 计划'!B2从120改成121，其他不变")
  assert.ok(request)
  const fixed=await freezeNumberChange(original,request)
  assert.equal(fixed.label,'一月 计划!B2')
})
