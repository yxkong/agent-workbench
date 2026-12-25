import type Excel from 'exceljs'

export function buildWorkbook(
  args: {
    title: string
    sheets: {
      name: string
      columns: string[]
      total?: boolean
      rows: (string | number | { formula: string })[][]
    }[]
  },
  excel: typeof Excel,
  author: string,
): Excel.Workbook
export function isScalar(value: unknown): boolean
