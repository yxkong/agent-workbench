import type { OfficeTemplate } from '../../shared/template.mjs'
export function workbookParts(...args: unknown[]): Promise<unknown>
export type CellUpdate = { id: string; value: number | string | boolean }
export function editWorkbook(
  file: OfficeTemplate,
  updates: CellUpdate[],
  type: 'uint8array',
): Promise<Uint8Array>
