import { maxToolCalls } from '../project/modes.ts'
import { runAgentLoop } from '@earendil-works/pi-agent-core'
import {
  createAssistantMessageEventStream,
  PI_AI_VERSION,
  type AssistantMessage,
  type Message,
} from '@earendil-works/pi-ai'
import type { Input, ToolCall, Exchange, ModelReply } from '../models/transport.ts'
import type { Engine, Probe, Entry } from './state.ts'

export const maxEvidenceCalls = 8
export const steeringPrefix = '\n\n补充要求\n'
export const embedded: Probe[] = [
  { id: 'pi', version: 'Pi ' + PI_AI_VERSION + ' · 内置', reason: '' },
  { id: 'direct', version: '直接调用模型 API', reason: '' },
]
export function blocked(engine: Engine, probes: Probe[]) {
  const p = probes.find((p) => p.id === engine)
  if (!p) return '正在检测执行器'
  if (p.reason) return p.reason
  return ''
}

// Describe the actual adapter in use; a detected CLI version does not prove
// native thread resume, fork, or live steering.
export function engineMode(engine: Engine, version?: string) {
  return engine === 'codex' ? version === '0.157.1' ? '原生会话 · App Server' : '兼容执行 · 不支持原生续接或分支'
    : engine === 'dsh' || engine === 'claude' || engine === 'freehand' ? '兼容执行'
    : engine === 'pi' ? '随包原生循环' : '直接请求所选模型'
}

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
function assistant(model: string, text: string): AssistantMessage {
  return {
    role: 'assistant',
    api: 'workbench',
    provider: 'workbench',
    model,
    content: [{ type: 'text', text }],
    timestamp: Date.now(),
    usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
    stopReason: 'stop',
  }
}
function user(content: string): Message {
  return { role: 'user', content, timestamp: Date.now() }
}
function fromMessage(m: Message): Entry {
  if (m.role === 'toolResult' || m.role === 'system') throw Error('当前聊天不支持工具结果')
  return {
    role: m.role,
    content:
      typeof m.content === 'string'
        ? m.content
        : m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
  }
}
export async function deliver(
  input: Input,
  signal: AbortSignal,
  transport: (input: Input, signal: AbortSignal) => Promise<ModelReply>,
) {
  signal.throwIfAborted()
  if (input.engine !== 'pi') {
    const answer = await transport(input, signal)
    if (typeof answer !== 'string') throw Error('执行器没有完成工具调用')
    return answer
  }
  const toolName = input.evidence ? 'workbench_evidence' : 'workbench_project'
  const limit = input.evidence ? maxEvidenceCalls : maxToolCalls
  const trace: Exchange[] = []
  const steering = !input.evidence && !input.attachments?.length ? input.steering : undefined
  let additions = ''
  let requests = 0
  const pending: ToolCall[] = []
  const { model, baseUrl } = input.service
  const messages = (input.history ?? []).map((m) =>
    m.role === 'user' ? user(m.content) : assistant(model, m.content),
  )
  const result = await runAgentLoop(
    [user(input.prompt)],
    {
      messages: [{ role: 'system', content: input.instructions, timestamp: Date.now() }, ...messages],
      tools: input.onTool
        ? [
            {
              name: toolName,
              label: input.evidence ? '只读取证' : '项目工具',
              description: input.evidence ? '按本轮编号查证或翻页' : '受权限限制的项目操作',
              parameters: {
                type: 'object',
                required: ['action'],
                properties: { action: { type: 'string' } },
                additionalProperties: true,
              },
              execute: async (id: string) => {
                signal.throwIfAborted()
                const call = pending[0]
                if (!call || call.id !== id) throw Error('工具调用不匹配')
                // A decision produced before the user's correction must not reach the host.
                const result = steering?.pending()
                  ? '用户已补充要求，旧操作未执行。请按最新要求重新判断。'
                  : await input.onTool!(call)
                signal.throwIfAborted()
                trace.push({ call, result })
                pending.shift()
                return { content: [{ type: 'text' as const, text: result }], details: undefined }
              },
            },
          ]
        : [],
    },
    {
      model: {
        id: model,
        name: model,
        api: 'workbench',
        provider: 'workbench',
        baseUrl,
        input: ['text'],
        reasoning: false,
        contextWindow: 32768,
        maxTokens: 2048,
        cost,
      },
      toolExecution: 'sequential',
      convertToLlm: (ms) => ms as Message[],
      getSteeringMessages: async () => {
        if (!steering || signal.aborted || requests >= limit + 1) return []
        const text = steering.take()
        if (!text) return []
        additions += steeringPrefix + text
        return [user(text)]
      },
    },
    (event) => {
      if (
        !signal.aborted &&
        event.type === 'message_update' &&
        event.assistantMessageEvent.type === 'text_delta'
      ) {
        input.onDelta?.({ kind: 'text', value: event.assistantMessageEvent.delta })
      }
    },
    signal,
    async (_, context) => {
      const stream = createAssistantMessageEventStream()
      const [system, ...rest] = context.messages
      if (system?.role !== 'system' || typeof system.content !== 'string') throw Error('缺少工作指令')
      if (pending.length || trace.length > limit || ++requests > limit + 1)
        throw Error('工具回执无效或已达本轮调用上限')
      // Pi may inject a system tool declaration before the pending user message.
      const rows = rest
        .filter((m) => m.role !== 'system')
        .slice(0, messages.length + 1)
        .map(fromMessage)
      const last = rows.pop()
      if (last?.role !== 'user') throw Error('缺少本轮输入')
      const instructions = system.content
      void (async () => {
        try {
          let body = ''
          stream.push({ type: 'start', partial: assistant(model, '') })
          input.onRequest?.()
          const text = await transport(
            {
              ...input,
              trace: trace.slice(),
              history: rows,
              prompt: last.content + additions,
              instructions,
              onDelta(d) {
                if (signal.aborted) return
                if (d.kind !== 'text') {
                  input.onDelta?.(d)
                  return
                }
                body += d.value
                stream.push({
                  type: 'text_delta',
                  contentIndex: 0,
                  delta: d.value,
                  partial: assistant(model, body),
                })
              },
            },
            signal,
          )
          if (typeof text === 'string') {
            stream.push({ type: 'done', reason: 'stop', message: assistant(model, text) })
          } else {
            const batch = 'calls' in text
            const calls = batch ? text.calls : [text]
            const seen = new Set(trace.map((t) => t.call.id))
            if (
              !input.onTool ||
              requests > limit ||
              (batch && !input.evidence) ||
              !calls.length ||
              trace.length + calls.length > limit
            )
              throw Error('无效或重复的工具调用')
            for (const call of calls) {
              if (!call?.id || !call.args || seen.has(call.id)) throw Error('无效或重复的工具调用')
              seen.add(call.id)
            }
            pending.push(...calls)
            const msg = assistant(model, body)
            msg.content = calls.map((call) => ({
              type: 'toolCall',
              id: call.id,
              name: toolName,
              arguments: call.args,
            }))
            msg.stopReason = 'toolUse'
            stream.push({ type: 'done', reason: 'toolUse', message: msg })
          }
        } catch (e) {
          stream.push({
            type: 'error',
            reason: 'error',
            error: {
              ...assistant(model, ''),
              stopReason: 'error',
              errorMessage: e instanceof Error ? e.message : String(e),
            },
          })
        }
      })()
      return stream
    },
  )
  signal.throwIfAborted()
  const m = result.at(-1)
  if (m?.role !== 'assistant' || m.stopReason !== 'stop')
    throw Error((m?.role === 'assistant' && m.errorMessage) || 'Pi 未完成回复')
  const reply = fromMessage(m).content
  if (!reply.trim()) throw Error('Pi 未返回有效文本')
  return reply
}
