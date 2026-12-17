import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type JobWait, WorkflowTools } from './workflow-events-tools.ts'
import { WorkflowModel } from './workflow-events-model.ts'

export interface WorkflowInfo {
  ticket: string
  segment: string
  directory: string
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

function grant(dir: string, ticket: string) {
  try {
    if (!lstatSync(dir).isDirectory()) return
    const path = join(dir, 'active-v2.json')
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 4096 || stat.nlink !== 1) return
    if (JSON.parse(readFileSync(path, 'utf8')).ticket === ticket) return { id: `${stat.ino}:${stat.ctimeMs}`, at: Math.floor(stat.ctimeMs) }
  } catch { /* Absent, unreadable or malformed grants are inactive. */ }
}

interface SessionState { tools: WorkflowTools; model: WorkflowModel }
interface Capture {
  sessions: Map<string, SessionState>
  grant: string
  gap?: { reason: string; fromAt?: string }
  dispatched?: string
  started?: string
  ended?: boolean
}

/** The only path to disk. No history reads, directories or queues in Normal. */
export function installWorkflowEvents(ctx: Context, lookup: (session: string) => WorkflowInfo | undefined) {
  const clock = randomUUID()
  const captures = new Map<string, Capture>()
  const opened = new Set<string>()
  const streams = new Map<string, WorkflowModel>()
  const children = new Map<string, { root: string; runId: string }>()
  let disposed = false
  const now = () => ({ at: new Date().toISOString(), monoMs: performance.now(), clock, timeSource: 'received' })

  function active(info: WorkflowInfo) {
    if (disposed) return
    const dir = join(info.directory, 'observability')
    const key = `${info.ticket}:${info.segment}`
    const previous = captures.get(key)
    const token = grant(dir, info.ticket)
    if (!token) {
      if (previous) previous.gap ??= { reason: 'inactive', fromAt: new Date().toISOString() }
      return
    }
    if (previous?.grant === token.id && previous.gap?.reason !== 'inactive') return previous
    const capture: Capture = { sessions: new Map(), grant: token.id }
    if (previous) capture.gap = previous.gap ?? { reason: 'reauthorized' }
    else if (info.startedAt && token.at > Date.parse(info.startedAt)) capture.gap = { reason: 'late_start', fromAt: info.startedAt }
    captures.set(key, capture)
    return capture
  }

  function write(info: WorkflowInfo, capture: Capture, source: string, kind: string, fields: object) {
    const { ticket, segment } = info
    const runId = randomUUID()
    const start = now()
    const row = (kind: string, data: object, source = 'superagent') => JSON.stringify({ v: 2, source, ticket, segment, kind, id: randomUUID(), offsetMs: null, ...data }) + '\n'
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
          id: `${ticket}:${segment}:${kind}`, timeSource: 'event', at, type, level, path: route, workflowVersion,
          clock: Date.parse(at) >= performance.timeOrigin ? clock : undefined,
        })
        let prefix = capture.gap ? row('gap', { ...start, ...capture.gap }) : ''
        if (dispatchedAt && !capture.dispatched) prefix += lifecycle('ticket.dispatched', dispatchedAt)
        if (startedAt && !capture.started) prefix += lifecycle('ticket.started', startedAt)
        appendFileSync(fd, prefix + row('record.start', { ...start, runId }) + row(kind, data, source))
        appendFileSync(fd, row('record.end', { ...now(), runId }))
        opened.add(ticket)
        capture.dispatched ??= dispatchedAt
        capture.started ??= startedAt
        capture.gap = undefined
      } finally { closeSync(fd) }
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
  function observe<T>(session: string | undefined, receive: (state: SessionState, emit: (kind: string, data: object) => void) => T) {
    try {
      if (!session || disposed) return
      const child = children.get(session)
      const info = lookup(child?.root ?? session)
      if (!info) return
      const capture = active(info)
      if (!capture) return
      let state = capture.sessions.get(session)
      if (!state) capture.sessions.set(session, state = { tools: new WorkflowTools(), model: new WorkflowModel() })
      return receive(state, (kind, data) => write(info, capture, 'dsh', kind, { session, main: !child, role: child ? 'child' : 'main', ...data }))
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
      if (!runId || !session) return
      observe(parent, (_, emit) => {
        children.set(session, { root: children.get(parent)?.root ?? parent, runId })
        emit('agent.start', { session, parent, runId, id: `start:${runId}`, main: false, role: 'child' })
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
      observe(session.id, ({ model, tools }, emit) => {
        const commit = (kind: string, data: object) => emit(kind, {
          id: `${session.id}:${event.seq}:${kind}`, at: new Date(event.time).toISOString(), ...data,
        })
        if (modelEvent) model.observe(event, commit)
        else tools.observe(session.id, event, commit)
        if (event.type === 'turn/end') {
          const info = lookup(session.id)
          const capture = info && captures.get(`${info.ticket}:${info.segment}`)
          if (capture?.ended) capture.sessions.delete(session.id)
        }
      })
    }),
    ctx.on('tools/result', (exec, result) => {
      if (['bash', 'pwsh', 'job_output'].includes(exec.name)) observe(exec.agent?.id, ({ tools }, emit) => tools.result(exec, result, emit))
      return undefined
    }),
    ctx.on('tools/execute', (exec, next) => {
      const session = exec.agent?.id
      const start = observe(session, ({ tools }, emit) => ({ tools, call: tools.start(exec, emit) }))
      const call = start?.call
      if (!call) return next()
      const ended = () => observe(session, ({ tools }, emit) => {
        if (tools === start.tools) emit('tool.end', call)
      })
      try { return next().finally(ended) } catch (error) { ended(); throw error }
    }),
  ]
  return {
    record,
    dispose() {
      if (disposed) return
      disposed = true
      captures.clear()
      streams.clear()
      children.clear()
      opened.clear()
      hooks.forEach(dispose => dispose())
    },
  }
}
