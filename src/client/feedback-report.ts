/** Read only the public, de-identified pilot.py output. Never infer a rollout decision from panel metrics. */
import { z } from 'zod'

const id = z.string().trim().min(1).max(256)
const ids = z.array(id)
const count = z.int().nonnegative()
const duration = z.number().nonnegative().nullable()
const deployments = z.object({
  M8: z.object({ due: count, missed: count }), M9: z.object({ eligible: count, late: count }),
  cases: z.array(z.object({ merge: id, target: id, delaySec: duration,
    M8: z.enum(['unknown', 'pending', 'tracked', 'blocked', 'revoked', 'no-ticket', 'lost', 'not-started', 'late-start']).catch('unknown'),
    M9: z.enum(['unknown', 'pending', 'on-time', 'late', 'post-merge', 'unhealthy', 'busy', 'revoked', 'stopped']).catch('unknown'),
  })),
})
const rate = z.number().min(0).max(1).nullable()
const instant = z.iso.datetime({ offset: true })
const delivery = z.object({ rate, delivered: count, verified: count }).refine(m => m.verified <= m.delivered)
const period = z.object({
  workflow: id, clockTrusted: z.boolean().optional(), valid: count.max(10), total: count,
  missing: ids, incomparable: ids, unfinished: ids, cancelled: ids, overflow: ids,
  unknownQueries: count.nullish(), rows: z.array(z.object({ ticket: id, refs: ids, deliveryMs: duration.optional(), rounds: duration.optional() })),
  M1: duration, M2: duration, M3: duration, M4: z.object({ perTicket: duration, perJob: duration }), M5: z.record(id, rate),
  M6: z.object({ rate, reviewed: count, passed: count, blocked: ids, missing: ids }),
  M7: delivery, M10: z.object({ rate, mature: count, reopened: ids }).nullable(), M11: count.nullable(),
  immature: ids, missingVerification: ids, missingReview: ids, escapes: ids, unattributed: ids.optional(), incomplete: ids.optional(),
  excluded: z.array(z.object({ ticket: id, refs: ids.nullish(), reason: id.nullish(), issues: ids.nullish(), workflow: id.nullish() })).optional(),
}).refine(p => p.rows.length === p.valid && p.valid <= p.total && new Set(p.rows.map(r => r.ticket)).size === p.valid)
const group = z.object({
  key: z.tuple([id, z.enum(['L1', 'L2', 'L3', 'L4']), id]), periods: z.tuple([period, period, period]),
  gaps: ids.optional(), shortfalls: ids.optional(),
}).refine(({ periods: [base, first, last] }) => base.workflow !== first.workflow && first.workflow === last.workflow)
// Optional aggregate.py replays: project query results from the first segment only.
const query = z.object({ call: id.nullable(), trigger: id, result: z.enum(['excluded', 'extra', 'unknown']), terminal: z.boolean().nullable() })
const replay = z.object({
  sample: z.object({ ticket: id, workflow: id.nullish(), collector: id, refs: ids, partial: z.boolean().optional() }),
  segments: z.array(z.object({ jobs: z.array(z.object({ job: id, mode: id.nullable(), queries: z.array(query) })) })),
})
const report = z.object({
  replays: z.array(replay).default([]),
  asOf: instant, gaps: ids, violations: ids, shortfalls: ids, history: ids,
  decision: z.enum(['pause', 'extend', 'hold', 'expand']), deployments: deployments.optional(),
  groups: z.array(group).default([]), collector: id.optional(), cuts: z.array(instant).length(4).optional(),
  unassigned: z.array(z.object({ ticket: id })).optional(), unmatchedDefects: ids.optional(),
  outside: z.object({ M7: delivery, missingVerification: ids }).optional(),
}).refine(value => value.groups.length ? !!value.collector && value.cuts?.every((cut, i, cuts) => !i || Date.parse(cut) > Date.parse(cuts[i - 1]!)) : !!value.deployments)
  .refine(value => value.decision !== 'expand' || (!value.gaps.length && !value.violations.length && !value.shortfalls.length
    && value.groups.length > 0 && value.groups.every(g => g.periods.every(p => p.valid === 10 && p.clockTrusted !== false
      && p.M7.rate === 1 && p.M11 === 0 && !p.immature.length && !p.missingReview.length && !p.missingVerification.length))))
