import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { z } from 'zod'
import { latestAssignment, type Assignment, type Ticket } from '../../core/index.ts'
import { KV } from '../../kv.ts'
import type { ApiResponse } from '../api.ts'
import type { Store } from '../store.ts'
import { followupSegment, pendingKey, readWorkflowFile, workflowPermission } from '../workflow-finalization.ts'
import { WorkflowStage } from '../workflow-progress.ts'

// finalize.py emits one projection, not an imported pilot report or replay sample.
const timestamp = z.iso.datetime()
const verdict = z.enum(['pass', 'fail', 'blocked', 'skipped'])
const review = z.object({
  first: verdict.nullable(), rounds: z.int().nonnegative(), results: z.partialRecord(verdict, z.int().positive()),
}).refine(({ first, rounds, results }) =>
  rounds === Object.values(results).reduce((sum, count) => sum + count, 0) &&
  (first === null ? rounds === 0 : !!results[first]))
const confidence = z.strictObject({
  state: z.enum(['verified', 'partial', 'unknown']), reasons: z.array(z.string().trim().min(1)),
}).refine(({ state, reasons }) => (state === 'verified') === (reasons.length === 0))
const grantId = z.string().regex(/^\d+:\d+:\d+$/), segmentId = z.string().regex(/^[\w.:-]{1,128}$/)
const legacyEpisode = z.strictObject({
  grant: grantId, segments: z.array(segmentId).min(1), level: z.enum(['L0', 'L1', 'L2', 'L3', 'L4']).nullable(),
  startedAt: timestamp.nullable(), readyAt: timestamp.nullable(), deliveryMs: z.number().nonnegative().nullable(),
  review: review.strict(), confidence: z.strictObject({
    delivery: confidence, stages: confidence, review: confidence, agents: confidence, overhead: confidence,
  }),
})
const Episode = z.union([legacyEpisode, legacyEpisode.extend({
  deliveryPolicyVersion: z.literal(2), reviewMode: z.enum(['self', 'single', 'dual']),
  selfCheck: z.enum(['pass', 'missing', 'fail', 'blocked', 'not_required']),
  selfCheckRef: z.string().regex(/^[a-f0-9]{16}$/).nullish(), reviewFinal: verdict.nullable(),
})])
const seconds = z.number().nullish()
const Metrics = z.strictObject({
  episode: Episode.optional(),
  ticket: z.string(), segment: z.string(), status: z.literal('completed'), partial: z.boolean(), issues: z.array(z.string()),
  startedAt: timestamp.nullable(), readyAt: timestamp.nullable(), endedAt: timestamp.nullable(),
  outcome: z.enum(['completed', 'merged']).nullable(), deliveryMs: z.number().nonnegative().nullable(), firstReview: verdict.nullable(),
  checks: z.object({ review }).nullable(),
  workflow: z.string().nullish(), level: z.string().nullish(), path: z.string().nullish(), stage_seconds: z.unknown().optional(),
  elapsed_seconds: seconds, waiting_seconds: seconds, unpaused_seconds: seconds, unobserved_seconds: seconds,
})

const Fact = z.strictObject({
  ticket: z.string(), grant: grantId, segment: segmentId,
  dispatchedAt: timestamp.optional(), startedAt: timestamp.optional(), readyAt: timestamp.optional(), endedAt: timestamp.optional(),
  outcome: z.enum(['completed', 'merged', 'stopped', 'closed', 'dropped']).optional(),
  missingTail: z.boolean(), provisional: z.boolean().optional(),
})

type Segment = { segment: string; startedAt?: string }

// Older collectors have no companion file. Never let an absent or invalid diagnostic
// erase independently verified delivery and review evidence, or expose arbitrary keys.
const count = z.int().min(0).max(100_000_000)
const roles = z.enum(['explorer', 'implementer', 'architect', 'standards', 'spec', 'repair', 'recheck', 'verifier', 'other', 'unknown', 'unassigned'])
const Insights = z.object({
  v: z.literal(1), ticket: z.string(), grant: grantId, segments: z.array(segmentId),
  startedAt: timestamp.nullable(), readyAt: timestamp.nullable(), endedAt: timestamp.nullable(),
  delegation: z.object({ sessions: count, runs: count, unknownRoleRuns: count, comparableAttempts: count, differingAttempts: count,
    byRole: z.partialRecord(roles, z.object({ runs: count })) }),
  progress: z.object({ stages: z.array(WorkflowStage),
    decisions: z.strictObject({ self: count.optional(), delegate: count.optional() }) }),
})

