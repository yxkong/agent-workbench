import Excel from 'exceljs'
import { lines } from '../../shared/text.ts'
import { buildWorkbook } from './generate.mjs'

function parseTable(text: string, maxRows?: number) {
  if (maxRows !== undefined && (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 5000))
    throw Error('表格行范围无效。')
  const body = lines(text)

  const rows = body
    .filter((s) => s.includes('|') || s.includes('\t'))
    .map((s) =>
      s
        .replace(/^\||\|$/g, '')
        .split(s.includes('\t') ? '\t' : '|')
        .map((c) => c.trim()),
    )
    .filter((r) => !r.every((c) => /^:?-+:?$/.test(c)))
  if (rows.length < 2 || rows[0].length > 60 || rows.some((r) => r.length !== rows[0].length))
    throw Error('需要表头和至少一行数据，各行列数须相同，最多 60 列。')
  const values = rows
    .slice(1, maxRows === undefined ? undefined : 1 + maxRows)
    .map((row) => row.map((c) => (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(c) && c.length < 15 ? Number(c) : c)))
  return { columns: rows[0], rows: values }
}

export async function render(text: string, style: object = {}, maxRows?: number) {
  const table = parseTable(text, maxRows)
  const book = buildWorkbook(
    { ...style, title: '数据', sheets: [{ name: '数据', ...table }] },
    Excel,
    'Agent Workbench',
  )
  return new Uint8Array(await book.xlsx.writeBuffer())
}

async function readTable(bytes: Uint8Array) {
  const copy = new Excel.Workbook()
  await copy.xlsx.load(new Uint8Array(bytes).buffer)
  const sheet = copy.getWorksheet('数据')
  if (!sheet || copy.worksheets.length !== 1) throw Error('无法读回单表工作簿。')
  return sheet
}

// Validate the bytes to be delivered, not a caller-authored report or filename.
export async function verifyTable(text: string, bytes: Uint8Array, maxRows?: number) {
  const { columns, rows } = parseTable(text, maxRows)
  const sheet = await readTable(bytes)
  const expected = [columns, ...rows]
  if (
    sheet.rowCount !== expected.length ||
    sheet.columnCount !== columns.length ||
    expected.some((row, r) => row.some((cell, c) => sheet.getCell(r + 1, c + 1).value !== cell))
  )
    throw Error('工作簿回读不匹配：检查表头、行列、用量及编码原值。')
}

export async function previewTable(bytes: Uint8Array) {
  const sheet = await readTable(bytes)
  const table: string[][] = []
  sheet.eachRow((row) =>
    table.push(Array.from({ length: sheet.columnCount }, (_, i) => row.getCell(i + 1).text)),
  )
  return table
}
