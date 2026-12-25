import { runToolCall } from '@earendil-works/pi-agent-core'
import type { RunToolCallOptions, AgentToolCall } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'

type Args = AgentToolCall['arguments']
export type Step = { kind: 'text'; text: string } | { kind: 'call'; call: { id: string; name: string; args: Args } }
// Facts come only from an existing managed host verification receipt. Model
// prose and plugin-supplied free text cannot be promoted into these fields.
export type RequiredFact = { code:string; status:'failed'|'unknown'|'unverified'; sourceRef:string; position?:number }
export type Operation = { id: string; text: string; facts?: readonly RequiredFact[] }
export type Decision =
  | { kind: 'done'; text: string }
  | { kind: 'blocked'; reason: string }
  | { kind: 'continue'; evidence: string }
type BoundTool = {
  definition: RunToolCallOptions['tools'][number]
  // Must reject raw values (the Pi component may otherwise coerce their types).
  validate: (args: Args) => boolean
}
export type WorkbenchTurn = {
  current: () => boolean
  signal: AbortSignal
  timeLimitMs?: number
  select: (history: readonly { call: Extract<Step, { kind: 'call' }>['call']; operation: Operation }[], signal: AbortSignal) => Promise<Step>
  // Host admission returns an existing, version-bound skill action; model cannot
  // construct a tool, supply a host path, or mint a receipt.
  admit: (call: Extract<Step, { kind: 'call' }>['call']) => Promise<BoundTool | undefined>
  operation: (id: string) => Promise<Operation | undefined>
  decide: (input: { text?: string; operation?: Operation; toolError?: boolean }) => Promise<Decision>
}

const bytes = (text: string) => new TextEncoder().encode(text).length
/** JSON parameters must be bounded before cloning, adapter admission and Pi. */
function safeArguments(value: unknown): value is Args {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  let remaining = 1024
  let space = 64 * 1024
  const visit = (node: unknown, depth: number): boolean => {
    if (--remaining < 0 || depth > 16) return false
    if (node === null || typeof node === 'boolean') return true
    if (typeof node === 'number') return Number.isFinite(node)
    if (typeof node === 'string') return node.length <= space && (space -= bytes(node)) >= 0
    if (!node || typeof node !== 'object') return false
    if (Array.isArray(node)) {
      if (node.length > remaining || Object.keys(node).length !== node.length) return false
      for (let index = 0; index < node.length; index++) {
        const item = Object.getOwnPropertyDescriptor(node, index)
        if (!item || !('value' in item) || !visit(item.value, depth + 1)) return false
      }
      return true
    }
    const prototype = Object.getPrototypeOf(node)
    if (prototype !== Object.prototype && prototype !== null) return false
    const keys = Object.keys(node)
    if (keys.length > remaining) return false
    return keys.every(key => {
      if (key.length > 256 || (space -= bytes(key)) < 0 || ['__proto__', 'constructor', 'prototype'].includes(key)) return false
      const descriptor = Object.getOwnPropertyDescriptor(node, key)
      return !!descriptor && 'value' in descriptor && visit(descriptor.value, depth + 1)
    })
  }
  try { return visit(value, 0) }
  catch { return false }
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1).map(([k, v]) => [k, normalize(v)]),
  )
  return value
}
const canonical = (value: unknown) => JSON.stringify(normalize(value))

function fitUtf8(text: string, limit: number, tail = false) {
  const parts = Array.from(text)
  if (tail) parts.reverse()
  const result: string[] = []
  let used = 0
  for (const character of parts) {
    const size = bytes(character)
    if (used + size > limit) break
    result.push(character)
    used += size
  }
  return (tail ? result.reverse() : result).join('')
}

const resultCapacity = 32 * 1024
function validFacts(facts: readonly RequiredFact[]) {
  return facts.length <= 32 && facts.every((fact) =>
    Object.keys(fact).every(key => ['code','status','sourceRef','position'].includes(key))
    && /^[a-z][a-z0-9_.-]{1,63}$/.test(fact.code)
    && ['failed','unknown','unverified'].includes(fact.status)
    && /^[a-z0-9][a-z0-9_.:-]{1,95}$/i.test(fact.sourceRef)
    && (fact.position === undefined || Number.isFinite(fact.position) && fact.position >= 0))
}

/** Retain mandatory facts before spending bytes on optional display text.
 *  If the host did not attest completeness, oversized text is not cropped.
 */
