import { Channel, invoke, isTauri } from '@tauri-apps/api/core'
import {
  activeServices,
  type Connection,
  cleanService,
  currentKey,
  hasKey,
  resolveService,
  type Effort,
  type Service,
  type Services,
} from './services.ts'
import type { Registry } from '../core/runtime.ts'
import type { Entry, Engine } from '../chat/state.ts'
import type { ProjectBinding } from '../project/modes.ts'
import { deliver } from '../chat/execute.ts'
import { runWorkbenchTurn, type Operation } from '../core/workbenchTurn.ts'

export type Delta = { kind: 'summary' | 'text'; value: string } | { kind: 'thinking' }
export type ToolCall = {
  id: string
  args: Extract<
    import('@earendil-works/pi-ai').AssistantMessage['content'][number],
    { type: 'toolCall' }
  >['arguments']
}
export type ModelReply = string | ToolCall | { calls: ToolCall[] }
export type Exchange = { call: ToolCall; result: string }
type HostEvent =
  | Delta
  | { kind: 'usage'; value: import('../chat/usage.ts').Reading }
  | { kind: 'tool'; value: { ticket: string; call: ToolCall } }
export type TextTask = {
  onRequest?: () => void
  steering?: { pending: () => boolean; take: () => string | undefined }
  evidence?: true
  attachments?: import('../chat/attachments.ts').Attachment[]
  onTool?: (call: ToolCall) => Promise<string>
  onUsage?: (usage: import('../chat/usage.ts').Reading) => void
  trace?: Exchange[]
  onDelta?: (delta: Delta) => void
  project?: ProjectBinding
  nativeConversation?: {
    threadId: string
    turnId: string
    ephemeral?: boolean
    forkFrom?: { conversationId: string; turnId: string }
  }
  effort?: Effort
  prompt: string
  instructions: string
  history?: Entry[]
  engine?: Engine
}
export type Input = TextTask & { service: Service }
export type ExcelReviewReference = { sourceId: string; threadId: string; taskId: string; artifactId: string; sha256: string }

