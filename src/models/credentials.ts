import { invoke } from '@tauri-apps/api/core'
import { vaultRef } from './transport.ts'
import { readServices, connections, newService, type Connection, type Services } from './services.ts'

type Store = (command: string, args: Record<string, unknown>) => Promise<void>

// Write a new generation first. Retire the old reference only after the catalog is durable.
export async function commitCredentials(
  previous: Connection | undefined,
  connection: Connection | undefined,
  key: string,
  before: Services,
  next: Services,
  save: (book: Services) => void,
  call: Store = invoke,
) {
  const scope = (c: Connection) => ({ baseUrl: c.baseUrl, ...vaultRef(c) })
  const remove = (c: Connection) => call('remove_model_key', scope(c))
  const fresh =
    connection?.credentialId && connection.credentialId !== previous?.credentialId
      ? connection
      : undefined
  if (fresh) await call('store_model_key', { ...scope(fresh), key })
  let published = false
  try {
    save(next)
    published = true
    if (previous?.credentialId && previous.credentialId !== connection?.credentialId)
      await remove(previous)
  } catch (e) {
    if (published) {
      try {
        save(before)
      } catch {
        throw Error('凭据清理和目录回滚均未完成，请重新打开模型服务核对。')
      }
    }
    if (fresh) {
      try {
        await remove(fresh)
      } catch {
        throw Error('保存失败，新凭据未能清除，请检查系统凭据库。')
      }
    }
    throw e
  }
}

export async function importArchive(
  book: Services,
  passphrase: string,
  save: (next: Services) => void,
  read = () =>
    invoke<{ connections: Connection[]; defaultId: string | null; version: number } | null>(
      'import_connections',
      { passphrase },
    ),
  cleanup: Store = invoke,
) {
  const source = await read()
  if (!source) return
  try {
    const imported = readServices(JSON.stringify(source))
    const list = connections(book)
    let preferred = book.defaultId
    let first = ''
    for (const c of connections(imported)) {
      let suffix = 1
      const name = c.name
      while (list.some((existing) => existing.name === c.name)) {
        const tail = ' (' + ++suffix + ')'
        c.name = name.slice(0, 40 - tail.length).replace(/[\uD800-\uDBFF]$/, '') + tail
      }
      for (const model of c.models) {
        const id = newService().id
        if (!first) first = id
        if (!book.items.length && model.id === imported.defaultId) preferred = id
        model.id = id
      }
      list.push(c)
    }
    const next = readServices(JSON.stringify({ version: 2, connections: list, defaultId: preferred }))
    save(next)
    return { first, next, count: source.connections.length }
  } catch (error) {
    let failed = false
    for (const c of source.connections)
      if (c.credentialId) {
        try {
          await cleanup('remove_model_key', { baseUrl: c.baseUrl, ...vaultRef(c) })
        } catch {
          failed = true
        }
      }
    if (failed) throw Error('导入失败，部分新凭据未能清除，请检查系统凭据库。')
    throw error
  }
}
