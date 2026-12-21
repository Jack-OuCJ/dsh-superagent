/** Human-entered receipts and pilot reviews are append-only facts, not instructions to the local Source. */
import { z } from 'zod'
import type { FeedbackAction, FeedbackHistory } from './feedback.ts'

const label = z.string().trim().min(1).max(256)
const version = { version: label, workflow: label }
export const mergeFields = { ...version, action: z.literal('merge'), mergedAt: z.iso.datetime({ offset: true }) }
export const reviewFields = { ...version, action: z.literal('review'),
  verdict: z.enum(['inactive', 'watch', 'retain', 'adjust', 'rollback', 'resample']),
  // Bind a favorable review to the last serious incident the operator actually reviewed, including across tabs.
  resampledAfter: z.number().int().nonnegative().optional(),
}

/** Called in the same transaction as the append, after exact replay detection. */
export function reviewConflict(current: FeedbackHistory, action: FeedbackAction): string | undefined {
  if (action.action !== 'merge' && action.action !== 'review') return
  if (!current.ticket) return 'Link an implementation Ticket first'
  const merge = current.events.findLast(event => event.action === 'merge')
  if (action.action === 'merge') {
    if (Date.parse(action.mergedAt) < Date.parse(action.asOf)) return 'Merge predates the original evidence'
    if (merge && Date.parse(action.mergedAt) <= Date.parse(merge.mergedAt)) return 'Expected a later merge receipt'
    if (current.events.some(event => event.action === 'merge' && event.version === action.version)) return 'Revision already recorded'
    return
  }
  if (!merge || action.version !== merge.version || action.workflow !== merge.workflow) return 'Review does not match the current merge'
  const last = current.events.findLast(event => event.action === 'review')
  if (Date.parse(action.asOf) < Date.parse(merge.mergedAt) || (last && Date.parse(action.asOf) < Date.parse(last.asOf))) return 'Stale report'
  const incident = current.events.findLast(event => event.action === 'review' && event.verdict === 'rollback')
  if (incident && (action.verdict === 'retain' || action.verdict === 'adjust')
    && (incident.at !== action.resampledAfter || Date.parse(action.asOf) <= Date.parse(incident.asOf))) {
    return 'Reopen history and resample after independent review'
  }
}
