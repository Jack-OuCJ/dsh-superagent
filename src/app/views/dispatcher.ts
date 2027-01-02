import type { Context } from '@deepseek-ai/cordis'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { latestReport, ticketStage, type Ticket, type TicketStage } from '../../core/index.ts'
import { DISPATCHER_PRESET } from '../../dispatcher.ts'
import type { SourceContext } from '../../sources/host.ts'
import { dispatcherOf, LOCAL, ownThreads } from '../../sources/local.ts'
import type { Store } from '../store.ts'
import type { ApiResponse, DispatcherDetail, DispatcherTicket } from '../api.ts'
import { WORKER_PRESET } from '../sessions.ts'
import { ticketSessionId } from './records.ts'

/** DSH 0.3 prefers the live Session, or leases a replay-validated read-only snapshot without resuming an Agent. */
interface Observation extends Disposable {
  header: SessionHeader
  revision?: string
  cursor: number
  inheritedEventCount: number
  data: {
    getState(key: 'agentPreset'): { value: unknown; meta: { error: boolean } } | undefined
    readEvents(from: number, to: number): Promise<readonly { type: string; data: unknown }[]>
  }
}
export interface SessionQuery {
  observeSession(id: string, options: { projectionMode: 'none'; signal: AbortSignal }): Promise<Observation>
}
function matches(session: Observation, id: string, preset: string) {
  const selected = session.data.getState('agentPreset')
  return session.header.id === id && !session.header.parentSession && !!session.header.cwd
    && selected && !selected.meta.error && selected.value === preset
}

const Write = z.object({ todos: z.array(z.object({ content: z.string(), status: z.enum(['pending', 'in_progress', 'completed']) })) })
/** Stop at the latest whole-list write, even an explicit clear. Only later turn starts make that list previous. */
async function progress(worker: Observation, signal: AbortSignal): Promise<DispatcherTicket['progress']> {
  let previous = false
  for (let end = worker.cursor + 1; end > worker.inheritedEventCount;) {
    signal.throwIfAborted()
    const from = Math.max(end - 128, worker.inheritedEventCount)
    const events = await worker.data.readEvents(from, end)
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!
      if (event.type === 'turn/start') previous = true
      if (event.type === 'todo/write') {
        const { todos } = Write.parse(event.data)
        return todos.length ? { previous, todos } : undefined
      }
    }
    end = from
  }
}

/** Only retain derived lists. A persistence revision is comparable within one backend instance and Session id. */
interface ColdProgress { backend: symbol; revision: string; progress: DispatcherTicket['progress'] }

interface ProgressHost {
  query(): SessionQuery
  persistence(): Pick<Context['sessionPersistence'], 'stat' | 'identity'>
  cold(id: SessionId): boolean
  originatingTickets: Store['read']['originatingTickets']
}

/** One read-only view per HTTP registration. Cache only verified, revision-bound cold Worker lists. */
export class DispatcherProgress {
  private readonly cold = new Map<string, ColdProgress>()
  private readonly dispatchers = new Map<string, { backend: symbol; revision: string }>()
  constructor(private readonly host: ProgressHost) {}

  /** False means ineligible or deleted. Undefined means we could not verify the Session. */
  async isDispatcher(id: string, signal: AbortSignal): Promise<boolean | undefined> {
    try {
      // An all-Session header poll must not replay every historical dispatch log. Never use a
      // cached preset for a live Session or after a backend, header or revision change.
      const cached = this.dispatchers.get(id), persistence = this.host.persistence(), session = id as SessionId
      if (cached && cached.backend === persistence.identity && this.host.cold(session)) {
        const current = await persistence.stat(session, { signal })
        if (current?.revision === cached.revision && current.header.id === id && current.header.cwd
          && !current.header.parentSession && this.host.cold(session)) return true
      }
      using dispatcher = await this.host.query().observeSession(id, { projectionMode: 'none', signal })
      if (dispatcher.data.getState('agentPreset')?.meta.error) return undefined
      if (!matches(dispatcher, id, DISPATCHER_PRESET)) return false
      if (dispatcher.revision !== undefined && this.host.cold(session)) {
        this.dispatchers.set(id, { backend: persistence.identity, revision: dispatcher.revision })
        if (this.dispatchers.size > 512) this.dispatchers.delete(this.dispatchers.keys().next().value!)
      }
      return true
    } catch (error) {
      signal.throwIfAborted()
      return (error as { code?: string } | undefined)?.code === 'session/not-found' ? false : undefined
    }
  }

