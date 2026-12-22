/** Synthetic projections for the three design cases. No file data or real Ticket identifiers. */
import type { Metric, Period, Report } from './feedback-report.ts'

export const examples = {
  queries: { id: 'OPT-012', metric: 'M4', ticket: 'Q-01' },
  verification: { id: 'OPT-013', metric: 'M7', ticket: 'V-10' },
  coverage: { id: 'OBS-014', metric: 'M2', ticket: 'S-07' },
} as const satisfies Record<string, { id: string; metric: Metric; ticket: string }>
export type Example = keyof typeof examples
export const exampleKeys = Object.keys(examples) as Example[]

export function demo(example: Example): Report {
  const queries = example === 'queries', missed = example === 'verification', gap = example === 'coverage'
  const prefix = examples[example].ticket[0]
  const sample = (n: number) => `${prefix}-${String(n).padStart(2, '0')}`
  const period = (index: number, minutes: number, tail: number, rounds: number, extra: number): Period => {
    const current = index === 2
    const valid = current ? gap ? 6 : missed ? 9 : 10 : 10
    const rows = Array.from({ length: valid }, (_, i) => {
      const ticket = current ? sample(i + 1) : `${index}-${sample(i + 1)}`
      return { ticket, refs: [`demo:${ticket}:start`, `demo:${ticket}:end`] }
    })
    return {
      workflow: index ? 'trial-v2' : 'baseline-v1', total: 10, valid, rows,
      missing: current && gap ? ['S-07', 'S-08'] : current && missed ? ['V-10'] : [],
      incomparable: current && gap ? ['S-09'] : [], unfinished: current && gap ? ['S-10'] : [],
      excluded: current && gap ? [{ ticket: 'S-07', reason: 'late_start' }, { ticket: 'S-08', reason: 'late_start' }] : [],
      cancelled: [], overflow: [], unknownQueries: 0, immature: current && gap ? ['S-01'] : [],
      missingVerification: current && missed ? ['V-10'] : [], missingReview: [], escapes: [],
      M1: minutes * 60000, M2: tail * 60000, M3: rounds, M4: { perTicket: extra, perJob: extra },
      M5: Object.fromEntries(rows.map(row => [row.ticket, 0.012])),
      M6: { reviewed: 10, passed: 9, rate: 0.9, blocked: [], missing: [] },
      M7: current && missed ? { delivered: 10, verified: 9, rate: 0.9 } : { delivered: 10, verified: 10, rate: 1 },
      M10: null, M11: current && gap ? null : 0,
    }
  }
  const base = period(0, 10, 16, 46, 0.2)
  const first = queries ? period(1, 13, 18, 61, 0.5) : period(1, 8, 14, 39, 0.1)
  const last = queries ? period(2, 14, 20, 72, 0.7) : period(2, 7, 12, 35, 0)
  return {
    asOf: '2026-04-15T00:00:00Z', cuts: [1, 2, 3, 4].map(n => `2026-0${n}-01T00:00:00Z`), collector: 'v2',
    gaps: gap ? ['simulation', 'coverage', 'quality'] : ['simulation'], decision: missed ? 'pause' : 'extend',
    violations: missed ? ['missingVerification'] : [], shortfalls: queries ? ['M1', 'M3', 'M4'] : [], history: [],
    groups: [{ key: ['feature', 'L2', 'demo-model'], periods: [base, first, last] }],
    replays: queries ? last.rows.map(({ ticket, refs }, i) => ({
      sample: { ticket, refs, collector: 'v2', workflow: last.workflow, partial: false },
      segments: [{ jobs: [{ job: `job-${ticket}`, mode: 'background', queries: i < 7 ? [
        { call: `end-${ticket}`, trigger: 'notification', terminal: true, result: 'excluded' },
        { call: `repeat-${ticket}`, trigger: 'none', terminal: true, result: 'extra' },
      ] : [{ call: `address-${ticket}`, trigger: 'dependency', terminal: false, result: 'excluded' }] }] }],
    })) : [],
  }
}
