/** Panel decisions about one optimization, distinct from the local Source's executable requests. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { key } from '../core/index.ts'
import { KV } from '../kv.ts'
import { LOCAL, dispatchLocal, localTrigger } from '../sources/local.ts'
import type { SourceContext } from '../sources/host.ts'
import { mergeFields, reviewConflict, reviewFields } from './feedback-review.ts'
import type { Store } from './store.ts'

const Id = z.string().regex(/^OPT-[0-9a-f]{64}$/)
// The panel supplies a de-identified summary. Reject obvious credentials rather than persisting them verbatim.
const credentials = /\b(?:bearer\s+\S+|(?:password|token|api[_-]?key)\s*[:=]\s*\S+|gh[pousr]_\w{20,}|github_pat_\w+)|-----BEGIN [\w ]*PRIVATE KEY-----/i
const summary = z.string().max(2048).trim().min(1).refine(text => !credentials.test(text), 'Remove credentials before saving')
const sample = { evidence: summary, asOf: z.union([z.iso.date(), z.iso.datetime({ offset: true })]) }
const Action = z.discriminatedUnion('action', [
  z.strictObject({ ...sample, ...mergeFields }),
  z.strictObject({ ...sample, ...reviewFields }),
  z.strictObject({ ...sample, action: z.literal('observe') }),
  z.strictObject({ ...sample, action: z.literal('ignore') }),
  z.strictObject({ ...sample, action: z.literal('link'), ticket: z.string().trim().min(1).max(256) }),
  z.strictObject({ ...sample, action: z.literal('confirm'), scope: summary, confirmed: z.literal(true) }),
])

/** A referenced Ticket is missing, or a competing association already owns this optimization. */
export class FeedbackError extends Error { constructor(readonly status: 404 | 409, message: string) { super(message) } }
export type FeedbackAction = z.infer<typeof Action>
export interface FeedbackHistory {
  events: (FeedbackAction & { at: number })[]
  ticket?: string
  trigger?: string
}

export function feedback(store: Store, id: string): FeedbackHistory {
  const result: FeedbackHistory = store.get(KV.feedback.history(Id.parse(id))) ?? { events: [] }
  // The Trigger may have committed before the HTTP response or KV append was lost. Its Thread is always the optimization id.
  const trigger = key(LOCAL, id)
  const disposition = store.triggers.disposition(trigger)
  if (disposition && !disposition.filtered) {
    result.trigger = trigger
    const ticket = (disposition.decisionId && store.decisions.get(disposition.decisionId)?.ticketId) || disposition.fanout[0]
    if (ticket) result.ticket = ticket
  } else if (!result.ticket) {
    const ticket = store.read.optimizationTicket(id)
    if (ticket) result.ticket = ticket
  }
  return result
}

export async function recordFeedback(store: Store, id: string, body: unknown, local: () => SourceContext): Promise<FeedbackHistory> {
  let action = Action.parse(body)
  const title = `Optimization ${id}`
  if (action.action === 'confirm') {
    const current = feedback(store, id)
    if (current.ticket && !current.trigger) {
      // Existing work only gains evidence. No scope was sent to that Ticket.
      action = { action: 'link', ticket: current.ticket, asOf: action.asOf, evidence: action.evidence }
    } else if (!current.trigger) {
      // Only the scope the person entered is executable. A report (including its evidence and dates) is never a command.
      const trigger = await dispatchLocal(local(), { title, body: action.scope }, id)
      if (!trigger) throw new FeedbackError(409, 'The local Source is off')
    }
  }
  // Re-read after the asynchronous Source boundary: other decisions may have committed while it was in flight.
  return store.atomic(() => {
    const result = feedback(store, id)
    if (action.action === 'confirm') {
      // The original Trigger, not the last click, owns the scope even before its first KV append.
      const sent = result.trigger && store.triggers.get(result.trigger)
      if (!sent || sent.text !== localTrigger({ title, body: action.scope }, id, sent.at).text)
        throw new FeedbackError(409, 'No matching implementation scope was dispatched')
    }
    if (action.action === 'link') {
      if (result.trigger && !result.ticket) throw new FeedbackError(409, 'Implementation dispatch is awaiting routing')
      if (!store.tickets.get(action.ticket)) throw new FeedbackError(404, 'Ticket not found')
      if (result.ticket && result.ticket !== action.ticket) throw new FeedbackError(409, 'Optimization already linked to another Ticket')
      result.ticket = action.ticket
    }
    if (!result.events.some(({ at: _, ...event }) => isDeepStrictEqual(event, action))) {
      const conflict = reviewConflict(result, action)
      if (conflict) throw new FeedbackError(409, conflict)
      result.events.push({ ...action, at: Date.now() })
      store.set(KV.feedback.history(id), result)
    }
    return result
  })
}