  async read(source: Pick<SourceContext, 'state' | 'triggers' | 'threads'>, id: string, detail: DispatcherDetail,
    signal: AbortSignal): Promise<ApiResponse<'GET dispatchers/:id/progress'> | undefined> {
    if (!await this.isDispatcher(id, signal)) return
    // Subscriptions route replies; removing one must not erase the dispatch's history.
    const owned = new Set(ownThreads(source, id).map(thread => `${LOCAL}:${thread}`))
    const counts = { open: 0, person: 0, total: 0 }
    const records = []
    for (const { id: ticketId, triggerId, ticket } of this.host.originatingTickets([...owned], detail === '1')) {
      const origin = source.triggers.get(triggerId), thread = origin?.channel?.thread
      if (!thread || !owned.has(thread) || dispatcherOf(origin) !== id || source.threads.get(thread)?.context?.includes(ticketId)) continue
      counts.total++
      if (!ticket) continue
      const stage = ticketStage(ticket)
      if (stage.stage !== 'ended') counts.open++
      if (stage.stage === 'person') counts.person++
      records.push({ ticket, stage })
    }
    if (detail === '0') return counts
    const tickets = []
    // A prepared observation may pin a large log. Release it before opening the next Worker.
    for (const { ticket, stage } of records) {
      if (signal.aborted) return
      tickets.push(await this.row(ticket, stage, signal))
    }
    return { ...counts, tickets }
  }

  async row(ticket: Ticket, stage: TicketStage, signal: AbortSignal): Promise<DispatcherTicket> {
    const { id, title, updatedAt, ended } = ticket
    const sessionId = ticketSessionId(ticket)
    const reason = stage.stage !== 'person' ? undefined : stage.action === 'answer' ? ticket.attention?.question
      : stage.action === 'delivery' ? ticket.delivery?.error
      : stage.action === 'blocked' || stage.action === 'failed' ? latestReport(ticket)?.summary : undefined
    const result = { id, ticketNumber: ticket.ticketNumber, title, updatedAt, ...stage, ...reason && { reason }, ...ended && { outcome: ended.outcome } }
    if (!sessionId) return result
    try {
      const cached = this.cold.get(sessionId), persistence = this.host.persistence()
      const workerId = sessionId as SessionId
      if (cached && cached.backend === persistence.identity && this.host.cold(workerId)) {
        const current = await persistence.stat(workerId, { signal })
        if (current?.revision === cached.revision && current.header.id === workerId && current.header.cwd === ticket.execution?.directory
          && this.host.cold(workerId)) return { ...result, sessionId, progress: cached.progress }
      }
      using worker = await this.host.query().observeSession(sessionId, { projectionMode: 'none', signal })
      if (!matches(worker, sessionId, WORKER_PRESET) || worker.header.cwd !== ticket.execution?.directory) {
        return { ...result, progress: 'unavailable' }
      }
      const list = await progress(worker, signal).catch(() => 'unavailable' as const)
      // Don't cache a transient read failure or let a single oversized list exhaust the cache budget.
      if (worker.revision !== undefined && list !== 'unavailable' && JSON.stringify(list ?? null).length <= 16_384) {
        this.cold.set(sessionId, { backend: persistence.identity, revision: worker.revision, progress: list })
        if (this.cold.size > 512) this.cold.delete(this.cold.keys().next().value!)
      }
      return { ...result, sessionId, progress: list }
    } catch { return { ...result, progress: 'unavailable' } }
  }
}
