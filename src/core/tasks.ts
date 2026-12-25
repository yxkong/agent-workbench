// WB-66. Transport-neutral v1 contract. The host binds callers and sources.
// A reference locates a resource, never grants access to it.
export type ThreadRef = { sourceId: string; threadId: string }
export type TaskRef = ThreadRef & { taskId: string }
type SubmissionKey = { sourceId: string; clientRequestId: string }
const taskStates = [
  'queued',
  'running',
  'waiting_tool',
  'waiting_input',
  'waiting_approval',
  'stopping',
  'stopped',
  'interrupted',
  'outcome_unknown',
  'completed',
  'failed',
] as const
export type TaskState = (typeof taskStates)[number]

type Summary = TaskRef & { state: TaskState; createdAtMs: number }
export type LegacyTaskSummary = Summary & { origin: 'legacy' }
export type SubmittedSummary = Summary &
  SubmissionKey & {
    origin: 'desktop' | 'cli' | 'api' | 'mcp' | 'workflow'
    presentation?: { title?: string; revisionOf?: TaskRef; maxRows?: number }
  }
export type TaskSummary = LegacyTaskSummary | SubmittedSummary

export type TaskCapability = {
  sourceId: string
  capabilityId: string
  version: string
  label: string
  inputSchema: string
  outputSchema: string
  effects: ('read' | 'write' | 'network' | 'upload' | 'billable')[]
  revisionControl?: 1
}

export type TaskInput = {
  text: string
  attachmentIds?: string[]
  artifactRefs?: (TaskRef & { artifactId: string; sha256: string })[]
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
type TaskSelection = Pick<TaskCapability, 'capabilityId' | 'version'> & {
  modelRefs?: Partial<Record<'text' | 'image' | 'video', string>>
}

export type TaskSubmission = TaskInput &
  TaskSelection &
  SubmissionKey & {
    target:
      | { newThread: true; projectRef?: string; thread?: never; afterTaskId?: never }
      | { thread: ThreadRef; afterTaskId?: string; newThread?: never; projectRef?: never }
    parameters?: Record<string, JsonValue>
  }

type CheckStatus = 'pending' | 'passed' | 'failed' | 'unverified'
export type TaskArtifact = {
  artifactId: string
  name: string
  format: string
  bytes: number
  sha256: string
  purpose: 'change' | 'delivery' | 'legacy'
  checks: { name: string; status: CheckStatus }[]
  savedAtMs?: number
}

export type TaskApproval = {
  attemptId: string
  approvalId: string
  scopeDigest: string
  summary: string
  action: string
  destination: string
  budget: { amount: string; currency: string } | null
  expiresAtMs: number
}

export type TaskReceipt = {
  attemptId: string
  operationId: string
  requestId?: string
  providerTaskId?: string
  outcome: 'accepted' | 'confirmed' | 'failed' | 'unknown'
  usage?: {
    input: number | null
    output: number | null
    cacheRead: number | null
    cacheWrite: number | null
  }
  costs?: { kind: 'estimate' | 'charge' | 'refund'; amount: string; currency: string }[]
}

type TaskStep = { stepId: string; label: string; state: TaskState }
type TaskError = { code: string; message: string }

export type TaskEvent = TaskRef & {
  attemptId: string
  seq: number
  atMs: number
} & (
    | { kind: 'state'; state: TaskState }
    | ({ kind: 'step' } & TaskStep)
    | { kind: 'delta'; text: string }
    | ({ kind: 'approval' } & TaskApproval)
    | { kind: 'receipt'; receipt: TaskReceipt }
    | { kind: 'artifact'; artifact: TaskArtifact }
    | ({ kind: 'error' } & TaskError)
  )

type Control = TaskRef & { attemptId: string; clientRequestId: string }
export type SubmittedTask = SubmittedSummary & {
  attemptId: string
  lastSeq: number
  goalRevision?: number
  selection: TaskSelection
  input: TaskInput
  output?: JsonValue
  answer?: string
  steps: (TaskStep & { attemptId: string })[]
  error?: TaskError
  artifacts: TaskArtifact[]
  receipts: TaskReceipt[]
  pendingApproval?: TaskApproval
  actions: ('steer' | 'decide' | 'cancel' | 'resume' | 'reconcile')[]
}

// No synthetic attempts, event cursor, inputs or actions for records predating v1.
export type TaskDetail = SubmittedTask | (LegacyTaskSummary & { actions: [] })
type TaskLookup =
  (TaskRef & { clientRequestId?: never }) | (SubmissionKey & { threadId?: never; taskId?: never })

type ArtifactRequest = TaskRef & { artifactId: string } & (
    { action: 'open' | 'reveal' } | { action: 'save'; clientRequestId: string }
  )
type ArtifactResult =
  | { status: 'done'; action: 'open' | 'reveal' }
  | { status: 'cancelled'; action: 'save' }
  | {
      status: 'saved'
      action: 'save'
      saveId: string
      artifactId: string
      sha256: string
      savedAtMs: number
    }

type TaskListQuery = { cursor?: string } & (
  { sourceId: string; threadId?: string } | { sourceId?: never; threadId?: never }
)
type Page<T> = { items: T[]; nextCursor?: string }
export type TaskResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'conflict'; message: string; ref?: TaskRef }
  | {
      ok: false
      code:
        | 'invalid'
        | 'unsupported'
        | 'unavailable'
        | 'denied'
        | 'not_found'
        | 'expired'
        | 'io_error'
        | 'outcome_unknown'
      message: string
    }

