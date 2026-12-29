import type { Context } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { delegationWorkerId } from '../delegation-id.ts'
import { type JobWait, ToolHistory, WorkflowTools } from './workflow-events-tools.ts'
import { WorkflowModel } from './workflow-events-model.ts'
import { roleFacts } from './workflow-events-role.ts'
import { observeProgress } from './workflow-progress.ts'

export interface WorkflowInfo {
  ticket: string
  segment: string
  directory: string
  /** Pinned when the host schedules a committed event, including a report tail. */
  grant?: string
  afterClosure?: boolean
  dispatchedAt?: string
  startedAt?: string
  type?: string
  path?: string
  level?: string
  workflowVersion?: string
}

type Fields = Record<string, string | number | boolean>

const publicFields = new Set([
  'id', 'at', 'type', 'path', 'level', 'workflowVersion', 'releaseId', 'executionId', 'triggerId', 'commit',
  'mergedAt', 'discoveredAt', 'queuedAt', 'startedAt', 'status', 'reason', 'healthy', 'available',
  'reportStatus', 'authorizedAt', 'receivedAt', 'persistedAt', 'checkedAt', 'reportedAt', 'workerFree', 'resourceFree',
  'ordinal', 'plannedMs',
])

export function grant(dir: string, ticket: string) {
  try {
    if (!lstatSync(dir).isDirectory()) return
    const path = join(dir, 'active-v2.json')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (!stat.isFile() || stat.size > 4096 || stat.nlink !== 1n) return
      if (JSON.parse(readFileSync(fd, 'utf8'))?.ticket === ticket) {
        return { id: `${stat.dev}:${stat.ino}:${stat.ctimeNs}`, at: Number(stat.ctimeMs) }
      }
    } finally { closeSync(fd) }
  } catch (error) {
    // Missing or invalid permission is definitive. An I/O outage must not
    // acknowledge a pending finalization as revoked.
    if (!(error instanceof SyntaxError) && !['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

interface SessionState { tools: WorkflowTools; model: WorkflowModel }
interface Launch {
  owner: symbol
  caller: string
  active: boolean
  callEventId?: string
  facts?: ReturnType<typeof roleFacts>
}
interface Capture {
  owner: symbol
  origins: Map<string, { parent: string; requestedRole?: string }>
  sessions: Map<string, SessionState>
  grant: string
  gap?: { reason: string; fromAt?: string }
  dispatched?: string
  started?: string
  ended?: boolean
}

/** The only path to disk. No history reads, directories or queues in Normal. */
export function installWorkflowEvents(ctx: Context, lookup: (session: string) => WorkflowInfo | undefined,
  validTail?: (info: WorkflowInfo) => boolean, captured?: (info: WorkflowInfo, grant: string) => void) {
  const clock = randomUUID()
  const captures = new Map<string, Capture>()
  const opened = new Set<string>()
  const streams = new Map<string, WorkflowModel>()
  const children = new Map<string, { root: string; owner: symbol; runId: string }>()
  const launches = new AsyncLocalStorage<Launch>()
  // Link a committed report to its own execution, even when other calls overlap.
  const histories = new Map<string, { ticket: string; grant: string; history: ToolHistory }>()
  interface Report { session: string; callEventId: string; tools: WorkflowTools }
  const report = new AsyncLocalStorage<Report>()
  const shellCall = new AsyncLocalStorage<string>()
  const tails = new Map<string, Report & { info: WorkflowInfo; remaining: Set<string>; done: () => void }>()
  let disposed = false
  const now = () => ({ at: new Date().toISOString(), monoMs: performance.now(), clock, timeSource: 'received' })

  function active(info: WorkflowInfo) {
    if (disposed) return
    const dir = join(info.directory, 'observability')
    const key = `${info.ticket}:${info.segment}`
    const previous = captures.get(key)
    let token
    try { token = grant(dir, info.ticket) } catch { /* Fail closed for live writes. */ }
    if (!token || (info.grant && info.grant !== token.id)) {
      // A stale pinned tail cannot invalidate the live capture of a newer grant.
      if (previous && previous.grant !== token?.id) previous.gap ??= { reason: 'inactive', fromAt: new Date().toISOString() }
      return
    }
    if (previous?.grant === token.id && previous.gap?.reason !== 'inactive') return previous
    const capture: Capture = { owner: Symbol(), origins: new Map(), sessions: new Map(), grant: token.id }
    if (previous) capture.gap = previous.gap ?? { reason: 'reauthorized' }
    else if (info.startedAt && token.at > Date.parse(info.startedAt)) capture.gap = { reason: 'late_start', fromAt: info.startedAt }
    captures.set(key, capture)
    return capture
  }

  function write(info: WorkflowInfo, capture: Capture, source: string, kind: string, fields: object) {
    const { ticket, segment } = info
    const runId = randomUUID()
    const start = now()
    const row = (kind: string, data: object, source = 'superagent') => JSON.stringify({ v: 2, source, ticket, segment, grant: capture.grant, kind, id: randomUUID(), offsetMs: null, ...data }) + '\n'
    try {
      const path = join(info.directory, 'observability', 'runtime.jsonl')
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe runtime file')
        const data = { ...start, ...fields } as { at: string; clock?: string; monoMs?: number; timeSource: string }
        if ('at' in fields) {
          data.timeSource = 'event'
          if (source !== 'dsh') {
            delete data.monoMs
            if (!kind.startsWith('ticket.') || Date.parse(data.at) < performance.timeOrigin) delete data.clock
          }
        }
        if (!opened.has(ticket) && stat.size && capture.gap?.reason !== 'write_failed') capture.gap = { reason: 'restart' }
        const { dispatchedAt, startedAt, type, level, path: route, workflowVersion } = info
        const lifecycle = (kind: string, at: string) => row(kind, {
          id: `${ticket}:${segment}:${capture.grant}:${kind}`, timeSource: 'event', at, type, level, path: route, workflowVersion,
          afterClosure: kind === 'ticket.started' && info.afterClosure ? true : undefined,
          clock: Date.parse(at) >= performance.timeOrigin ? clock : undefined,
        })
        let prefix = capture.gap ? row('gap', { ...start, ...capture.gap }) : ''
        if (dispatchedAt && !capture.dispatched) prefix += lifecycle('ticket.dispatched', dispatchedAt)
        if (startedAt && !capture.started) prefix += lifecycle('ticket.started', startedAt)
        appendFileSync(fd, prefix + row('record.start', { ...start, runId }) + row(kind, data, source))
        appendFileSync(fd, row('record.end', { ...now(), runId }))
        opened.add(ticket)
        // Recovery timestamps the interruption only on the next boot. Pin the
        // actual grant once per capture, not on a lookup or on every event.
        if (!capture.started && startedAt && info.grant === capture.grant) captured?.(info, capture.grant)
        capture.dispatched ??= dispatchedAt
        capture.started ??= startedAt
        capture.gap = undefined
      } finally { closeSync(fd) }
      if ((kind === 'tool.end' || (kind === 'tool.result' && 'resultOrigin' in fields && fields.resultOrigin === 'execution'))
        && 'callEventId' in fields) {
        const key = String(fields.callEventId)
        const tail = tails.get(key)
        if (tail?.info === info && tail.remaining.delete(kind) && !tail.remaining.size) {
          tails.delete(key)
          tail.done()
        }
      }
    } catch {
      if (capture.gap?.reason !== 'write_failed') console.warn('SuperAgent: workflow observation write failed; coverage is incomplete')
      capture.gap = { reason: 'write_failed', fromAt: capture.gap?.fromAt ?? start.at }
    }
  }

  function record(info: WorkflowInfo, kind: string, fields: Fields = {}) {
    const capture = active(info)
    if (!capture) return
    const metadata = Object.fromEntries(Object.entries(fields).filter(([key]) => publicFields.has(key)))
    write(info, capture, 'superagent', kind, metadata)
    // A ready report may end the ticket synchronously inside tools/execute. Keep the dispatch through tool/result.
    if (kind === 'ticket.ended') capture.ended = true
  }
  function observe<T>(session: string | undefined, receive: (state: SessionState, emit: (kind: string, data: object) => void, capture: Capture) => T, pinned?: WorkflowInfo) {
    try {
      if (!session || disposed || (pinned && validTail && !validTail(pinned))) return
      const child = children.get(session)
      const info = pinned ?? lookup(child?.root ?? session)
      if (!info) return
      const capture = active(info)
      if (!capture || (child && child.owner !== capture.owner)) return
      let state = capture.sessions.get(session)
      if (!state) {
        let prior = histories.get(session)
        if (prior?.ticket !== info.ticket || prior.grant !== capture.grant) {
          prior = { ticket: info.ticket, grant: capture.grant, history: new ToolHistory() }
          histories.set(session, prior)
        }
        state = { tools: new WorkflowTools(info.afterClosure, prior.history), model: new WorkflowModel() }
        capture.sessions.set(session, state)
      }
      return receive(state, (kind, data) => write(info, capture, 'dsh', kind, {
        session, main: !child, role: child ? 'child' : 'main', runId: kind.startsWith('attempt.') ? child?.runId : undefined, ...data,
      }), capture)
    } catch { console.warn('SuperAgent: workflow signal unavailable') }
  }

  // Optional host plugins; not part of SuperAgent's peer dependencies.
  interface Activation { id: string; runId: string; parentSessionId: string; stopReason?: string }
  interface Signals { 'subagent/start': Activation; 'subagent/end': Activation; 'tool-jobs/wait': JobWait }
  const signals = ctx as unknown as { on<K extends keyof Signals>(name: K, listener: (event: Signals[K]) => void): () => void }
  const hooks = [
    signals.on('tool-jobs/wait', event => {
      observe(event.sessionId, ({ tools }, emit) => tools.wait(event, emit))
    }),
    signals.on('subagent/start', ({ parentSessionId: parent, id: session, runId }) => {
      if (!runId || !session || typeof parent !== 'string' || !parent || children.get(session)?.runId === runId) return
      // Worker tools run on behalf of a side Session on newer hosts. The
      // lifecycle event still names that Session as the durable direct parent.
      const caller = delegationWorkerId(parent) ?? parent
      observe(caller, (_, emit, capture) => {
        const prior = capture.origins.get(session)
        if (prior && prior.parent !== parent) return
        const current = launches.getStore()
        const source = current?.active && (current.caller === caller || current.caller === parent) ? current : undefined
        if (source && source.owner !== capture.owner) return
        const launch = prior ? undefined : source
        // One dispatch creates at most one child. Detached work can still
        // carry its async context; resumes must never claim a sibling's call.
        if (launch) launch.active = false
        if (!prior) capture.origins.set(session, { parent, requestedRole: launch?.facts?.requestedRole })
        capture.sessions.delete(session)
        streams.delete(session)
        children.set(session, { root: children.get(caller)?.root ?? caller, owner: capture.owner, runId })
        emit('agent.start', { session, parent, runId, id: `start:${runId}`, main: false, role: 'child',
          requestedRole: prior?.requestedRole, ...launch?.facts, callEventId: launch?.callEventId })
      })
    }),
    signals.on('subagent/end', ({ parentSessionId: parent, id: session, runId, stopReason }) => {
      if (children.get(session)?.runId !== runId || !runId) return
      observe(session, (_, emit) => emit('agent.end', { parent, runId, id: `end:${runId}`, status: stopReason }))
      children.delete(session)
    }),
    ctx.on('llm/stream', (request, next) => {
      const session = request.sessionId
      if (session) observe(session, ({ model }, emit) => {
        if (model.begin(request, emit)) streams.set(session, model)
      })
      return next()
    }),
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const stream = streams.get(agent.id)
      const first = stream?.frame(frame)
      if (first) observe(agent.id, ({ model }, emit) => {
        if (model === stream) emit('attempt.first', first)
      })
    }),
    ctx.on('session/event', (session, event) => {
      const modelEvent = ['step/start', 'step/end', 'assistant/message', 'assistant/attempt', 'llm/retry', 'llm/retry-started', 'turn/end'].includes(event.type)
      if (!modelEvent && !['tool/call', 'tool/result', 'job/registered', 'job/settled', 'user/message'].includes(event.type)) return
      if (event.type === 'step/end' || event.type.startsWith('assistant/')) streams.delete(session.id)
      let pinned: WorkflowInfo | undefined
      if (event.type === 'tool/result') {
        for (const tail of tails.values()) {
          if (tail.session === session.id && tail.tools.pendingResult(session.id, event) === tail.callEventId) {
            pinned = tail.info
            break
          }
        }
      }
      observe(session.id, ({ model, tools }, emit) => {
        const commit = (kind: string, data: object) => {
          const id = `${session.id}:${event.seq}:${kind}`
          // Re-observing a commit is distinct evidence; don't shadow its original row.
          const replay = 'sourceResultId' in data && data.sourceResultId === id
          emit(kind, { id: replay ? randomUUID() : id, at: new Date(event.time).toISOString(), ...data })
        }
        if (modelEvent) model.observe(event, commit)
        else tools.observe(session.id, event, commit, shellCall.getStore())
        if (event.type === 'turn/end') {
          const info = lookup(session.id)
          const capture = info && captures.get(`${info.ticket}:${info.segment}`)
          if (capture?.ended) capture.sessions.delete(session.id)
        }
      }, pinned)
    }),
    ctx.on('tools/result', (exec, result) => {
      if (['bash', 'pwsh', 'job_output'].includes(exec.name)) observe(exec.agent?.id, ({ tools }, emit) => tools.result(exec, result, emit))
      return undefined
    }),
    ctx.on('tools/execute', (exec, next) => {
      const session = exec.agent?.id
      const start = observe(session, ({ tools }, emit, capture) => {
        const call = tools.start(exec, emit)
        // Nested dispatches (e.g. parallel) may have no standalone tool/call.
        const launch: Launch | undefined = session && (exec.name === 'subagent' || exec.name === 'subagent_fork')
          ? { owner: capture.owner, caller: session, active: true, callEventId: call?.callEventId }
          : undefined
        try {
          if (launch) launch.facts = roleFacts(ctx, exec.arguments)
          if ((call || (exec.parent && exec.name === 'read')) && session && !children.has(session) && !delegationWorkerId(session)) {
            observeProgress(exec, emit)
          }
        } catch { /* Optional metadata must not break dispatch or report settlement. */ }
        return { tools, call, launch }
      })
      const call = start?.call
      const launch = start?.launch
      if (!call && !launch) return next()
      const ended = () => {
        if (launch) launch.active = false
        if (call) observe(session, ({ tools }, emit) => {
          if (tools === start.tools) emit('tool.end', call)
        }, tails.get(call.callEventId)?.info)
      }
      const execute = () => {
        try { return next().finally(ended) } catch (error) { ended(); throw error }
      }
      if (launch) return launches.run(launch, execute)
      if (call?.tool === 'bash' || call?.tool === 'pwsh') return shellCall.run(call.callEventId, execute)
      return session && call?.tool === 'orchestrator_report' ? report.run({ session, callEventId: call.callEventId, tools: start.tools }, execute) : execute()
    }),
  ]
  return {
    record,
    retainReport(info: WorkflowInfo, done: () => void) {
      const current = report.getStore()
      const capture = captures.get(`${info.ticket}:${info.segment}`)
      if (!current || !capture || capture.sessions.get(current.session)?.tools !== current.tools) return
      if (info.grant && info.grant !== capture.grant) return
      const tail = { ...current, info: { ...info, grant: capture.grant }, remaining: new Set(['tool.end', 'tool.result']), done }
      tails.set(current.callEventId, tail)
      return () => tails.get(current.callEventId) === tail && tails.delete(current.callEventId)
    },
    dispose() {
      if (disposed) return
      disposed = true
      tails.clear()
      histories.clear()
      captures.clear()
      streams.clear()
      children.clear()
      opened.clear()
      hooks.forEach(dispose => dispose())
    },
  }
}
