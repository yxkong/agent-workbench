// Workbench capability rollout uses a new product-scoped key. Never write
// legacy v2 records after v3 activation; the old key remains available for rollback.
export function isolateEngineHistory(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  product: string,
  verify: (raw: string) => void,
) {
  const source = product + '.chats.v2'
  const destination = product + '.chats.v3'
  const old = storage.getItem(source)
  const next = storage.getItem(destination)
  if (next !== null) {
    verify(next)
    return { key: destination, raw: next }
  }
  if (old === null) return { key: destination, raw: null }
  verify(old)
  if (storage.getItem(source) !== old || storage.getItem(destination) !== null)
    throw Error('聊天记录在迁移检查中发生变化，未迁移')
  storage.setItem(destination, old)
  const actual = storage.getItem(destination)
  if (actual !== old) throw Error('新版聊天副本未确认，原记录保持不变')
  verify(actual)
  return { key: destination, raw: actual }
}