async function call<T = string>(
  command: 'model_speech' | 'model_text' | 'test_model' | 'list_models',
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  if (!isTauri()) throw Error('请在桌面应用内调用模型，网页仅供界面预览')
  signal.throwIfAborted()
  const id = crypto.randomUUID()
  function stop() {
    void invoke('stop_model', { id }).catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    const text = await invoke<T>(command, { id, ...args })
    signal.throwIfAborted()
    if (
      command === 'model_text' &&
      typeof text === 'object' &&
      text &&
      (('args' in text && 'id' in text) || ('calls' in text && Array.isArray(text.calls)))
    )
      return text
    if (
      command !== 'list_models' &&
      command !== 'model_speech' &&
      (typeof text !== 'string' || !text.trim())
    )
      throw Error('服务没有返回文本')
    return text
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
export function vaultRef(c: Pick<Connection, 'id' | 'protocol' | 'credentialId'>) {
  return c.credentialId ? { vault: { id: c.credentialId, connection: c.id, auth: c.protocol } } : {}
}
function route(service: Service, key = currentKey(service)) {
  const { id, baseUrl, protocol, model, needsKey, effort } = cleanService(service)
  return {
    id,
    baseUrl,
    protocol,
    model,
    needsKey,
    ...(effort ? { effort } : {}),
    apiKey: service.managed ? '' : key,
    ...(service.managed ? { managed: service.managed } : {}),
    ...(!key && !service.managed
      ? vaultRef({
          id: service.connection ?? id,
          protocol: service.auth ?? protocol,
          credentialId: service.credentialId,
        })
      : {}),
  }
}
export function synthesizeVoice(
  query: {
    revision: string
    modelRef: string
    text: string
    voice: string
    rate: number
    session: string
  },
  signal: AbortSignal,
) {
  return call<{ audio: string; requestId?: string }>('model_speech', { query }, signal)
}
export function listModels(c: Connection, apiKey: string, signal: AbortSignal) {
  const { baseUrl, protocol } = c
  return call<{ models: string[]; partial: boolean }>(
    'list_models',
    { connection: { baseUrl, protocol, apiKey, ...(!apiKey ? vaultRef(c) : {}) } },
    signal,
  )
}
export function testModel(service: Service, key: string, signal: AbortSignal) {
  if (service.needsKey && !key && !service.credentialId) throw Error('请在模型服务中补填本次密钥')
  return call(
    'test_model',
    { target: route(service, key), delivery: service.delivery ?? 'auto' },
    signal,
  )
}

// One native snapshot per saved catalog. No executor receives this directory or its credentials.
let pending = Promise.resolve()
export class ModelManager {
  #version?: Promise<string>
  readonly book: Services
  constructor(book: Services) {
    this.book = book
  }
  resolve(ref: string | null) {
    return resolveService(this.book, ref)
  }
  publish() {
    if (!isTauri()) return Promise.reject(Error('请在桌面应用内调用模型，网页仅供界面预览'))
    if (!this.#version) {
      const targets = activeServices(this.book).map((s) => route(s))
      const version = pending.then(() => invoke<string>('register_models', { targets }))
      pending = version.then(
        () => {},
        () => {},
      )
      this.#version = version
    }
    return this.#version
  }
  async verifyExcelOriginal(
    modelRef: string, original: ExcelReviewReference, allowModel: boolean, requestKey: string, signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    const service = this.resolve(modelRef)
    if (!allowModel || !service || service.managed)
      throw Error('请先确认本轮模型和允许发送的核验范围。')
    const frozen = { ...original }
    const revision = await this.publish()
    const name = 'workbench_skill'
    const ref = frozen.artifactId
    const target = 'office.excel.verify-original'
    let receipt: Operation | undefined
    const decision = await runWorkbenchTurn({
      signal,
      current: () => !signal.aborted,
      async select(_, stopping) {
        const reply = await call<ModelReply>('model_text', {
          progress: new Channel<HostEvent>(() => {}),
          query: {
            revision, modelRef: service.id, executor: 'workbench', effort: 'auto',
            prompt: '', instructions: '', history: [],
            excelReview: { original: frozen, allowModel, clientRequestId: requestKey },
          },
        }, stopping)
        if (typeof reply === 'string') return { kind: 'text', text: reply }
        if ('calls' in reply) throw Error('原件核验不能执行多工具批次。')
        return { kind: 'call', call: { id: reply.id, name, args: reply.args } }
      },
      async admit(frame) {
        if (frame.name !== name || !/^[0-9a-f-]{36}$/u.test(frame.id)) return
        return {
          validate: (args) => Object.keys(args).length === 3 && args.actionId === target &&
            Array.isArray(args.inputRefs) && args.inputRefs.length === 1 && args.inputRefs[0] === ref &&
            !!args.parameters && typeof args.parameters === 'object' && !Array.isArray(args.parameters) &&
            Object.keys(args.parameters).length === 0,
          definition: {
            name, label: '核验原版工作簿', description: '用宿主一次性许可核验同一版本；不改写或重新制作',
            parameters: {
              type: 'object', additionalProperties: false, required: ['actionId', 'inputRefs', 'parameters'],
              properties: { actionId: { type: 'string', enum: [target] },
                inputRefs: { type: 'array', minItems: 1, maxItems: 1, items: { type: 'string', enum: [ref] } },
                parameters: { type: 'object', additionalProperties: false, properties: {} } },
            },
            async execute(id, _args, stepSignal) {
              const stopping = stepSignal ?? signal
              stopping.throwIfAborted()
              const result = await invoke<{ ok: boolean; value?: { report: string }; message?: string }>('task_request', {
                request: { version: 1, operation: 'applyExcelReview', input: id },
              })
              stopping.throwIfAborted()
              if (!result.ok || typeof result.value?.report !== 'string') throw Error('宿主未确认核验，请回查原任务。')
              receipt = { id, text: result.value.report }
              return { content: [{ type: 'text', text: result.value.report }], details: {} }
            },
          },
        }
      },
      async operation(id) { return receipt?.id === id ? receipt : undefined },
      async decide({ operation, toolError }) {
        return operation && !toolError
          ? { kind: 'done', text: operation.text }
          : { kind: 'blocked', reason: '没有经过宿主校验的原件回执，未重新发起任务。' }
      },
    })
    if (decision.kind !== 'done') throw Error(decision.kind === 'blocked' ? decision.reason : '还缺少核验依据。')
    return decision.text
  }
  async run(ref: string, task: TextTask, signal: AbortSignal) {
    signal.throwIfAborted()
    const service = this.resolve(ref)
    if (!service) throw Error('未找到指定模型，请重新选择')
    if (service.needsKey && !hasKey(service)) throw Error('请在模型服务中补填本次密钥')
    if (!task.prompt.trim() || task.prompt.length > 8000 || !task.instructions.trim())
      throw Error('请检查问题和工作指令')
    if (
      task.evidence &&
      (!service.managed ||
        !task.onTool ||
        task.project ||
        task.history?.length ||
        task.attachments?.length ||
        !['pi', 'codex'].includes(task.engine ?? ''))
    )
      throw Error('受管取证不能与项目工具、历史或附件混用')
    const revision = await this.publish()
    const executor = task.engine ?? 'direct'
    const modelRef = service.id
    return deliver(
      { ...task, engine: executor, service },
      signal,
      async ({ prompt, instructions, history, onDelta, trace }, s) => {
        let accepting = true
        const progress = new Channel<HostEvent>((d) => {
          if (!accepting || s.aborted) return
          if (d.kind === 'usage') {
            task.onUsage?.(d.value)
            return
          }
          if (d.kind === 'tool') {
            const { ticket, call } = d.value
            if (!task.onTool || executor === 'pi') return
            void task
              .onTool(call)
              .catch(() => '操作未完成，请停止。')
              .then((result) => {
                if (accepting && !s.aborted) return invoke('model_tool_result', { ticket, result })
              })
              .catch(() => {})
            return
          }
          onDelta?.(d)
        })
        try {
          return await call<ModelReply>(
            'model_text',
            {
              progress,
              query: {
                ...(service.delivery ? { delivery: service.delivery } : {}),
                revision,
                modelRef,
                ...(task.evidence ? { evidence: true } : {}),
                ...(task.onTool ? { trace: trace ?? [] } : {}),
                executor,
                ...(task.project ? { project: task.project } : {}),
                ...(task.attachments?.length ? { attachments: task.attachments } : {}),
                prompt,
                instructions,
                history: history ?? [],
                ...(task.nativeConversation ? { nativeConversation: task.nativeConversation } : {}),
                ...(task.effort ? { effort: task.effort } : {}),
              },
            },
            s,
          )
        } finally {
          accepting = false
        }
      },
    )
  }
}
type JobInput = TextTask & { manager: ModelManager; modelRef: string }
export const modelActions: Registry = {
  'text.prepare': {
    input: 'prompt',
    output: 'request',
    async execute(value) {
      const { manager, modelRef, prompt, instructions, history, engine, effort, onDelta } =
        value as JobInput
      if (!prompt?.trim() || prompt.length > 8000 || !instructions?.trim())
        throw Error('请检查问题和工作指令')
      if (!(manager instanceof ModelManager) || !manager.resolve(modelRef))
        throw Error('未找到指定模型，请重新选择')
      return {
        manager,
        modelRef,
        prompt: prompt.trim(),
        instructions,
        history,
        engine,
        effort,
        onDelta,
        attachments: (value as JobInput).attachments,
        onUsage: (value as JobInput).onUsage,
      }
    },
  },
  'text.send': {
    input: 'request',
    output: 'text',
    usesModel: true,
    execute(value, signal) {
      const { manager, modelRef, ...task } = value as JobInput
      return manager.run(modelRef, task, signal)
    },
  },
  'text.verify': {
    input: 'text',
    output: 'reply',
    async execute(value) {
      if (typeof value !== 'string' || !value.trim()) throw Error('未收到有效文本')
      return value.trim()
    },
  },
}
