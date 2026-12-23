import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { z } from 'zod'
import { latestAssignment, type Ticket } from '../../core/index.ts'
import { KV } from '../../kv.ts'
import type { ApiResponse } from '../api.ts'
import type { Store } from '../store.ts'
import { followupSegment, pendingKey, readWorkflowFile, workflowPermission } from '../workflow-finalization.ts'

// finalize.py emits one projection, not an imported pilot report or replay sample.
const timestamp = z.iso.datetime()
const verdict = z.enum(['pass', 'fail', 'blocked', 'skipped'])
const review = z.object({
  first: verdict.nullable(), rounds: z.int().nonnegative(), results: z.partialRecord(verdict, z.int().positive()),
}).refine(({ first, rounds, results }) =>
  rounds === Object.values(results).reduce((sum, count) => sum + count, 0) &&
  (first === null ? rounds === 0 : !!results[first]))
const seconds = z.number().nullish()
const Metrics = z.strictObject({
  ticket: z.string(), segment: z.string(), status: z.literal('completed'), partial: z.boolean(), issues: z.array(z.string()),
  startedAt: timestamp.nullable(), readyAt: timestamp.nullable(), endedAt: timestamp.nullable(),
  outcome: z.enum(['completed', 'merged']).nullable(), deliveryMs: z.number().nonnegative().nullable(), firstReview: verdict.nullable(),
  checks: z.object({ review }).nullable(),
  workflow: z.string().nullish(), level: z.string().nullish(), path: z.string().nullish(), stage_seconds: z.unknown().optional(),
  elapsed_seconds: seconds, waiting_seconds: seconds, unpaused_seconds: seconds, unobserved_seconds: seconds,
})

const Fact = z.strictObject({
  ticket: z.string(), grant: z.string().regex(/^\d+:\d+:\d+$/), segment: z.string().regex(/^[\w.:-]{1,128}$/),
  dispatchedAt: timestamp.optional(), startedAt: timestamp.optional(), readyAt: timestamp.optional(), endedAt: timestamp.optional(),
  outcome: z.enum(['completed', 'merged', 'stopped', 'closed', 'dropped']).optional(),
  missingTail: z.boolean(), provisional: z.boolean().optional(),
})

function projection(store: Store, ticket: Ticket, grant: string) {
  const { id } = ticket, assignment = latestAssignment(ticket), closed = store.get(KV.workflow.closed(id))
  if (!assignment || closed?.assignment !== assignment.id) return
  const out = join(ticket.execution!.directory, 'observability')
  const facts = new Map<string, z.infer<typeof Fact>>()
  for (const line of readWorkflowFile(join(out, 'finalizations.jsonl')).trim().split('\n')) {
    const fact = Fact.parse(JSON.parse(line))
    if (fact.ticket !== id || !(fact.readyAt || fact.endedAt) || !!fact.outcome !== !!fact.endedAt) throw new Error('Invalid finalization')
    if (fact.grant !== grant) continue
    if (facts.has(fact.segment)) throw new Error('Duplicate finalization')
    facts.set(fact.segment, fact)
  }
  // A followed PR can receive more work on the same Assignment. Tail callbacks may
  // finish out of order, so follow the host's delivered-input cursor, not file order.
  let latest = facts.get(assignment.id), start = assignment.startedAt
  for (const input of ticket.inputs.slice(0, closed.inputs)) {
    const followup = followupSegment(assignment.id, input)
    if (!followup) continue
    const { segment, startedAt } = followup, next = facts.get(segment)
    if (next) { latest = next; start = startedAt }
    else if (latest?.readyAt && (startedAt > latest.readyAt ||
      (startedAt === latest.readyAt && store.get(pendingKey({ ticket: id, segment, grant }))))) latest = undefined
  }
  if (!latest) return
  // A subsequent ready notification can replace report.at, but not the first ready fact.
  if (latest.provisional || latest.startedAt !== start ||
    (latest.readyAt && (!assignment.report || latest.readyAt > assignment.report.at)) ||
    (latest.endedAt && (latest.outcome !== ticket.ended?.outcome || Date.parse(latest.endedAt) !== Date.parse(ticket.ended!.at)))) {
    throw new Error('Unconfirmed finalization')
  }
  const summary = Metrics.parse(JSON.parse(readWorkflowFile(join(out, 'metrics.json'))))
  if (summary.ticket !== id) throw new Error('Wrong ticket')
  if (summary.segment !== latest.segment) return // The new projection may still be pending.
  if (summary.startedAt !== (latest.startedAt ?? null) || summary.readyAt !== (latest.readyAt ?? null) ||
    summary.endedAt !== (latest.endedAt ?? null) || summary.outcome !== (latest.outcome ?? null) ||
    summary.partial !== !!summary.issues.length || summary.issues.includes('simulation') ||
    latest.missingTail !== summary.issues.includes('missing_tail') ||
    (summary.checks === null) !== summary.issues.includes('missing_manual') ||
    summary.firstReview !== (summary.checks?.review.first ?? null) ||
    (summary.deliveryMs !== null && (!start || !latest.readyAt || summary.deliveryMs !== Date.parse(latest.readyAt) - Date.parse(start)))) {
    throw new Error('Inconsistent projection')
  }
  return summary
}

export async function retrospective(store: Store): Promise<ApiResponse<'GET retrospective'>> {
  const review = { pass: 0, fail: 0, blocked: 0 }, times: number[] = []
  let complete = 0, partial = 0, missing = 0, failed = 0, visited = 0
  for (const { id, directory } of store.read.retrospectiveTickets()) {
    if (visited++ % 16 === 15) await setImmediate()
    try {
      const token = workflowPermission(directory, id)
      if (!token) continue
      const ticket = store.tickets.get(id)
      if (ticket?.execution?.directory !== directory || ticket.releaseId ||
        (ticket.ended?.outcome !== 'completed' && ticket.ended?.outcome !== 'merged')) continue
      let summary, invalid = false
      try { summary = projection(store, ticket, token.id) }
      catch (error) { invalid = (error as NodeJS.ErrnoException).code !== 'ENOENT' }
      if (workflowPermission(directory, id)?.id !== token.id) continue
      if (invalid) { failed++; continue }
      if (!summary) { missing++; continue }
      if (summary.partial) { partial++; continue }
      complete++
      if (summary.deliveryMs !== null) times.push(summary.deliveryMs)
      const first = summary.firstReview
      if (first === 'pass' || first === 'fail' || first === 'blocked') review[first]++
    } catch (error) {
      // Removed workspaces no longer authorize a read.
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) failed++
    }
  }
  times.sort((a, b) => a - b)
  const rank = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null
  return { complete, partial, missing, failed, delivery: { count: times.length, p50Ms: rank(.5), p90Ms: rank(.9) }, review }
}