function diagnostics(out: string, ticket: string, episode: z.infer<typeof Episode>, endedAt: string | null) {
  try {
    const data = Insights.parse(JSON.parse(readWorkflowFile(join(out, 'insights.json'))))
    const d = data.delegation
    if (episode.confidence.agents.reasons.includes('missing_runtime') ||
      data.ticket !== ticket || data.grant !== episode.grant || data.startedAt !== episode.startedAt ||
      data.readyAt !== episode.readyAt || data.endedAt !== endedAt || data.segments.length !== episode.segments.length ||
      data.segments.some((id, i) => id !== episode.segments[i]) || d.sessions > d.runs || !!d.sessions !== !!d.runs ||
      d.unknownRoleRuns !== (d.byRole.unknown?.runs ?? 0) || d.differingAttempts > d.comparableAttempts ||
      (!d.runs && d.comparableAttempts) || Object.values(d.byRole).reduce((n, r) => n + r.runs, 0) !== d.runs) return
    return data
  } catch { return }
}

// Walk back from the committed tail, not from the first segment claimed by the projection.
function restartChain({ assignments }: Ticket, tail: Segment, interrupted: (prior: Assignment) => Segment | undefined) {
  const chain = [tail]
  for (let i = assignments.length - 2; i >= 0; i--) {
    const prior = assignments[i]!, next = assignments[i + 1]!
    if (chain.at(-1)!.segment !== next.id) break // A follow-up starts after a closure.
    const work = interrupted(prior)
    if (!work) break
    if (prior.state !== 'ended' || !prior.endedAt || prior.endedAt > next.createdAt ||
      (next.startedAt && next.startedAt < next.createdAt) || (work.startedAt && work.startedAt > prior.endedAt) ||
      (prior.startedAt && (prior.startedAt < prior.createdAt || prior.startedAt > prior.endedAt))) {
      throw new Error('Unconfirmed restart')
    }
    chain.push(work)
  }
  return chain.reverse()
}

