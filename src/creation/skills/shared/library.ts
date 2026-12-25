import { createStore, del, get, set, setMany, getMany, keys } from 'idb-keyval'
import type { Template, TemplateLibrary, FileKind } from '../../office.ts'

export function bundledFile(
  catalog: { templates: { id: string; file: string }[] },
  bundled: Record<string, () => Promise<string>>,
) {
  return async (item: Template) => {
    const preset = catalog.templates.find((t) => t.id === item.id)
    if (!preset) throw Error('未找到内置模板')
    const data = await bundled['../' + preset.file]()
    if (!data?.startsWith('data:')) throw Error('未找到内置模板')
    return Uint8Array.from(atob(data.split(',')[1]), (c) => c.charCodeAt(0))
  }
}
export function createLibrary({
  kind,
  formats,
  builtin,
  original,
  count,
  instructions,
}: {
  kind: FileKind
  formats: readonly string[]
  builtin: Template[]
  original: (item: Template) => Promise<Uint8Array>
  count: (bytes: Uint8Array) => Promise<number>
  instructions: TemplateLibrary['instructions']
}): TemplateLibrary {
  let db: ReturnType<typeof createStore> | undefined
  const store = () => (db ??= createStore('workbench-' + kind, 'templates'))
  const row = (id: string) => 'item-' + id
  // Only the user's selection resolves an original. Never resolve model-supplied filenames or URLs.
  async function bytesFor(item: Template) {
    if (item.kind !== kind) throw Error('请使用对应格式的模板。')
    if (builtin.some((t) => t.id === item.id)) return original(item)
    const bytes = await get<Uint8Array>('bytes-' + item.id, store())
    if (!bytes) throw Error('本机缺少模板原件，请重新导入。')
    return bytes
  }
  const library: TemplateLibrary = {
    async importFile(file) {
      if (
        !formats.some((ext) => file.name.toLowerCase().endsWith(ext)) ||
        !file.size ||
        file.size > 24 * 1024 * 1024
      )
        throw Error('请选择 24 MB 以内的 ' + formats.join(' 或 ') + ' 文件。')
      const bytes = new Uint8Array(await file.arrayBuffer())
      const pages = await count(bytes)
      const item: Template = {
        kind,
        id: crypto.randomUUID(),
        name: file.name,
        pages,
        mode: 'fill',
      }
      await setMany(
        [
          [row(item.id), item],
          ['bytes-' + item.id, bytes],
        ],
        store(),
      )
      return item
    },
    async list() {
      const ids = (await keys<string>(store())).filter((k) => k.startsWith('item-'))
      const items = (await getMany<Template>(ids, store())).filter((item): item is Template => !!item)
      return [...items, ...builtin]
    },
    preferred: () => get('preferred', store()),
    prefer: (item) => (item ? set('preferred', item, store()) : del('preferred', store())),
    async remove(item) {
      if ((await library.preferred())?.id === item.id) await library.prefer()
      // Removing a listing must not break the user's existing files.
      await del(row(item.id), store())
    },
    preview: bytesFor,
    instructions,
  }
  return library
}
