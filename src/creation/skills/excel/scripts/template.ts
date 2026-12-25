import type { Template, TemplateLibrary } from '../../../office.ts'
import { templateFormats, type NumberChange } from '../index.ts'
import { createLibrary } from '../../shared/library.ts'
import { readTemplate } from '../../shared/template.mjs'
import { brief, merge, styleBrief, unwrapUpdates } from '../../shared/updates.ts'
import { canvas, validateParts, officeStyle } from '../../shared/office-template.ts'
import { workbookParts, editWorkbook, type CellUpdate } from './template.mjs'
import { buildWorkbook, isScalar } from './generate.mjs'

export async function inspect(bytes: Uint8Array) {
  const file = await readTemplate(bytes, workbookParts)
  if (file.parsed.size > 50) throw Error('最多支持 50 张工作表。')
  if (file.format !== 'xlsx' || !file.slots.some((s) => s.formula == null))
    throw Error('请选择有可填写单元格的 XLSX。')
  await validateParts(file)
  return file
}
const open = async (item: Template) => inspect(await library.preview(item))
export const library: TemplateLibrary = createLibrary({
  kind: 'excel',
  formats: templateFormats,
  builtin: [{ kind: 'excel', id: 'budget', pages: 1, name: '项目预算 · 含自动合计', mode: 'fill' }],
  async original() {
    const Excel = (await import('exceljs')).default
    const book = buildWorkbook(
      {
        title: '项目预算',
        sheets: [
          {
            name: '预算',
            columns: ['支出项目', '预算（元）', '实际（元）', '备注'],
            rows: [
              ...Array.from({ length: 6 }, (_, i) => ['项目 ' + (i + 1), 0, 0, '待填写']),
              ['合计', { formula: 'SUM(B2:B7)' }, { formula: 'SUM(C2:C7)' }, ''],
            ],
            total: true,
          },
        ],
      },
      Excel,
      'Agent Workbench',
    )
    return new Uint8Array(await book.xlsx.writeBuffer())
  },
  count: async (bytes) => (await inspect(bytes)).parsed.size,
  async instructions(item) {
    if (item.mode === 'style') return styleBrief
    return brief(
      'xlsx',
      (await open(item)).slots.filter((s) => s.formula == null).map((s) => [s.id, s.text]),
    )
  },
})
function cells(raw: string): { title: string; updates: CellUpdate[] } {
  const body = JSON.parse(unwrapUpdates(raw))
  if (
    !body ||
    typeof body.title !== 'string' ||
    !body.title.trim() ||
    Object.keys(body).length !== 2 ||
    !Array.isArray(body.updates) ||
    !body.updates.length ||
    body.updates.length > 1500 ||
    body.updates.some(
      (u: CellUpdate) =>
        !u || typeof u.id !== 'string' || !u.id || !isScalar(u.value) || Object.keys(u).length !== 2,
    ) ||
    new Set(body.updates.map((u: CellUpdate) => u.id)).size !== body.updates.length
  )
    throw Error('请按工作表和单元格编号提供不重复的值。')
  return body
}
export function prepareCells(text: string, previous?: string) {
  return merge(cells(text), previous ? cells(previous) : undefined)
}
export async function fill(item: Template, raw: string) {
  const file = await open(item)
  const { updates } = cells(raw)
  const allowed = new Set(file.slots.filter((s) => s.formula == null).map((s) => s.id))
  for (const u of updates)
    if (!allowed.has(u.id)) throw Error('只能填写已有的非公式单元格，请核对 ' + u.id + '。')
  return editWorkbook(file, updates, 'uint8array')
}