export function boundedOperation(operation: Operation): Operation | undefined {
  const facts = operation.facts
  if (facts && !validFacts(facts)) return
  if (bytes(JSON.stringify(operation)) <= resultCapacity) return operation
  if (!facts?.length) return
  const core = { id: operation.id, facts }
  const omitted = "\n[中段省略；决定结果的核验证据与位置另列，只查原操作]\n"
  // Cap independently; JSON escaping is checked again after rendering.
  const remain = Math.floor((resultCapacity - bytes(JSON.stringify(core)) - bytes(omitted) - 32) / 2)
  if (remain < 256) return
  for (let cap = remain; cap >= 256; cap = Math.floor(cap / 2)) {
    const candidate = { ...core, text: fitUtf8(operation.text,cap)+omitted+fitUtf8(operation.text,cap,true) }
    if (bytes(JSON.stringify(candidate)) <= resultCapacity) return candidate
  }
}
// This driver owns step selection and termination; Pi performs only one
// already-admitted candidate action. No automatic replay on unknown outcome.
export async function runWorkbenchTurn(session: WorkbenchTurn): Promise<Decision> {
  const trace: { call: Extract<Step, { kind: 'call' }>['call']; operation: Operation }[] = []
  const seen = new Set<string>()
  const inputs = new Set<string>()
  const encoderBudget = 128 * 1024
  const duration = Number.isFinite(session.timeLimitMs) ? Math.max(1,Math.min(180_000,session.timeLimitMs!)) : 180_000
  const deadline = new AbortController()
  const signal = AbortSignal.any([session.signal, deadline.signal])
  const timer = setTimeout(() => deadline.abort(Error('本轮已达到主动运行时限；如已派发，仅可核对原操作。')),duration)
  const before = () => {
    signal.throwIfAborted()
    if (!session.current()) throw Error('任务修订或权限已变化')
  }
  function withinBudget<T>(work: Promise<T>) {
    return new Promise<T>((resolve,reject) => {
      const onAbort = () => reject(signal.reason)
      // Always consume the abandoned promise. A late reply is not a new permission.
      work.then(resolve,reject).finally(() => signal.removeEventListener('abort',onAbort))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort',onAbort,{once:true})
    })
  }
  try {
    for (let n = 0; n < 4; n++) {
      before()
      const step = await withinBudget(session.select(structuredClone(trace), signal))
      before()
      if (step.kind === 'text') {
        if (!step.text.trim() || bytes(step.text) > 64 * 1024) return { kind: 'blocked', reason: '未收到可验收的回复' }
        const decision = await withinBudget(session.decide({ text: step.text }))
        before()
        if (decision.kind !== 'continue') return decision
        return { kind: 'blocked', reason: '现有文字没有满足验收条件，未自动重试' }
      }
      if (typeof step.call.id !== 'string' || step.call.id.length > 128 ||
          typeof step.call.name !== 'string' || step.call.name.length > 96 || !safeArguments(step.call.args))
        return { kind:'blocked', reason:'工具参数格式无效或超出本轮限制，未发送、未执行' }
      const call = structuredClone(step.call)
      const frozen = canonical(call.args)
      const signature = canonical([call.name, call.args])
      if (!call.id || bytes(call.id) > 128 || !call.name || bytes(call.name) > 96 ||
        !call.args || typeof call.args !== 'object' || Array.isArray(call.args) ||
        bytes(frozen) > 64 * 1024 || seen.has(call.id) || inputs.has(signature) || trace.length >= 3 || n >= 3)
        return { kind: 'blocked', reason: '调用重复、超出预算或参数不完整，未执行' }
      const bound = await withinBudget(session.admit(structuredClone(call)))
      before()
      if (!bound || bound.definition.name !== call.name || !bound.validate(structuredClone(call.args)))
        return { kind: 'blocked', reason: '工具或参数没有获得本轮授权，未执行' }
      const tool = {
        ...bound.definition,
        execute: (...args: Parameters<typeof bound.definition.execute>) => {
          before()
          return bound.definition.execute(...args)
        },
      }
      seen.add(call.id)
      inputs.add(signature)
      const frame = { type: 'toolCall' as const, name: call.name, id: call.id, arguments: structuredClone(call.args) }
      const assistant = { role: 'assistant', content: [frame], stopReason: 'toolUse', timestamp: Date.now() } as AssistantMessage
      const result = await withinBudget(runToolCall(frame, {
        tools: [tool], assistantMessage: assistant, context: { messages: [], tools: [tool] }, signal,
        async beforeToolCall({ args }) {
          before()
          if (canonical(args) !== frozen) return { block: true, reason: '参数类型或值发生变化' }
        },
      }))
      // Consult the original host receipt even on failure; isError does not
      // distinguish from an action that committed before an exception.
      const fullProof = await withinBudget(session.operation(call.id))
      before()
      const operation = fullProof?.id === call.id ? boundedOperation(fullProof) : undefined
      if (!operation)
        return { kind: 'blocked', reason: '未取得对应回执或回执过大；只允许核对原操作' }
      const decision = await withinBudget(session.decide({ operation, toolError: result.isError }))
      before()
      if (decision.kind !== 'continue') return decision
      if (!decision.evidence.trim() || trace.some(it => it.operation.text === decision.evidence))
        return { kind: 'blocked', reason: '缺少新的可用证据，未重复派发' }
      const replay = boundedOperation({ id: operation.id, text: decision.evidence, ...(operation.facts ? { facts:operation.facts } : {}) })
      if (!replay) return { kind: 'blocked', reason: '必需证据超过预算，请回查原操作' }
      trace.push({ call, operation: replay })
      if (bytes(JSON.stringify(trace)) > encoderBudget)
        return { kind: 'blocked', reason: '回放超过预算，请回查原操作' }
    }
    return { kind: 'blocked', reason: '本轮预算已用尽' }
  } finally {
    clearTimeout(timer)
  }
}