function projection(store: Store, ticket: Ticket, { id: grant, at: grantAt }: NonNullable<ReturnType<typeof workflowPermission>>) {
  const { id } = ticket, assignment = latestAssignment(ticket), closed = store.get(KV.workflow.closed(id))
  if (!assignment || closed?.assignment !== assignment.id) return
  const out = join(ticket.execution!.directory, 'observability')
  const facts = new Map<string, z.infer<typeof Fact>>(), settled = new Set<string>()
  for (const line of readWorkflowFile(join(out, 'finalizations.jsonl')).trim().split('\n')) {
    const fact = Fact.parse(JSON.parse(line))
    if (fact.ticket !== id || !(fact.readyAt || fact.endedAt) || !!fact.outcome !== !!fact.endedAt) throw new Error('Invalid finalization')
    settled.add(fact.segment) // A closure under another grant is still a boundary, never a measurement.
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
  const { episode, partial } = summary
  const boundary = (segment: string) => {
    // A pending closure rules out joining through it, but cannot yet authenticate a later start.
    const pending = store.get(pendingKey({ ticket: id, segment, grant }))
    return pending ? { ...pending, provisional: true } : facts.get(segment)
  }
  const capturedHere = (segment: string, startedAt?: string) => {
    const recorded = store.get(KV.workflow.capture(id, segment))
    // A legacy predecessor starting before the current grant cannot prove
    // capture during that grant. Never splice it in by recovery time alone.
    return recorded !== undefined ? recorded === grant : !!startedAt && Date.parse(startedAt) >= grantAt
  }
  const chain = restartChain(ticket, latest, prior => {
    if (prior.endedReason !== 'hostRestarted' || (prior.endedAt && Date.parse(prior.endedAt) < grantAt)) return
    // Each ready closes the preceding work. The first read after the last ready, if any,
    // is the only follow-up that can resume across this restart.
    let closure = boundary(prior.id), closureStart = prior.startedAt, resumed
    for (const input of ticket.inputs) {
      const followup = followupSegment(prior.id, input)
      if (!followup) continue
      const fact = boundary(followup.segment)
      if (fact) {
        closure = fact
        closureStart = followup.startedAt
        resumed = undefined
      } else if (settled.has(followup.segment)) return
      else if (closure?.readyAt && followup.startedAt > closure.readyAt) resumed ??= followup
    }
    if (closure) {
      if (!resumed || (prior.report?.state === 'ready' && prior.report.at >= resumed.startedAt)) return
      if (closure.provisional || closure.endedAt || !closure.readyAt || !closureStart ||
        closure.startedAt !== closureStart || closure.readyAt < closureStart) throw new Error('Unconfirmed follow-up')
      return capturedHere(resumed.segment, resumed.startedAt) ? resumed : undefined
    }
    if (!settled.has(prior.id) && prior.report?.state !== 'ready' && capturedHere(prior.id, prior.startedAt)) {
      return { segment: prior.id, startedAt: prior.startedAt }
    }
  })
  if (!episode) {
    const tailOnly = chain.length > 1
    // missing_manual already requires checks and firstReview to be null, not a missing host clock.
    if (tailOnly || summary.issues.some(issue => issue !== 'record_overlap' && issue !== 'missing_manual')) {
      return { partial, deliveryMs: null, firstReview: null }
    }
    return summary
  }
  if (episode.segments.length !== chain.length || chain.some((work, i) => work.segment !== episode.segments[i])) {
    throw new Error('Invalid restart chain')
  }
  const first = chain[0]!.startedAt
  // An interrupted segment can lack its start event. Never infer a duration from the tail in that case.
  const missingStart = episode.segments.length > 1 && episode.startedAt === null && episode.deliveryMs === null &&
    episode.confidence.delivery.state === 'unknown'
  if (episode.grant !== grant || episode.segments.at(-1) !== summary.segment ||
    (episode.segments.length === 1 && summary.level !== undefined && episode.level !== summary.level) ||
    (!missingStart && episode.startedAt !== (first ?? null)) || episode.readyAt !== summary.readyAt ||
    (episode.deliveryMs !== null && (!first || !latest.readyAt || episode.deliveryMs !== Date.parse(latest.readyAt) - Date.parse(first)))) {
    throw new Error('Inconsistent episode')
  }
  // The collector reconciles the manifest. Never turn a self-check into an independent vote.
  const verified = episode.confidence.review.state === 'verified'
  const deliveryMs = episode.confidence.delivery.state === 'verified' ? episode.deliveryMs : null
  const activity = diagnostics(out, id, episode, summary.endedAt)
  if ('reviewMode' in episode && episode.reviewMode === 'self') {
    if (episode.level !== 'L1' || episode.review.rounds || episode.reviewFinal || summary.checks?.review.rounds ||
      (verified && (episode.selfCheck !== 'pass' || !episode.selfCheckRef))) throw new Error('Inconsistent self-check')
    return { partial: partial || !verified, firstReview: null, selfChecked: verified, deliveryMs, activity }
  }
  if ('reviewMode' in episode && verified) {
    const { review, reviewFinal } = episode
    // Only a single segment's manual first vote can be compared to the episode's first.
    if (episode.selfCheck !== 'not_required' || episode.selfCheckRef || !reviewFinal || !review.results[reviewFinal] ||
      (chain.length === 1 && summary.firstReview && summary.firstReview !== review.first)) throw new Error('Inconsistent review')
  }
  // An unreadable policy has no trusted mode. Keep confirmed timing, but not a complete review sample.
  const reviewGap = !verified && ('reviewMode' in episode || episode.confidence.review.reasons.includes('review_policy'))
  return { partial: partial || reviewGap, deliveryMs, firstReview: verified ? episode.review.first : null, activity }
}

export async function retrospective(store: Store): Promise<ApiResponse<'GET retrospective'>> {
  const review = { pass: 0, fail: 0, blocked: 0 }, times: number[] = []
  const selfChecks = { passed: 0, missing: 0 }
  const activity = { tickets: 0, stages: 0, decisions: 0, self: 0, delegated: 0, sessions: 0, runs: 0,
    unknownRoleRuns: 0, comparableAttempts: 0, differingAttempts: 0, roles: {} as Record<string, number> }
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
      try { summary = projection(store, ticket, token) }
      catch (error) { invalid = (error as NodeJS.ErrnoException).code !== 'ENOENT' }
      if (workflowPermission(directory, id)?.id !== token.id) continue
      if (invalid) { failed++; continue }
      if (!summary) { missing++; continue }
      if (summary.partial) partial++
      else complete++
      if (summary.deliveryMs !== null) times.push(summary.deliveryMs)
      if ('selfChecked' in summary) selfChecks[summary.selfChecked ? 'passed' : 'missing']++
      if ('activity' in summary && summary.activity) {
        const { progress, delegation } = summary.activity
        activity.tickets++
        if (progress.stages.length) activity.stages++
        if (progress.decisions.self || progress.decisions.delegate) activity.decisions++
        activity.self += progress.decisions.self ?? 0
        activity.delegated += progress.decisions.delegate ?? 0
        for (const key of ['sessions', 'runs', 'unknownRoleRuns', 'comparableAttempts', 'differingAttempts'] as const) activity[key] += delegation[key]
        for (const [role, value] of Object.entries(delegation.byRole)) activity.roles[role] = (activity.roles[role] ?? 0) + value.runs
      }
      const first = summary.firstReview
      if (first === 'pass' || first === 'fail' || first === 'blocked') review[first]++
    } catch (error) {
      // Removed workspaces no longer authorize a read.
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) failed++
    }
  }
  times.sort((a, b) => a - b)
  const rank = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null
  return { complete, partial, missing, failed, delivery: { count: times.length, p50Ms: rank(.5), p90Ms: rank(.9) }, review,
    ...(activity.tickets ? { activity } : {}),
    ...(selfChecks.passed || selfChecks.missing ? { selfChecks } : {}) }
}
