/** Human-entered receipts and pilot reviews are append-only facts, not instructions to the local Source. */
import { UserError } from '../core/errors.ts'
import { z } from 'zod'
import type { FeedbackAction, FeedbackHistory } from './feedback.ts'

const label = z.string().trim().min(1).max(256)
const version = { version: label, workflow: label }
const samples = z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(30)
export const mergeFields = { ...version, incidentSamples: samples.optional(), action: z.literal('merge'), mergedAt: z.iso.datetime({ offset: true }) }
export const reviewFields = { ...version, action: z.literal('review'),
  verdict: z.enum(['inactive', 'watch', 'retain', 'adjust', 'rollback', 'resample']),
  samples,
  // pilot.py carries the history ID and flags incomplete independent review as a resample violation.
  resampling: z.strictObject({
    incidentAt: z.int().nonnegative(), historyId: label, violations: z.array(label).length(0),
    cuts: z.array(z.iso.datetime({ offset: true })).length(4), decision: z.enum(['expand', 'hold']),
  }).optional(),
}

/** Called in the same transaction as the append, after exact replay detection. */
export function checkReview(id: string, current: FeedbackHistory, action: FeedbackAction): void {
  if (action.action !== 'merge' && action.action !== 'review') return
  if (!current.ticket) throw new UserError('feedbackLink')
  const merge = current.events.findLast(event => event.action === 'merge')
  if (action.action === 'merge') {
    if (Date.parse(action.mergedAt) < Date.parse(action.asOf)) throw new UserError('feedbackMerge')
    if (merge && Date.parse(action.mergedAt) <= Date.parse(merge.mergedAt)) throw new UserError('feedbackMerge')
    if (current.events.some(event => event.action === 'merge' && event.version === action.version)) throw new UserError('feedbackMerge')
    return
  }
  if (!merge || action.version !== merge.version || action.workflow !== merge.workflow) throw new UserError('feedbackVersion')
  const last = current.events.findLast(event => event.action === 'review')
  if (Date.parse(action.asOf) < Date.parse(merge.mergedAt) || (last && Date.parse(action.asOf) < Date.parse(last.asOf))) throw new UserError('feedbackStale')
  const incident = current.events.findLast(event => event.action === 'review' && event.verdict === 'rollback')
    ?? current.events.find(event => event.action === 'merge' && event.incidentSamples)
  if (action.verdict !== 'retain' && action.verdict !== 'adjust') return
  if (new Set(action.samples).size !== 30) throw new UserError('feedbackResample')
  if (!incident) return
  const prior = incident.action === 'review' ? incident.samples : incident.action === 'merge' ? incident.incidentSamples : undefined
  const proof = action.resampling
  const cuts = proof?.cuts.map(Date.parse)
  if (!proof || !cuts || proof.incidentAt !== incident.at || proof.historyId !== id
    || (proof.decision === 'expand') !== (action.verdict === 'retain')
    || cuts[1]! < Date.parse(merge.mergedAt) || cuts[0]! <= Date.parse(incident.asOf) || cuts[3]! > Date.parse(action.asOf)
    || cuts.some((cut, i) => i > 0 && cut <= cuts[i - 1]!)
    || prior?.some(hash => action.samples.includes(hash))) throw new UserError('feedbackResample')
}
