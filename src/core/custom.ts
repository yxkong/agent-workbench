import {validateSequence} from './sequence.ts'
import { parseForm } from './forms.ts'
import { isModelRef, type Agent } from './runtime.ts'

export function isAgent(value: unknown): value is Agent {
  if (!value || typeof value !== 'object') return false
  const row = value as Agent
  if ('steps' in row && row.steps!==undefined) {
    try { if(!Array.isArray(row.steps)) return false; validateSequence(row) }catch {return false}
  }
  if ('form' in row && row.form !== undefined)
    try {
      parseForm(row.form)
    } catch {
      return false
    }
  return (
    typeof row.id === 'string' &&
    /^[a-z][a-z0-9-]*$/.test(row.id) &&
    typeof row.name === 'string' &&
    !!row.name.trim() &&
    row.name.length <= 32 &&
    typeof row.description === 'string' &&
    row.description.length <= 100 &&
    typeof row.instructions === 'string' &&
    !!row.instructions.trim() &&
    row.instructions.length <= 2000 &&
    Array.isArray(row.skills) &&
    row.skills.length > 0 &&
    row.skills.every((id) => typeof id === 'string' && /^[a-z][a-z0-9-]*$/.test(id)) &&
    new Set(row.skills).size === row.skills.length &&
    typeof row.workflow === 'string' &&
    /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(row.workflow) &&
    (row.model === null || isModelRef(row.model))
  )
}
export function isCustom(a: unknown): a is Agent {
  return isAgent(a) && /^local-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(a.id)
}
export function parseCustom(data: string): Agent[] {
  const rows: unknown = JSON.parse(data)
  if (
    !Array.isArray(rows) ||
    !rows.every(isCustom) ||
    new Set(rows.map((row) => row.id)).size !== rows.length
  )
    throw Error('自建智能体数据异常')
  return rows
}
