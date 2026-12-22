/** The Watchdog sees facts, not tools, Session messages or provider error bodies. Only the Executor acts. */
import { deliveredSinceReport, holdsInputs, key, latestAssignment, liveTicket, type Ticket } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import { KV } from '../kv.ts'

export const retryLimit = 3
export interface RecoveryState {
  assignment: string
  attempts: number
  action: 'launch' | 'step' | 'wake' | 'restart' | 'reconcile'
  at: string
  modelRecoveredAt?: string
}

/** A backoff must not outlive the mandate, a new version or new business evidence. */
export function version(ticket: Ticket): string {
  return key(deliveryVersion(ticket), JSON.stringify(checkpoint(ticket)))
}

export function deliveryVersion(ticket: Ticket): string {
  return key(ticket.execution?.repository ?? '', JSON.stringify(ticket.mandate), String(ticket.acceptance?.revision),
    JSON.stringify(ticket.acceptance?.items.map(item => [item.id, item.revision, item.pull?.sha ?? item.fingerprint])),
    JSON.stringify(ticket.review))
}

const checkpoint = (ticket: Ticket) => ticket.checkpoint ?? ticket.acceptance?.checkpoint

export function held(ticket: Ticket): boolean {
  const assignment = latestAssignment(ticket), report = assignment?.report
  const since = deliveredSinceReport(assignment)
  return !liveTicket(ticket) || !!ticket.releaseId || holdsInputs(ticket)
    || (!since && (report?.state === 'ready' || report?.state === 'waiting'))
}

/** A restart replaces the Assignment, not the failure cycle. A manual retry deliberately starts another one. */
export function recoveryState(store: Pick<Store, 'get'>, ticket: Ticket) {
  const state = store.get(KV.watchdog(ticket.id))
  return state && state.assignment === latestAssignment(ticket)?.id ? state : undefined
}

/** Reserve before starting asynchronous work. Each action consumes the same consecutive failure budget. */
export function reserveRecovery(store: Pick<Store, 'get' | 'set'>, ticket: Ticket, action: RecoveryState['action'],
  assignment = latestAssignment(ticket)!.id): number | undefined {
  const previous = recoveryState(store, ticket)
  const attempts = (previous?.attempts ?? 0) + 1
  if (attempts > retryLimit) return
  store.set(KV.watchdog(ticket.id), { assignment, attempts, action, at: new Date().toISOString(), modelRecoveredAt: previous?.modelRecoveredAt })
  return attempts
}

export function modelRecovered(store: Pick<Store, 'get' | 'set'>, ticket: Ticket) {
  const state = recoveryState(store, ticket)
  if (state?.attempts) store.set(KV.watchdog(ticket.id), { ...state, attempts: 0, modelRecoveredAt: new Date().toISOString() })
}

/** Silence is a reason to inspect, never authorization to wake, interrupt or replay. */
export function supervision(store: Pick<Store, 'tickets' | 'get'>,
  activeWork: (id: string) => boolean) {
  let next = 0, lastAlert: string | undefined
  const checked = new Map<string, number>()
  return (paused: boolean) => {
    const time = Date.now()
    if (time < next && (!paused || !lastAlert)) return lastAlert
    next = time + 60_000
    const live = new Set<string>(), alerts: string[] = []
    for (const ticket of store.tickets.open()) {
      const assignment = latestAssignment(ticket)
      if (assignment?.state !== 'running' || paused) continue
      // An idle Worker can still be waiting for a CI checkpoint. Its deadline is
      // observable, but does not itself authorize a new turn.
      if (held(ticket) && !(assignment.report?.state === 'waiting' && !holdsInputs(ticket) && ticket.checkpoint?.wait)) continue
      live.add(assignment.id)
      if (activeWork(ticket.id)) { checked.set(assignment.id, time); continue }
      const point = checkpoint(ticket)
      const evidence = [assignment.startedAt ?? assignment.createdAt, assignment.deliveredAt, point?.verifiedAt]
        .filter((at): at is string => !!at).sort().at(-1)!
      const due = point?.wait ? Date.parse(point.wait.nextCheckAt) : Date.parse(evidence) + 30 * 60_000
      if (time < Math.max(due, (checked.get(assignment.id) ?? 0) + 30 * 60_000)) continue
      const model = recoveryState(store, ticket)?.modelRecoveredAt
      alerts.push(`${ticket.id}: last evidence ${evidence}${model ? `, model responded ${model}` : ''}; check the checkpoint and pending work`)
    }
    for (const id of checked.keys()) if (!live.has(id)) checked.delete(id)
    lastAlert = alerts.length ? alerts.join('; ') : undefined
    return lastAlert
  }
}
