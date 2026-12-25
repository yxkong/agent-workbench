import { createCatalog, type Registry, type Skill } from '../core/runtime.ts'
import { installed } from './skills/index.ts'

export type FileKind = keyof typeof installed
export type Template = {
  kind: FileKind
  id: string
  name: string
  pages: number
  mode: 'fill' | 'style'
}
export type TemplateLibrary = {
  importFile: (file: File) => Promise<Template>
  list: () => Promise<Template[]>
  preferred: () => Promise<Template | undefined>
  prefer: (selection?: Template) => Promise<void>
  remove: (item: Template) => Promise<void>
  preview: (item: Template) => Promise<Uint8Array>
  instructions: (item: Template) => Promise<string>
}
export type PageView = { show: (index: number) => Promise<void>; close: () => void }
type DocumentSkill = {
  workflow: Skill
  extension: string
  icon: 'Presentation' | 'FileText' | 'FileSpreadsheet' | 'PanelsTopLeft'
  templates?: () => Promise<TemplateLibrary>
  templateFormats?: readonly string[]
  acceptsReply?: (text: string, prompt: string) => boolean
  placeholder: string
  description: string
  consultation?: string
  instructions: string
  guidance?: (prompt: string) => string
  stepInstructions?: string
  matches?: (prompt: string) => boolean
  recover?: (text: string, prompt: string) => string | undefined
  prepare?: (
    text: string,
    prompt: string,
    previous?: string,
    template?: Template,
  ) => string | Promise<string>
  render: (body: string, signal: AbortSignal, template?: Template) => Promise<Uint8Array>
  describe?: (text: string, template?: Template) => { title?: string; pages: number; preview?: string }
  openPreview?: (host: HTMLElement, bytes: Uint8Array, signal: AbortSignal) => Promise<PageView>
}
export const documents: Record<FileKind, DocumentSkill> = installed
export const fileKinds = Object.keys(installed) as FileKind[]
export const extension = Object.fromEntries(fileKinds.map((k) => [k, documents[k].extension])) as Record<
  FileKind,
  string
>
export const fileSteps = Object.fromEntries(
  fileKinds.map((k) => [k, documents[k].workflow.workflows.make.title]),
) as Record<FileKind, string>
export const officeSkills = fileKinds.map((k) => documents[k].workflow)
export type FileResult = { kind: FileKind; text: string; bytes: Uint8Array }
export type FileInput = { text: string; prompt: string; previous?: string; template?: Template }
export const officeActions: Registry = Object.fromEntries(
  fileKinds.map((kind) => {
    const skill = documents[kind]
    return [
      'office.' + kind,
      {
        input: 'reply',
        output: 'document',
        requiredChecks: [kind === 'html' ? 'office.html-structure' : 'office.archive-read'],
        async verify(_, output) {
          const { bytes } = output as FileResult
          if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw Error('未收到文件内容。')
          if (kind === 'html') {
            const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
            const ok = /<html[\s>]/i.test(html) && /<body[\s>]/i.test(html) && /<\/html>/i.test(html)
            return [
              {
                id: 'office.html-structure', name: '网页结构',
                status: ok ? 'passed' : 'failed',
                evidence: ok ? '可读的 HTML 文档' : '缺少完整的 HTML 结构',
              },
            ]
          }
          const part = {
            ppt: 'ppt/presentation.xml',
            word: 'word/document.xml',
            excel: 'xl/workbook.xml',
          }[kind]
          const { default: Zip } = await import('jszip')
          const zip = await Zip.loadAsync(bytes)
          const ok =
            !!zip.file('[Content_Types].xml') && !!(await zip.file(part)?.async('string'))?.trim()
          return [
            {
              id: 'office.archive-read', name: '文件回读',
              status: ok ? 'passed' : 'failed',
              evidence: ok ? '已读到 ' + part : '文件缺少内容类型或 ' + part,
            },
          ]
        },
        async execute(value: unknown, signal: AbortSignal): Promise<FileResult> {
          signal.throwIfAborted()
          const input = typeof value === 'string' ? { text: value, prompt: '' } : (value as FileInput)
          if (typeof input?.text !== 'string') throw Error('请提供文件正文')
          if (input.template && (input.template.kind !== kind || !skill.templates))
            throw Error('模板与文件类型不一致。')
          const text =
            (await skill.prepare?.(input.text, input.prompt, input.previous, input.template)) ??
            input.text
          const bytes = await skill.render(text, signal, input.template)
          signal.throwIfAborted()
          return { kind, text, bytes }
        },
      },
    ]
  }),
)
const library = createCatalog(officeSkills, officeActions)
export function makeFile(
  kind: FileKind,
  input: FileInput,
  signal: AbortSignal,
  registry: Registry = officeActions,
) {
  const skill = documents[kind].workflow
  const catalog = registry === officeActions ? library : createCatalog([skill], registry)
  return catalog
    .subflow(skill.id + '/make', [skill.id])
    .run(input, signal, () => {}) as Promise<FileResult>
}
export async function renderOffice(kind: FileKind, text: string, template?: Template) {
  return (await makeFile(kind, { text, prompt: '', template }, new AbortController().signal)).bytes
}
