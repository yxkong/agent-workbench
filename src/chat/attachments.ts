import { useEffect, useState } from 'react'
import { documents, fileKinds, type Template, type FileKind } from '../creation/office.ts'

export type Attachment = { name: string; mime: string; data: string }
type FilePart = Attachment & { size: number }
const mb = 1024 * 1024
const types: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
}
const text =
  /^(txt|md|mdx|csv|tsv|jsonl?|log|ya?ml|toml|xml|html?|css|scss|sql|[cm]?[jt]sx?|go|py|rs|c|cc|cpp|h|java|sh|rb|swift|kt|vue|svelte|ini|diff|patch)$/i
const bytes = (parts: FilePart[]) => parts.reduce((n, f) => n + f.size, 0)
async function readFile(file: File): Promise<FilePart> {
  const name = (file.name || '粘贴图片').replace(/[\\/\u0000-\u001f\u007f]/g, '_')
  if (!file.size || file.size > 5 * mb || new TextEncoder().encode(name).length > 512)
    throw Error('请选择不超过 5 MB 的非空文件')
  const ext = name.split('.').pop()!.toLowerCase()
  const mime = file.type || (Object.hasOwn(types, ext) ? types[ext] : '')
  if (Object.values(types).includes(mime)) {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result).split(',')[1])
      reader.onerror = reader.onabort = () => reject(Error('无法读取文件，请重新选择'))
      reader.readAsDataURL(file)
    })
    return { name, mime, data, size: file.size }
  }
  if (!text.test(ext) && !mime.startsWith('text/') && mime !== 'application/json')
    throw Error('支持 PNG、JPEG、WebP、GIF、PDF 和文本文件')
  if (file.size > 128 * 1024) throw Error('文本附件不能超过 128 KB')
  let data = ''
  try {
    data = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  } catch {
    throw Error('请使用 UTF-8 文本文件')
  }
  if (!data || data.includes('\0')) throw Error('无法读取文本内容')
  return { name, mime: 'text/plain', data, size: file.size }
}

// Files stay in memory, scoped to the composing thread and its destination.
type PendingFiles = {
  files: FilePart[]
  error: string
  reading: boolean
  template?: Template
  skipDefault?: boolean
}
const empty: PendingFiles = { files: [], error: '', reading: false }

export function useAttachments(
  key: string,
  live?: ReadonlySet<string>,
  available?:FileKind[],
  suggested?:FileKind,
) {
  const formats=available?.flatMap(k=>documents[k].templateFormats??[])
  const owner=(name:string)=>available?.find(k=>documents[k].templateFormats?.some(ext=>name.toLowerCase().endsWith(ext)))
  const [queues, set] = useState<Map<string, PendingFiles>>(() => new Map())
  // Keep pending files only for live threads with an unchanged destination.
  // Single-context callers discard their queue on selection changes.
  useEffect(() => {
    const removed = [...queues.keys()].filter((k) => k !== key && !live?.has(k))
    if (removed.length)
      set((current) => {
        const next = new Map(current)
        for (const k of removed) next.delete(k)
        return next
      })
  }, [key, live, queues])
  const { files, reading, error, template, skipDefault } = queues.get(key) ?? empty
  const selected=template&&available?.includes(template.kind)?template:undefined
  const kind=selected?.kind??(suggested&&available?.includes(suggested)?suggested:available?.[0])
  const templates=kind?documents[kind].templates:undefined
  const patch = (values: Partial<PendingFiles>) =>
    set((current) => {
      if (values.reading === false && !current.get(key)?.reading) return current
      const draft = { ...(current.get(key) ?? empty), ...values }
      const next = new Map(current)
      if (draft.files.length || draft.reading || draft.error || draft.template || draft.skipDefault)
        next.set(key, draft)
      else next.delete(key)
      return next
    })
  async function add(input: File[]) {
    if (reading || !input.length) return
    patch({ reading: true, error: '' })
    try {
      const originals = input.filter(f=>owner(f.name))
      if (originals.length > 1) throw Error('每次请选择一份模板。')
      const other = input.filter((f) => !originals.includes(f))
      if (files.length + other.length > 6 || other.reduce((n, f) => n + f.size, bytes(files)) > 8 * mb)
        throw Error('每次最多 6 个附件，合计不超过 8 MB')
      const batch = await Promise.all(other.map(readFile))
      const item = originals.length ? await (await documents[owner(originals[0].name)!].templates!()).importFile(originals[0]) : undefined
      patch({ files: [...files, ...batch], ...(item && { template: item }), reading: false })
    } catch (e) {
      patch({ reading: false, error: e instanceof Error ? e.message : '无法读取附件' })
    }
  }
  return {
    templates,kind,available,
    formats,
    showTemplates: (prompt: string) =>
      fileKinds.some((k) => documents[k].templates && documents[k].matches?.(prompt)),
    template: selected,
    skipDefault,
    resetTemplate:()=>patch({template:undefined,skipDefault:false,error:''}),
    chooseTemplate: (item?: Template) => patch({ template: item, skipDefault: !item, error: '' }),
    files,
    reading,
    error,
    add,
    remove: (i: number) => patch({ files: files.filter((_, n) => n !== i), error: '' }),
    clear: () => patch({ files: [], error: '', template: undefined, skipDefault: false }),
    hasDraft: (id: string) => {
      const q = queues.get(id)
      return !!(q && (q.files.length || q.reading || q.template || q.error))
    },
    payload: files.length ? files.map(({ name, mime, data }) => ({ name, mime, data })) : undefined,
    prompt: (text: string) => text.trim() || (files.length ? '请分析所附内容。' : ''),
  }
}
export type DraftFiles = ReturnType<typeof useAttachments>
