import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'

interface Call {
  turn: number; step: number; callId: string; tool: string
  recordOnly?: boolean; check?: string; exitCode?: number; termination?: string
}
// Jobs may be absent on older profiles. These are the producer's log-only session events.
interface JobEvent {
  type: 'job/registered' | 'job/settled'
  data: { jobId: string; owner: string; startedAt: number; finishedAt?: number; toolCall?: { callId: string }; status?: string; cause?: string; detail?: string }
}
interface Job { callId?: string; mode?: string; progress?: string; notified?: boolean; recordOnly?: boolean }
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

/** Session events are commits; the execution waterfall wraps only the admitted dispatch. */
export class WorkflowTools {
  constructor(private readonly afterClosure = false) {}
  private readonly calls = new Map<string, Call>()
  private readonly dispatched = new Set<string>()

  private readonly jobs = new Map<string, Job>()

  observe(session: string, event: SessionEvent | JobEvent, emit: Emit) {
    if (event.type === 'job/registered' || event.type === 'job/settled') {
      const { owner, toolCall, jobId, startedAt, finishedAt, status, cause, detail } = event.data
      if (owner !== session) return
      const callId = toolCall?.callId
      const call = callId && this.calls.get(callId)
      const job: Job = this.jobs.get(jobId) ?? { callId, recordOnly: call ? call.recordOnly : undefined }
      this.jobs.set(jobId, job)
      const facts = { jobId, callId, mode: job.mode, recordOnly: job.recordOnly }
      if (event.type === 'job/registered') emit('job.start', { ...facts, at: new Date(startedAt).toISOString() })
      else {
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
      const call = { turn, step, callId, tool: name }
      this.calls.set(callId, call)
      emit('tool.call', call)
    } else if (event.type === 'tool/result') {
      const { turn, step, message, error } = event.data
      const { toolCallId: callId, isError } = message
      const call = this.calls.get(callId)
      // Session ids survive reopening. A result with no call in this capture can
      // belong to an expired report from an earlier segment or grant.
      if (!call && this.afterClosure) return
      const rejected = error?.code === 'ABORTED_BEFORE_DISPATCH' || (call && isError && !this.dispatched.has(callId))
      const failed = isError || call?.exitCode || call?.termination
      emit('tool.result', { ...call, callId, turn, step, rejected, status: failed ? 'failed' : 'success' })
      this.calls.delete(callId)
      this.dispatched.delete(callId)
    }
  }

  start(exec: ToolDispatchExecution, emit: Emit) {
    const call = this.calls.get(exec.callId)
    if (!call) return
    this.dispatched.add(exec.callId)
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
    if (result.isError) return
    const { callId, name } = exec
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
      const call = this.calls.get(callId)
      if (call && Number.isInteger(value?.exitCode)) call.exitCode = value.exitCode
      if (call && value?.kind === 'foreground') {
        call.termination = value.timedOut ? 'timeout' : value.aborted ? 'aborted' : value.signal ? 'signal' : undefined
      }
      if (!value?.kind || !['promoted', 'background', 'foreground'].includes(value.kind)) return
      for (const [jobId, job] of this.jobs) {
        if (job.callId !== callId || job.mode || (value.jobId && value.jobId !== jobId)) continue
        job.mode = value.kind === 'foreground' ? 'foreground' : 'background'
        emit('job.mode', { jobId, callId, mode: job.mode, promoted: value.kind === 'promoted', recordOnly: job.recordOnly })
        if (job.mode === 'foreground') this.jobs.delete(jobId)
      }
    }
  }
}