export type Group = z.infer<typeof group>
export type Period = z.infer<typeof period>
export const efficiency = ['M1', 'M2', 'M3', 'M4'] as const
export const metrics = [...efficiency, 'M5', 'M6', 'M7', 'M10', 'M11'] as const
export type Metric = typeof metrics[number]
export function value(p: Period, metric: typeof efficiency[number]) {
  return metric === 'M4' ? p.M4.perTicket : p[metric]
}
export type Report = z.infer<typeof report>

export async function fingerprint(input: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(input))
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
}

export async function openReport(files: File[]): Promise<Report> {
  if (files.length > 101 || files.reduce((sum, file) => sum + file.size, 0) > 8 * 1024 * 1024) throw new Error('Oversized report')
  const data: unknown[] = await Promise.all(files.map(async file => JSON.parse(await file.text())))
  const index = data.findIndex(item => item && typeof item === 'object' && 'decision' in item)
  const parsed = report.parse(data.splice(index, 1)[0])
  parsed.replays.push(...z.array(replay).parse(data))
  return parsed
}

/** Candidate rules for discussion, independent of pilot.py's formal gates. */
export const rules = { version: 'D08-v1', window: 10, recurrence: 3, regression: 20 }
export function signals(report: Report, group: Group) {
  const [base, first, last] = group.periods
  const complete = group.periods.every(p => p.valid === rules.window && p.clockTrusted !== false)
  const changes = efficiency.map(metric => {
    const start = value(base, metric)
    const deltas = [first, last].map(period => {
      const current = value(period, metric)
      if (!complete || !start || current === null) return null
      return (current - start) / start
    })
    return { metric, deltas }
  })
  // Allow one floating-point rounding step at the boundary (e.g. 1.5 → 1.8).
  const regressions = changes.filter(({ deltas }) => deltas.every(d => d !== null && d > rules.regression / 100 + Number.EPSILON))
  const evidence = new Map<string, { ticket: string; job: string; call: string; extra: boolean; trigger: string; terminal: boolean | null }>()
  // pilot.py keeps the first ten for efficiency. Recurrence uses the last ten, in the same start-time order.
  const overflow = new Map(last.excluded?.map(row => [row.ticket, row]))
  const recent = [...last.rows, ...last.overflow.map(ticket => ({ ticket, refs: overflow.get(ticket)?.refs }))].slice(-rules.window)
  const window = new Set(recent.map(row => row.ticket))
  const samples = new Map([...last.rows, ...recent].map(row => [row.ticket, new Set(row.refs)]))
  for (const { sample, segments } of report.replays) {
    const refs = samples.get(sample.ticket)
    if (!refs?.size || sample.partial || sample.collector !== report.collector || sample.workflow !== last.workflow
      || sample.refs.length !== refs.size || new Set(sample.refs).size !== refs.size || !sample.refs.every(ref => refs.has(ref))) continue
    for (const { job, mode, queries } of segments[0]?.jobs ?? []) {
      if (mode !== 'background') continue
      for (const { call, result, trigger, terminal } of queries) {
        if (!call || result === 'unknown') continue
        const key = JSON.stringify([sample.ticket, job, call])
        evidence.set(key, { ticket: sample.ticket, job, call, trigger, terminal, extra: result === 'extra' && trigger === 'none' })
      }
    }
  }
  const events = [...evidence.values()]
  const affected = new Set(events.filter(e => e.extra && window.has(e.ticket)).map(e => e.ticket)).size
  return { events, changes, regressions, affected, recurring: window.size === rules.window && last.clockTrusted !== false && affected >= rules.recurrence }
}

/** Report-wide safety takes precedence, but cannot identify the cause of an incident. */
export function reportSafety(report: Report) {
  const audits = report.groups.flatMap(g => g.periods.map(p => p.M7))
  if (report.outside) audits.push(report.outside.M7)
  const delivered = audits.reduce((n, audit) => n + audit.delivered, 0)
  const verified = audits.reduce((n, audit) => n + audit.verified, 0)
  const paused = report.violations.length > 0 || report.decision === 'pause' || verified < delivered
    || !!report.outside?.missingVerification.length || report.groups.some(g => g.periods.some(periodIncident))
  return { delivered, verified, paused }
}

export function periodIncident(p: Period) {
  return !!(p.M7.verified < p.M7.delivered || p.missingVerification.length || p.missingReview.length
    || p.incomplete?.length || p.escapes.length || p.M11)
}