// One operation map for the desktop host and future CLI/API/MCP adapters.
export type ControlStatus =
  | { status: 'applied'; attemptId: string; goalRevision: number; lastSeq: number }
  | { status: 'rejected'; reason: 'attempt_changed' | 'dispatch_claimed' | 'not_stoppable' | 'revision_conflict' }
  | { status: 'unknown' }

export type TaskOperations = {
  capabilities: [{ cursor?: string }, Page<TaskCapability>]
  submit: [TaskSubmission, SubmittedTask]
  list: [TaskListQuery, Page<TaskSummary>]
  get: [TaskLookup, TaskDetail]
  events: [TaskRef & { afterSeq: number }, { items: TaskEvent[]; hasMore: boolean }]
  steer: [Control & (TaskInput | { expectedRevision: number; delta: { outputTitle: string } | { maxRows: number } }), SubmittedTask]
  decide: [
    Control & Pick<TaskApproval, 'approvalId' | 'scopeDigest'> & { decision: 'approve' | 'reject' },
    SubmittedTask,
  ]
  cancel: [Control, SubmittedTask]
  controlStatus: [TaskRef & { clientRequestId: string }, ControlStatus]
  resume: [Control & { input?: TaskInput; expectedRevision?: number }, SubmittedTask]
  reconcile: [TaskRef & { operationId: string; attemptId?: never }, SubmittedTask]
  artifact: [ArtifactRequest, ArtifactResult]
}

export type TaskServiceV1 = { version: 1 } & {
  [K in keyof TaskOperations]: (input: TaskOperations[K][0]) => Promise<TaskResult<TaskOperations[K][1]>>
}

// Existing records contain no trustworthy entry-channel metadata.
export function legacyTaskSummary(
  ref: TaskRef,
  state: TaskState,
  createdAtMs: number,
): LegacyTaskSummary {
  const { sourceId, threadId, taskId } = ref
  if (
    !sourceId.trim() ||
    !threadId.trim() ||
    !taskId.trim() ||
    !taskStates.includes(state) ||
    !Number.isSafeInteger(createdAtMs) ||
    createdAtMs < 0 ||
    createdAtMs > 8.64e15
  ) {
    throw Error('任务来源、会话、编号或时间无效')
  }
  return { sourceId, threadId, taskId, state, createdAtMs, origin: 'legacy' }
}
