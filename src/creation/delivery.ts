import { documents, extension, fileKinds, makeFile, type FileKind, type Template } from './office.ts'

import { currentInstruction, guidanceOnly } from '../chat/currentInstruction.ts'

const fence = '\x60\x60\x60'
function applies(kind: FileKind, prompt: string, previous?: string, role?: string) {
  const { matches } = documents[kind]
  return (
    !matches ||
    role === 'office-' + kind ||
    previous?.startsWith(fence + extension[kind]) ||
    matches(prompt)
  )
}
// This is a permission ceiling for ordinary chat, not an intent classifier that
// can execute work. A typed model reply can only narrow the current user request.
export function officeTargets(prompt: string, previous?: FileKind, role?: string, template?: Template): FileKind[] {
  const direct = currentInstruction(prompt)
  if (guidanceOnly(prompt)) return []
  const make = /制作|生成|创建|编制|整理成|导出|交付|做(?:成|[一二两三四五六七八九十0-9]+(?:个|份|张|页)|\s*(?:PPT|Word|Excel|HTML))|写(?:一份|一篇)|套用|\b(?:make|create|generate|export|draft|deliver)\b/iu
  const revise = /改成|改为|只改|修改|替换|更新|调整|润色|优化|美化|补充|继续|\b(?:edit|revise|update)\b/iu
  const requested = fileKinds.filter((kind) => documents[kind].matches?.(direct))
  const configured = fileKinds.find((kind) => role === 'office-' + kind)
  const action = make.test(direct) || (revise.test(direct) && !!(template || previous || configured || requested.length))
  if (!action) return []
  if (template) return requested.length && !requested.includes(template.kind) ? [] : [template.kind]
  if (requested.length) return requested.length === 1 ? requested : []
  if (previous && revise.test(direct)) return [previous]
  if (configured) return [configured]
  return /文件|新版|\b(?:editable file|document|spreadsheet|presentation)\b/iu.test(direct) ? [...fileKinds] : []
}
export function officeGuidance(prompt: string, previous?: FileKind, role?: string) {
  if (!guidanceOnly(prompt)) return ''
  const text = currentInstruction(prompt)
  const formats = fileKinds.filter((kind) => documents[kind].matches?.(text))
  const selected = formats.length ? formats : fileKinds.filter((kind) => kind === previous || role === 'office-' + kind)
  if (!selected.length) return ''
  return '本轮只提供建议，不制作、上传或另存。相关能力：' +
    selected.map((kind) => {
      const skill = documents[kind]
      return skill.workflow.title + '：' + (skill.consultation ?? skill.description)
    }).join('；')
}
export function needsOfficeSaveReceipt(prompt: string) {
  const direct = currentInstruction(prompt)
  const noSave = /(?:不要|别|不用|不必|禁止|不需要|暂不)\s*(?:保存|另存|落盘)|\b(?:do not|don't)\s+save\b/iu
  return !noSave.test(direct) && /(?:保存|另存|落盘)|\bsave\b/iu.test(direct)
}
export function deliveryInstructions(prompt: string, previous?: string, role?: string, allowed?: readonly FileKind[]) {
  if (allowed?.length === 0) return ''
  const formats = allowed ?? fileKinds
  return [
    '你可以在此会话中交付真实可编辑文件。仅当用户请求制作、导出或修改文件时，将完整正文作为整条回复，放入一个 Markdown 代码围栏。围栏语言为 ' +
      formats.map((k) => extension[k]).join('、') +
      '，结尾必须闭合。无需脚本或下载链接。普通讨论和澄清直接回答。',
    ...formats
      .filter((k) => allowed || applies(k, prompt, previous, role))
      .map(
        (k) => extension[k] + '：' + documents[k].instructions + (documents[k].guidance?.(prompt) ?? ''),
      ),
    '严格保留用户提供的数字和名称，不编造日期、动机和业务事实。修改时返回完整新版本，保留未要求更改的内容。文件由工作台生成，禁止声称已写到磁盘。',
  ].join('\n')
}
export function delivery(text: string) {
  const match = text.trim().match(/^\x60{3}([a-z0-9]+)[ \t]*\r?\n([\s\S]+?)\r?\n\x60{3}$/i)
  if (!match || match[2].includes(fence)) return
  const kind = fileKinds.find((k) => extension[k] === match[1].toLowerCase())
  if (kind) return { kind, text: match[2].trim() }
}
export function fileContext(kind: FileKind, text: string) {
  return fence + extension[kind] + '\n' + text + '\n' + fence
}
function identify(text: string, prompt: string, previous?: string, role?: string, allowed?: readonly FileKind[]) {
  const wrapped = delivery(text)
  if (wrapped)
    return (allowed && !allowed.includes(wrapped.kind)) ||
      documents[wrapped.kind].acceptsReply?.(wrapped.text, prompt) === false ? undefined : wrapped
  for (const kind of allowed ?? fileKinds) {
    if (!allowed && !applies(kind, prompt, previous, role)) continue
    const raw = documents[kind].recover?.(text, prompt)
    if (raw) return { kind, text: raw }
  }
}
export async function prepareDelivery(
  value: unknown,
  signal: AbortSignal,
  prompt = '',
  previousReply?: string,
  role?: string,
  template?: Template,
  allowed?: readonly FileKind[],
) {
  signal.throwIfAborted()
  if (
    value &&
    typeof value === 'object' &&
    'kind' in value &&
    'bytes' in value &&
    'text' in value &&
    typeof value.kind === 'string' &&
    Object.hasOwn(documents, value.kind) &&
    (!allowed || allowed.includes(value.kind as FileKind)) &&
    typeof value.text === 'string' &&
    value.bytes instanceof Uint8Array
  ) {
    return { reply: value.text, file: value.kind as FileKind, fileBytes: value.bytes }
  }
  if (typeof value !== 'string' || !value.trim()) throw Error('没有有效回复')
  const request =
    template?.mode === 'fill' && (!allowed || allowed.includes(template.kind)) && /^(?:\x60{3}json\s*)?\{[\s\S]*"updates"\s*:/.test(value.trim())
      ? { kind: template.kind, text: value }
      : identify(value, prompt, previousReply, template ? 'office-' + template.kind : role, allowed)
  if (!request) return { reply: value }
  const previous = previousReply ? delivery(previousReply) : undefined
  try {
    const file = await makeFile(
      request.kind,
      {
        text: request.text,
        prompt,
        template,
        previous: previous?.kind === request.kind ? previous.text : undefined,
      },
      signal,
    )
    signal.throwIfAborted()
    return { reply: file.text, file: file.kind, fileBytes: file.bytes }
  } catch (e) {
    signal.throwIfAborted()
    return {
      reply: request.text || value,
      fileError: '文件制作失败，已保留正文。' + (e instanceof Error ? e.message : '请修改内容后重试。'),
    }
  }
}
