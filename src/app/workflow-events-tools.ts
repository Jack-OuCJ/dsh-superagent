import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'

interface Call {
  turn: number; step: number; callId: string; callEventId: string; tool: string
  recordOnly?: boolean; check?: string; exitCode?: number; termination?: string
}
// Jobs may be absent on older profiles. These are the producer's log-only session events.
interface JobEvent {
  type: 'job/registered' | 'job/settled'
  data: { jobId: string; owner: string; startedAt: number; finishedAt?: number; toolCall?: { callId: string }; status?: string; cause?: string; detail?: string }
}
interface Job { callId?: string; callEventId?: string; mode?: string; progress?: string; notified?: boolean; recordOnly?: boolean }
export interface JobWait {
  sessionId: string; callId: string; jobId: string; requestedMs?: number; budgetMs: number; elapsedMs: number; reason: string
}

function classify(command: unknown) {
  if (typeof command !== 'string' || /[;&|`$<>\r\n]/.test(command)) return
  const line = command.trim()
  if (/^(?:uv run (?:--[\w-]+ )*(?:python3? )?|python3? )['"]?(?:[^\s'"]*\/)?observe\.py['"]?(?:\s|$)/.test(line)) return { recordOnly: true }
  if (/^(?:(?:pnpm|npm|yarn) (?:run )?build|cargo build|go build)(?:\s|$)/.test(line)) return { check: 'build' }
  if (/^(?:(?:pnpm|npm|yarn) (?:run )?test|(?:\S*\/)?(?:vitest|pytest|jest)|cargo test|go test)(?:\s|$)/.test(line)) return { check: 'test' }
}
type Emit = (kind: string, facts: object) => void

/** Only identities survive a segment boundary within one authorized session. */
export class ToolHistory {
  readonly requests = new Map<string, { key: string; owner: symbol; resultId?: string }>()
  readonly results = new Map<string, symbol>()
  readonly legacy = new Map<string, string | null>()
}

/** Session events are commits; the execution waterfall wraps only the admitted dispatch. */
export class WorkflowTools {
  constructor(private readonly afterClosure = false, private readonly history = new ToolHistory()) {}
  private readonly owner = Symbol()
  private readonly pending = new Map<string, Call>()
  private readonly dispatched = new Map<Call, { legacy: boolean; received?: boolean }>()
  private readonly ambiguous = new WeakSet<Call>()
  private readonly executions = new WeakMap<object, Call>()

  private readonly jobs = new Map<string, Job>()

  observe(session: string, event: SessionEvent | JobEvent, emit: Emit, shellCall?: string) {
    if (event.type === 'job/registered' || event.type === 'job/settled') {
      const { owner, toolCall, jobId, startedAt } = event.data
      if (owner !== session) return
      // Job registrations carry the provider id, not the session sequence.
      // Bind once in the creating shell's context; settlement follows jobId.
      const call = shellCall && this.pending.get(shellCall)
      const job: Job = this.jobs.get(jobId) ?? (call && call.callId === toolCall?.callId && event.type === 'job/registered'
        ? { callId: call.callId, callEventId: call.callEventId, recordOnly: call.recordOnly } : {})
      this.jobs.set(jobId, job)
      const facts = { jobId, callId: job.callId, callEventId: job.callEventId, mode: job.mode, recordOnly: job.recordOnly }
      if (event.type === 'job/registered') emit('job.start', { ...facts, at: new Date(startedAt).toISOString() })
      else {
        const { finishedAt, status, cause, detail } = event.data
        const exit = /^exit code: (-?\d+)(?:;|$)/.exec(detail ?? '')
        emit('job.end', { ...facts, status, reason: cause, exitCode: exit ? Number(exit[1]) : undefined,
          ...(finishedAt === undefined ? {} : { at: new Date(finishedAt).toISOString() }) })
      }
    } else if (event.type === 'user/message') {
      // The stock jobs plugin stamps the notice source and prefixes the job id. Never copy its body.
      const { source, content } = event.data
      if (String(source.kind) !== 'tool-jobs' || content[0]?.type !== 'text') return
      const id = /^background job (\S+)/.exec(content[0].text)?.[1]
      const job = id && this.jobs.get(id)
      if (job) job.notified = true
    } else if (event.type === 'tool/call') {
      const { turn, step, callId, name } = event.data
      const callEventId = `${session}:${event.seq}:tool.call`
      const call = { turn, step, callId, callEventId, tool: name }
      if (!this.history.requests.has(callEventId)) {
        this.pending.set(callEventId, call)
        const key = JSON.stringify([turn, step, callId])
        this.history.requests.set(callEventId, { key, owner: this.owner })
        this.history.legacy.set(key, this.history.legacy.has(key) ? null : callEventId)
      }
      emit('tool.call', call)
    } else if (event.type === 'tool/result') {
      const { turn, step, message, error } = event.data
      const { toolCallId: callId, isError } = message
      const match = this.identify(session, event)
      // Reopened sessions must not accept expired reports. Non-executions
      // must cite either a local request or a result from this capture.
      if (this.afterClosure && !match.call && !match.localCall
        && (!match.sourceResultId || this.history.results.get(match.sourceResultId) !== this.owner)) return
      const resultId = `${session}:${event.seq}:tool.result`
      if (!this.history.results.has(resultId)) this.history.results.set(resultId, this.owner)
      const settled = match.call ?? match.ambiguous
      const dispatched = settled && this.dispatched.delete(settled)
      if (settled && match.request) {
        match.request.resultId = resultId
        this.pending.delete(settled.callEventId)
      }
      if (!match.call) {
        // A local recovery citation authorizes recording, not execution pairing.
        const { resultOrigin, callEventId, sourceResultId, localCall } = match
        const pending = localCall && this.pending.get(localCall)
        if (pending && !this.dispatched.has(pending)) this.pending.delete(pending.callEventId)
        emit('tool.result', { turn, step, callId, status: isError ? 'failed' : 'success',
          resultOrigin, callEventId, sourceResultId, requestRef: localCall, recovery: match.recovery })
        return
      }
      const { call } = match
      const rejected = error?.code === 'ABORTED_BEFORE_DISPATCH' || (isError && !dispatched)
      const failed = isError || call.exitCode || call.termination
      emit('tool.result', { ...call, resultOrigin: 'execution', rejected, status: failed ? 'failed' : 'success' })
    }
  }

  // Batch appends cite a call; the pruner cites a previous result. Neither
  // rewrites nor interrupted-step recovery are proof of execution.
  private identify(session: string, event: SessionEvent<'tool/result'>) {
    const { surfaceOp, sourceEventSeqs, seq, data: { turn, step, message, error } } = event
    const callId = message.toolCallId
    const source = sourceEventSeqs?.length === 1 ? sourceEventSeqs[0] : undefined
    const ref = source !== undefined && Number.isSafeInteger(source) && source >= 0 && source < seq ? source : undefined
    const resultId = `${session}:${seq}:tool.result`
    if (this.history.results.has(resultId)) return { resultOrigin: 'replay', sourceResultId: resultId }
    if (typeof surfaceOp === 'object' && surfaceOp?.op === 'replace') {
      return { resultOrigin: 'replacement', sourceResultId: ref === undefined ? undefined : `${session}:${ref}:tool.result` }
    }
    if ((surfaceOp !== undefined && surfaceOp !== 'append') || (message.source && message.source.callId !== callId)) {
      return { resultOrigin: 'unknown' }
    }
    // Older hosts without citations are safe only for a unique request.
    const cited = ref === undefined ? undefined : `${session}:${ref}:tool.call`
    const legacy = surfaceOp === undefined && sourceEventSeqs === undefined
    const key = JSON.stringify([turn, step, callId])
    const id = legacy ? this.history.legacy.get(key) : cited
    const request = id && this.history.requests.get(id)
    if (error?.code === 'TOOL_OUTCOME_UNKNOWN' || error?.code === 'TOOL_NOT_STARTED') {
      const localCall = request && request.key === key && request.owner === this.owner ? id : undefined
      return { resultOrigin: 'unknown', localCall, recovery: true }
    }
    if (!id || !request) return { resultOrigin: 'unknown', callEventId: cited }
    if (request.key !== key) return { resultOrigin: 'unknown' }
    if (request.resultId && cited) return { resultOrigin: 'replay', sourceResultId: request.resultId, callEventId: cited }
    const call = this.pending.get(id)
    if (!call) return { resultOrigin: 'unknown', callEventId: cited }
    if (this.ambiguous.has(call) && !this.dispatched.get(call)?.received) {
      return { resultOrigin: 'unknown', localCall: id, ambiguous: call, request }
    }
    if (!message.isError && !this.dispatched.has(call)) return { resultOrigin: 'unknown' }
    return { call, request }
  }

  pendingResult(session: string, event: SessionEvent<'tool/result'>) {
    const match = this.identify(session, event)
    return match.call?.callEventId ?? match.localCall
  }

  private unique(candidates: Call[]) {
    if (candidates.length !== 1) {
      for (const candidate of candidates) this.ambiguous.add(candidate)
      return
    }
    const [call] = candidates
    if (call && !this.ambiguous.has(call)) return call
  }

  start(exec: ToolDispatchExecution, emit: Emit) {
    if (exec.parent) return
    // The dispatch token isn't on tool/call; the call sequence isn't on the
    // dispatch. Multiple unstarted candidates cannot be paired by order.
    const candidates = [...this.pending.values()].filter(call =>
      call.callId === exec.callId && call.tool === exec.name && !this.dispatched.has(call))
    const call = this.unique(candidates)
    if (!call) return
    this.dispatched.set(call, { legacy: exec.token === undefined })
    this.executions.set(exec, call)
    if (exec.name === 'bash') Object.assign(call, classify((exec.arguments as { command?: unknown })?.command))
    emit('tool.start', call)
    return call
  }

  /** Only the host knows the applied cap and why it released the wait. A cancelled call may have no read. */
  wait({ jobId, callId, requestedMs, budgetMs, elapsedMs, reason }: JobWait, emit: Emit) {
    if (!this.jobs.has(jobId) || !['terminal', 'timeout', 'interrupted', 'cancelled', 'error'].includes(reason)) return
    if (!Number.isFinite(budgetMs) || !Number.isFinite(elapsedMs) || (requestedMs !== undefined && !Number.isFinite(requestedMs))) return
    emit('job.wait', { jobId, callId, requestedMs, budgetMs, elapsedMs, reason })
  }

  result(exec: ToolExecution, result: ToolExecutionResult, emit: Emit) {
    const { callId, name } = exec
    // The host freezes and publishes the same execution object at tools/result.
    // Only tokenless legacy events need a fallback by provider id.
    if (exec.parent) return
    let call = this.executions.get(exec)
    if (!call && exec.token === undefined) {
      call = this.unique([...this.dispatched.keys()].filter(candidate => candidate.callId === callId
        && candidate.tool === name && this.dispatched.get(candidate)?.legacy))
    }
    const dispatch = call && this.dispatched.get(call)
    if (!call || !dispatch || dispatch.received || call.tool !== name) return
    dispatch.received = true
    if (result.isError) return
    const value = result.value as {
      kind?: string; jobId?: string; exitCode?: number; timedOut?: boolean; aborted?: boolean; signal?: string
      text?: string; job?: { id: string; status: string; detail?: string }
    }
    if (name === 'job_output' && value?.job) {
      const { id: jobId, status, detail } = value.job
      const job = this.jobs.get(jobId)
      if (!job) return
      const fingerprint = createHash('sha256').update(JSON.stringify([status, detail])).digest('hex')
      const progress = value.text ? true : job.progress === undefined ? undefined : fingerprint !== job.progress
      const trigger = job.notified ? 'notification' : 'unknown'
      const wait = (exec.arguments as { wait?: boolean })?.wait === true
      emit('job.query', { callId, jobId, progress, trigger, wait, terminal: status !== 'running' && status !== 'stopping' })
      job.progress = fingerprint
      job.notified = false
    } else if (name === 'bash' || name === 'pwsh') {
      if (Number.isInteger(value?.exitCode)) call.exitCode = value.exitCode
      if (value?.kind === 'foreground') {
        call.termination = value.timedOut ? 'timeout' : value.aborted ? 'aborted' : value.signal ? 'signal' : undefined
      }
      if (!value?.kind || !['promoted', 'background', 'foreground'].includes(value.kind)) return
      for (const [jobId, job] of this.jobs) {
        if (job.callEventId !== call.callEventId || job.mode || (value.jobId && value.jobId !== jobId)) continue
        job.mode = value.kind === 'foreground' ? 'foreground' : 'background'
        emit('job.mode', { jobId, callId, callEventId: job.callEventId, mode: job.mode, promoted: value.kind === 'promoted', recordOnly: job.recordOnly })
        if (job.mode === 'foreground') this.jobs.delete(jobId)
      }
    }
  }
}