export async function freezeNumberChange(bytes: Uint8Array, change: NumberChange) {
  const Excel = (await import('exceljs')).default
  async function read(value: Uint8Array) {
    const book = new Excel.Workbook()
    await book.xlsx.load(value as unknown as Parameters<typeof book.xlsx.load>[0])
    return book
  }
  const book = await read(bytes)
  const parsed = await inspect(bytes)
  const key = change.label.normalize('NFKC')
  const qualified = /^(?:'(.*?)'|([^!']+))!([A-Z]{1,3}[1-9]\d{0,6})$/iu.exec(key)
  const namedSheet = qualified && (qualified[1]?.replace(/''/g, "'") ?? qualified[2]).normalize('NFKC').toLowerCase()
  const qualifiedAddress = qualified?.[3].toUpperCase()
  const candidates: { sheet: string; address: string }[] = []
  const seen = new Set<string>()
  for (const slot of parsed.slots) {
    if (qualified && slot.sheet?.normalize('NFKC').toLowerCase() !== namedSheet) continue
    const head = !qualified && typeof book.getWorksheet(slot.sheet)?.getCell(slot.address!).value === 'string'
      && String(book.getWorksheet(slot.sheet)!.getCell(slot.address!).value).normalize('NFKC') === key
    const direct = qualified
      ? slot.address === qualifiedAddress
      : /^[A-Z]{1,3}\d+$/iu.test(key) && slot.address === key.toUpperCase()
    if (!head && !direct) continue
    const col = slot.address!.replace(/\d+$/, '')
    const headerRow = Number(slot.address!.slice(col.length))
    for (const cell of parsed.slots) {
      if (!cell.sheet || cell.sheet !== slot.sheet || cell.formula != null || !cell.address ||
        !(direct ? cell.address === slot.address
          : cell.address.replace(/\d+$/, '') === col && Number(cell.address.slice(col.length)) > headerRow))
        continue
      const exact = book.getWorksheet(cell.sheet)?.getCell(cell.address)
      if (exact?.value !== change.from || exact.isMerged || seen.has(cell.id)) continue
      seen.add(cell.id)
      candidates.push({ sheet: cell.sheet, address: cell.address })
      if (candidates.length > 1) throw Error('找到多个匹配单元格。请指出唯一的工作表和单元格；原文件未改。')
    }
  }
  if (candidates.length !== 1) throw Error('未修改原文件。请指出唯一的工作表和单元格，并核对原值。')
  const target = candidates[0]
  function snapshot(workbook: typeof book) {
    return workbook.worksheets.map((sheet) => {
      const rows: unknown[] = []
      sheet.eachRow({ includeEmpty: false }, (row) => {
        row.eachCell({ includeEmpty: true }, (cell) => {
          const focal = sheet.name === target.sheet && cell.address === target.address
          const value = cell.value
          const semantic = value && typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)
            ? { formula: cell.formula }
            : focal ? null : value
          rows.push([cell.address, cell.type, semantic, cell.style])
        })
      })
      return { sheet: sheet.name, merges: sheet.model.merges, rows }
    })
  }
  const baseline = JSON.stringify(snapshot(book))
  const targetResult = (candidate: typeof book) => candidate.getWorksheet(target.sheet)?.getCell(target.address).value
  const label = target.sheet + '!' + target.address
  async function patchOriginal() {
    const patched = await editWorkbook(parsed, [{ id: label, value: change.to }], 'uint8array')
    const verified = await read(patched)
    if (targetResult(verified) !== change.to || JSON.stringify(snapshot(verified)) !== baseline)
      throw Error('原件副本复验不通过，未交付修订版。')
    return patched
  }
  return {
    label,
    async verifyAndApply(candidate: Uint8Array) {
      const rendered = await read(candidate)
      if (targetResult(rendered) !== change.to || JSON.stringify(snapshot(rendered)) !== baseline)
        throw Error('候选工作簿还修改了未获准内容，或目标值不符。未替换原件。')
      return patchOriginal()
    },
    async applyScopedProposal(proposal: string, prior: string) {
      const proposed = cells(proposal)
      const previous = cells(prior)
      if (proposed.updates.length !== 1 || proposed.updates[0].id !== label ||
          proposed.updates[0].value !== change.to)
        throw Error('候选修改了未获准的单元格或目标值不符，未替换原件。')
      return { bytes: await patchOriginal(), text: merge({ ...proposed, title:previous.title }, previous) }
    },
  }
}
export async function styleFor(item: Template) {
  return officeStyle(await open(item))
}
export async function openPreview(host: HTMLElement, bytes: Uint8Array, signal: AbortSignal) {
  const file = await inspect(bytes)
  signal.throwIfAborted()
  const root = canvas(host)
  const sheets = [...file.parsed.keys()]
  function draw(index: number) {
    signal.throwIfAborted()
    const slots = file.slots.filter((s) => s.part === sheets[index])
    const table = document.createElement('table')
    const style = document.createElement('style')
    style.textContent =
      'table{border-collapse:collapse;min-width:100%;font:clamp(12px,2cqw,17px)/1.6 system-ui}caption{padding:1em;text-align:left}td{padding:.55em 1em;white-space:nowrap;border:1px solid #dae6e1}tr:first-child{background:#123c36;color:white}tr:nth-child(even){background:#f0f7f5}small{opacity:.72;margin-right:1em}'
    table.createCaption().textContent =
      (slots[0]?.sheet ?? '空白表') +
      ' · 数据预览，公式在 Excel 打开后重算' +
      (slots.length > 1000 ? ' · 前 1000 个单元格' : '')
    let last = '',
      row: HTMLTableRowElement | undefined
    for (const s of slots.slice(0, 1000)) {
      const n = s.address?.replace(/\D/g, '') ?? ''
      if (!row || last !== n) row = table.insertRow()
      last = n
      const cell = row.insertCell(),
        ref = document.createElement('small')
      ref.textContent = s.address ?? ''
      cell.append(ref, s.formula != null ? '=' + s.formula : s.text)
    }
    root.replaceChildren(style, table)
    host.scrollTo(0, 0)
  }
  draw(0)
  return {
    async show(index: number) {
      draw(index)
    },
    close() {
      root.replaceChildren()
    },
  }
}
