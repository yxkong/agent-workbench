import type { ModelManager } from './transport'
import { createContext, useContext } from 'react'
import { readServices, type Services } from './services'

export function loadModels(key: string) {
  const empty: Services = { items: [], defaultId: null }
  try {
    const raw = localStorage.getItem(key)
    return { book: raw === null ? empty : readServices(raw), error: '' }
  } catch {
    return { book: empty, error: '模型配置无法读取，已保留原值。为防止覆盖，暂时不能保存。' }
  }
}
export const ModelsContext = createContext<{
  book: Services
  manager: ModelManager
  manage: (ref?: string | null) => void
  setDefaultModel?: (id: string) => void
} | null>(null)
export function useModels() {
  const ctx = useContext(ModelsContext)
  if (!ctx) throw Error('缺少模型服务上下文')
  return ctx
}
