import { linkSync, mkdirSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { startRuntime } from './fixtures/host.ts'

const origin = Date.parse('2026-01-01T00:00:00.000Z')
const clock = (start: number) => (ms: number) => new Date(start + ms).toISOString()
const at = clock(origin)

async function fixture() {
  const h = await startRuntime()
  onTestFinished(async () => { vi.unstubAllEnvs(); await h.stop() })
  const base = realpathSync(h.directory), root = join(base, 'Projects/home-repo/work')
  vi.stubEnv('HOME', base)
  const { store } = h.runtime
  // Host records plus the two projections produced by finalize.py. No worker or raw events required.
  function settle(id: string, deliveryMs: number | null = 100, firstReview: string | null = null, grantAt?: number) {
    const directory = join(root, '20260101', id), out = join(directory, 'observability')
    mkdirSync(out, { recursive: true })
    writeFileSync(join(directory, 'TICKET.md'), `Ticket \`${id}\`，分支 \`private\`\n`)
    writeFileSync(join(directory, '.repos.tsv'), '')
    const gate = join(out, 'active-v2.json'), metrics = join(out, 'metrics.json'), finals = join(out, 'finalizations.jsonl')
    writeFileSync(gate, JSON.stringify({ ticket: id }))
    const stat = statSync(gate, { bigint: true }), grant = `${stat.dev}:${stat.ino}:${stat.ctimeNs}`
    // Position the real grant on the simulated restart timeline without sleeping or mocking file metadata.
    const at = clock(grantAt === undefined ? origin : Number(stat.ctimeMs) - grantAt), startedAt = at(0)
    const segment = `assignment-${id}`, readyAt = deliveryMs === null ? null : at(deliveryMs)
    const outcome = readyAt ? 'completed' : 'merged', endedAt = readyAt ?? at(500)
    const ticket: Ticket = {
      id, title: 'private', decisionId: 'decision', channels: [], origin: { triggerId: id, triggerIds: [id] },
      mandate: { strength: 'explicit', scope: '', policyVersion: '', actor: { source: 'local', id }, basis: { via: 'addressed', addressed: 'direct' } },
      execution: { name: id, directory, root, assignment: 'private' }, createdAt: startedAt, updatedAt: endedAt,
      ended: { at: endedAt, by: 'executor', outcome }, inputs: [], undelivered: [],
      assignments: [{ id: segment, state: 'ended', createdAt: startedAt, startedAt, endedAt,
        report: readyAt ? { state: 'ready', summary: 'private', at: readyAt } : undefined }],
    }
    store.tickets.save(ticket)
    store.set(KV.workflow.closed(id), { assignment: segment, inputs: 0 })
    const fact = { ticket: id, segment, grant, missingTail: false, dispatchedAt: startedAt, startedAt, readyAt: readyAt ?? undefined, endedAt, outcome }
    const summary = { ticket: id, segment, status: 'completed', startedAt, readyAt, endedAt, outcome, deliveryMs, firstReview,
      checks: { review: { first: firstReview, rounds: firstReview ? 1 : 0, results: firstReview ? { [firstReview]: 1 } : {} } },
      partial: false, issues: [] }
    writeFileSync(finals, JSON.stringify(fact) + '\n')
    writeFileSync(metrics, JSON.stringify(summary))
    return { ticket, directory, out, gate, metrics, finals, fact, summary, at }
  }
  return { settle, store, get: () => h.api('GET', 'retrospective') }
}

it('reports nearest-rank delivery and explicit first reviews independently, with no identifying fields', async () => {
  const { settle, get } = await fixture()
  settle('slow', 9000, 'fail')
  settle('fast', 0, 'pass')
  settle('no-review', 2000)
  settle('skipped', 3000, 'skipped')
  settle('merged-without-ready', null, 'blocked')
  expect(await get()).toEqual({ status: 200, body: {
    complete: 5, partial: 0, missing: 0, failed: 0,
    delivery: { count: 4, p50Ms: 2000, p90Ms: 9000 }, review: { pass: 1, fail: 1, blocked: 1 },
  } })
})

const empty = { complete: 0, partial: 0, missing: 0, failed: 0,
  delivery: { count: 0, p50Ms: null, p90Ms: null }, review: { pass: 0, fail: 0, blocked: 0 } }

it('follows the current host end, admits ready-only facts after merge and never reuses a prior assignment', async () => {
  const { settle, store, get } = await fixture()
  for (const outcome of ['stopped', 'closed', 'dropped'] as const) {
    const { ticket } = settle(outcome)
    store.tickets.save({ ...ticket, ended: { ...ticket.ended!, outcome } })
  }
  const { ticket, fact, summary, metrics, finals } = settle('followed', 500, 'pass')
  const ready = { ...fact, endedAt: undefined, outcome: undefined }
  writeFileSync(finals, JSON.stringify(ready))
  writeFileSync(metrics, JSON.stringify({ ...summary, endedAt: null, outcome: null }))
  const assignment = ticket.assignments[0]!
  store.tickets.save({ ...ticket, ended: undefined })
  expect((await get()).body).toEqual(empty)
  // A duplicate ready notification can update the report time but not the first delivery.
  assignment.report!.at = at(510)
  store.tickets.save({ ...ticket, ended: { by: 'executor', at: at(600), outcome: 'merged' } })
  const merged = await get()
  expect(merged.body).toMatchObject({ complete: 1, delivery: { count: 1, p50Ms: 500 } })
  expect(await get()).toEqual(merged)
  ticket.assignments.push({ ...assignment, id: 'next', startedAt: at(700), createdAt: at(650), endedAt: at(1000),
    report: { state: 'ready', at: at(1000), summary: 'private' } })
  store.tickets.save({ ...ticket, ended: undefined })
  expect((await get()).body).toEqual(empty)
  store.tickets.save({ ...ticket, ended: { by: 'executor', at: at(1000), outcome: 'completed' } })
  expect((await get()).body).toEqual({ ...empty, missing: 1 })
  store.set(KV.workflow.closed(ticket.id), { assignment: 'next', inputs: 0 })
  const next = { segment: 'next', startedAt: at(700), readyAt: at(1000), endedAt: at(1000) }
  writeFileSync(finals, [JSON.stringify(ready), JSON.stringify({ ...fact, ...next, dispatchedAt: at(650) })].join('\n'))
  expect((await get()).body).toEqual({ ...empty, missing: 1 })
  writeFileSync(metrics, JSON.stringify({ ...summary, ...next, deliveryMs: 300 }))
  settle('new', 800, 'fail')
  expect((await get()).body).toEqual({ complete: 2, partial: 0, failed: 0, missing: 0,
    delivery: { count: 2, p50Ms: 300, p90Ms: 800 }, review: { pass: 1, fail: 1, blocked: 0 } })
})

it('uses only the latest delivered segment within an assignment even if its tail settled first', async () => {
  const { settle, get, store } = await fixture()
  const { ticket, fact, summary, metrics, finals } = settle('split', 100, 'pass')
  const assignment = ticket.assignments[0]!
  ticket.inputs.push({ id: 'followup', kind: 'trigger', triggerId: 'new', deliveredTo: assignment.id, at: at(200), readAt: at(210) })
  assignment.report!.at = at(610)
  assignment.endedAt = at(700)
  ticket.ended = { at: at(700), by: 'executor', outcome: 'merged' }
  store.tickets.save(ticket)
  store.set(KV.workflow.closed(ticket.id), { assignment: assignment.id, inputs: 1 })
  const ready = { ...fact, endedAt: undefined, outcome: undefined }
  const segment = { segment: `${assignment.id}-followup`, startedAt: at(210), readyAt: at(610) }
  const followup = { ...ready, ...segment, dispatchedAt: at(200) }
  writeFileSync(metrics, JSON.stringify({ ...summary, endedAt: null, outcome: null }))
  writeFileSync(finals, JSON.stringify(ready))
  expect((await get()).body).toEqual({ ...empty, missing: 1 })
  writeFileSync(finals, [JSON.stringify(followup), JSON.stringify(ready)].join('\n'))
  expect((await get()).body).toEqual({ ...empty, missing: 1 })
  writeFileSync(metrics, JSON.stringify({ ...summary, ...segment, endedAt: null, outcome: null, deliveryMs: 400 }))
  expect((await get()).body).toMatchObject({ complete: 1, delivery: { count: 1, p50Ms: 400 } })
  const episode = { grant: fact.grant, segments: [segment.segment], level: null, startedAt: segment.startedAt,
    readyAt: segment.readyAt, deliveryMs: 400, review: summary.checks.review, confidence }
  writeFileSync(metrics, JSON.stringify({ ...summary, ...segment, endedAt: null, outcome: null, deliveryMs: 400, episode }))
  expect((await get()).body).toMatchObject({ complete: 1, delivery: { count: 1, p50Ms: 400 } })
})

it('does not fall back to the prior ready if a pending segment began in the same millisecond', async () => {
  const { settle, get, store } = await fixture()
  const { ticket, fact, summary, metrics, finals, directory } = settle('pending-tail')
  const segment = `${fact.segment}-more`
  ticket.inputs.push({ id: 'more', kind: 'trigger', triggerId: 'new', deliveredTo: fact.segment, at: at(100), readAt: at(100) })
  ticket.assignments[0]!.report!.at = at(200)
  ticket.ended = { at: at(250), by: 'executor', outcome: 'merged' }
  store.tickets.save(ticket)
  store.set(KV.workflow.closed(ticket.id), { assignment: fact.segment, inputs: 1 })
  store.set(KV.workflow.pending(`${ticket.id}:${segment}:${fact.grant}`), { ticket: ticket.id, segment, grant: fact.grant, directory,
    startedAt: at(100), readyAt: at(200), missingTail: true })
  writeFileSync(metrics, JSON.stringify({ ...summary, endedAt: null, outcome: null }))
  writeFileSync(finals, JSON.stringify({ ...fact, endedAt: undefined, outcome: undefined }))
  expect((await get()).body).toEqual({ ...empty, missing: 1 })
})

it('distinguishes missing summaries, partial observations and failures while keeping valid measurements', async () => {
  const { settle, get, store } = await fixture()
  const broken = settle('broken')
  writeFileSync(broken.metrics, 'private malformed JSON')
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
  const missing = settle('missing')
  expect(realpathSync(missing.metrics)).toBe(join(missing.out, 'metrics.json'))
  unlinkSync(missing.metrics)
  const pending = settle('pending')
  expect(realpathSync(pending.finals)).toBe(join(pending.out, 'finalizations.jsonl'))
  unlinkSync(pending.finals)
  const partial = settle('partial', 1, 'pass')
  writeFileSync(partial.metrics, JSON.stringify({ ...partial.summary, partial: true, issues: ['gap'] }))
  const cleaned = settle('cleaned').ticket
  store.tickets.save({ ...cleaned, execution: { ...cleaned.execution!, directory: join(cleaned.execution!.root!, 'removed') } })
  expect((await get()).body).toEqual({ ...empty, missing: 2, partial: 1, failed: 1 })
  settle('valid', 950, 'fail')
  expect((await get()).body).toEqual({ complete: 1, missing: 2, partial: 1, failed: 1,
    delivery: { count: 1, p50Ms: 950, p90Ms: 950 }, review: { pass: 0, fail: 1, blocked: 0 } })
})

it('keeps legacy observations partial but counts results unaffected by recording overlap alone', async () => {
  const { settle, get } = await fixture()
  for (const [id, issues] of Object.entries({ overlap: ['record_overlap'], gap: ['record_overlap', 'gap'], unknown: ['new_issue'] })) {
    const { metrics, summary } = settle(id, 250, 'blocked')
    writeFileSync(metrics, JSON.stringify({ ...summary, partial: true, issues }))
  }
  expect((await get()).body).toEqual({ ...empty, partial: 3,
    delivery: { count: 1, p50Ms: 250, p90Ms: 250 }, review: { pass: 0, fail: 0, blocked: 1 } })
})

it('keeps host-confirmed legacy timing but no review when only manual notes are missing', async () => {
  const { settle, get } = await fixture()
  const { summary, metrics } = settle('no-notes', 0)
  writeFileSync(metrics, JSON.stringify({ ...summary, partial: true, checks: null, issues: ['missing_manual'] }))
  expect((await get()).body).toEqual({ ...empty, partial: 1, delivery: { count: 1, p50Ms: 0, p90Ms: 0 } })
})

const verified = { state: 'verified', reasons: [] }
const confidence = { delivery: verified, stages: verified, review: verified, agents: verified, overhead: verified }
function episodeFor({ fact, summary }: ReturnType<Awaited<ReturnType<typeof fixture>>['settle']>) {
  return { grant: fact.grant, segments: [fact.segment], startedAt: summary.startedAt, readyAt: summary.readyAt, deliveryMs: summary.deliveryMs,
    level: null, review: summary.checks.review, confidence }
}

it('bounds optional delegation data to the matching closure; stale or corrupt extras never hide good metrics', async () => {
  const { settle, get } = await fixture()
  const row = settle('private', 250, 'fail'), episode = episodeFor(row)
  writeFileSync(row.metrics, JSON.stringify({ ...row.summary, episode }))
  const file = join(row.out, 'insights.json')
  const delegation = { runs: 3, sessions: 2, unknownRoleRuns: 1, comparableAttempts: 4, differingAttempts: 2,
    byRole: { spec: { runs: 2 }, unknown: { runs: 1 } } }
  const snapshot = { v: 1, ticket: row.ticket.id, segments: episode.segments, grant: episode.grant,
    startedAt: episode.startedAt, readyAt: episode.readyAt, endedAt: row.summary.endedAt,
    delegation, progress: { stages: ['implement'], decisions: { delegate: 1 } } }
  writeFileSync(file, JSON.stringify(snapshot))
  const good = (await get()).body
  expect(good).toMatchObject({ activity: { tickets: 1, sessions: 2, runs: 3, unknownRoleRuns: 1, stages: 1, decisions: 1,
    self: 0, delegated: 1, comparableAttempts: 4, differingAttempts: 2, roles: { spec: 2, unknown: 1 } } })
  expect(JSON.stringify(good)).not.toContain('private')
  for (const mismatch of [{ grant: '1:2:3' }, { segments: ['wrong'] }, { readyAt: null }, { ticket: 'other' },
    { delegation: { ...delegation, runs: 4 } }, { delegation: { ...delegation, differingAttempts: 5 } },
    { delegation: { ...delegation, byRole: { private: { runs: 3 } } } }]) {
    writeFileSync(file, JSON.stringify({ ...snapshot, ...mismatch }))
    const body = (await get()).body
    expect(body).not.toHaveProperty('activity')
    expect(body).toMatchObject({ failed: 0, delivery: { count: 1 }, review: { fail: 1 } })
  }
})

it('counts only evidenced L1 self-checks separately; a missing or contradictory exemption never becomes a first pass', async () => {
  const { settle, get } = await fixture()
  const row = settle('self')
  const episode = { ...episodeFor(row), deliveryPolicyVersion: 2, level: 'L1', reviewMode: 'self',
    selfCheck: 'pass', selfCheckRef: '0123456789abcdef', reviewFinal: null }
  const write = (fields: object) => writeFileSync(row.metrics, JSON.stringify({ ...row.summary, episode: { ...episode, ...fields } }))
  write({})
  expect((await get()).body).toMatchObject({ complete: 1, review: empty.review, selfChecks: { passed: 1, missing: 0 } })
  for (const conflict of [{ level: 'L2' }, { deliveryPolicyVersion: undefined }, { selfCheckRef: null },
    { review: { first: 'fail', rounds: 1, results: { fail: 1 } } }, { reviewFinal: 'pass' }]) {
    write(conflict)
    expect((await get()).body).toEqual({ ...empty, failed: 1 })
  }
  write({ selfCheck: 'missing', selfCheckRef: null, confidence: { ...confidence, review: { state: 'unknown', reasons: ['missing'] } } })
  expect((await get()).body).toMatchObject({ review: empty.review, selfChecks: { passed: 0, missing: 1 } })
})

it('rejects an independent v2 pass that hides the recorded first failure or claims self-check credit', async () => {
  const { settle, get } = await fixture()
  const row = settle('rechecked', 100, 'fail')
  const episode = { ...episodeFor(row), deliveryPolicyVersion: 2, level: 'L1', reviewMode: 'single',
    selfCheck: 'not_required', selfCheckRef: null, reviewFinal: 'pass',
    review: { first: 'fail', rounds: 2, results: { fail: 1, pass: 1 } } }
  const write = (fields: object) => writeFileSync(row.metrics, JSON.stringify({ ...row.summary, episode: { ...episode, ...fields } }))
  write({})
  expect((await get()).body).toMatchObject({ complete: 1, review: { pass: 0, fail: 1 } })
  write({ confidence: { ...confidence, review: { state: 'partial', reasons: ['review_note_mismatch'] } } })
  expect((await get()).body).toMatchObject({ complete: 0, partial: 1, delivery: { count: 1 }, review: empty.review })
  const invalid = { ...episodeFor(row), confidence: { ...confidence, review: { state: 'unknown', reasons: ['review_policy'] } } }
  writeFileSync(row.metrics, JSON.stringify({ ...row.summary, episode: invalid }))
  expect((await get()).body).toMatchObject({ complete: 0, partial: 1, review: empty.review })
  for (const conflict of [{ review: { first: 'pass', rounds: 1, results: { pass: 1 } } },
    { review: row.summary.checks.review }, { selfCheck: 'pass' }]) {
    write(conflict)
    expect((await get()).body).toEqual({ ...empty, failed: 1 })
  }
})

async function restarted(grantAt = -1) {
  const { settle, get, store } = await fixture()
  const row = settle('restarted', 1400, null, grantAt)
  const { ticket, metrics, finals, at } = row, startedAt = at(0)
  const tail = ticket.assignments[0]!
  tail.createdAt = at(400)
  tail.startedAt = at(900)
  ticket.assignments.unshift(
    { id: 'first', state: 'ended', createdAt: startedAt, startedAt, endedAt: at(100), endedReason: 'hostRestarted' },
    { id: 'middle', state: 'ended', createdAt: at(100), startedAt: at(300), endedAt: at(400), endedReason: 'hostRestarted' },
  )
  store.tickets.save(ticket)
  const fact = { ...row.fact, dispatchedAt: tail.createdAt, startedAt: tail.startedAt }
  const summary = { ...row.summary, startedAt: tail.startedAt, deliveryMs: 500, checks: null, partial: true, issues: ['gap', 'missing_manual'] }
  const episode = { ...episodeFor(row), segments: ['first', 'middle', tail.id], level: 'L3',
    review: { first: 'fail', rounds: 2, results: { fail: 1, pass: 1 } },
    confidence: { ...confidence, overhead: { state: 'unknown', reasons: ['gap'] } } }
  writeFileSync(finals, JSON.stringify(fact))
  writeFileSync(metrics, JSON.stringify({ ...summary, episode }))
  return { get, store, ticket, metrics, finals, fact, summary, episode, startedAt, at }
}

it('starts a fresh episode after a grant change between restart and launch and rejects a splice across grants', async () => {
  // Both predecessors ended before the new grant (at 600); neither produced a finalization.
  const { get, metrics, fact, summary, episode } = await restarted(600)
  const fresh = { ...episode, segments: [fact.segment], startedAt: fact.startedAt, deliveryMs: 500 }
  writeFileSync(metrics, JSON.stringify({ ...summary, episode: fresh }))
  expect((await get()).body).toEqual({ ...empty, partial: 1, delivery: { count: 1, p50Ms: 500, p90Ms: 500 },
    review: { pass: 0, fail: 1, blocked: 0 } })
  writeFileSync(metrics, JSON.stringify({ ...summary, episode }))
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
})

it('distinguishes permission renewal during downtime from a capture resumed under that grant', async () => {
  const { get, metrics, store, ticket, fact, summary, episode, at } = await restarted(350)
  const key = KV.workflow.capture(ticket.id, 'middle')
  store.set(key, '1:2:3')
  const fresh = { ...episode, segments: [fact.segment], startedAt: fact.startedAt, deliveryMs: 500 }
  const resumed = { ...episode, segments: ['middle', fact.segment], startedAt: at(300), deliveryMs: 1100 }
  const project = (value: typeof episode) => writeFileSync(metrics, JSON.stringify({ ...summary, episode: value }))
  project(fresh)
  expect((await get()).body).toMatchObject({ failed: 0, delivery: { count: 1, p50Ms: 500 } })
  project(resumed)
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
  store.set(key, fact.grant)
  expect((await get()).body).toMatchObject({ failed: 0, delivery: { count: 1, p50Ms: 1100 } })
  project(fresh)
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
})

it('counts the full wall time and first review across host restarts even when the tail has no notes', async () => {
  const { get } = await restarted()
  expect((await get()).body).toEqual({ ...empty, partial: 1,
    delivery: { count: 1, p50Ms: 1400, p90Ms: 1400 }, review: { pass: 0, fail: 1, blocked: 0 } })
})

it('anchors a restarted follow-up at the first read after the preceding ready, not the original dispatch', async () => {
  const { get, ticket, store, metrics, finals, fact, summary, episode, startedAt, at } = await restarted()
  ticket.inputs.push({ id: 'more', kind: 'trigger', triggerId: 'more', deliveredTo: 'first', at: at(45), readAt: at(50) },
    { id: 'later', kind: 'trigger', triggerId: 'later', deliveredTo: 'first', at: at(65), readAt: at(70) })
  store.tickets.save(ticket)
  const prior = { ticket: ticket.id, segment: 'first', grant: fact.grant, startedAt, readyAt: at(40), missingTail: false }
  writeFileSync(finals, [JSON.stringify(prior), JSON.stringify(fact)].join('\n'))
  const save = (id: string, ms: number) => writeFileSync(metrics, JSON.stringify({ ...summary, episode: { ...episode,
    segments: [id, 'middle', fact.segment], startedAt: at(ms), deliveryMs: 1400 - ms } }))
  save('first-more', 50)
  expect((await get()).body).toMatchObject({ partial: 1, delivery: { count: 1, p50Ms: 1350 } })
  save('first-later', 70)
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
  writeFileSync(metrics, JSON.stringify({ ...summary, episode: { ...episode,
    segments: ['middle', fact.segment], startedAt: at(300), deliveryMs: 1100 } }))
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
})

it('does not join through a committed or pending follow-up and resumes only after the last confirmed ready', async () => {
  const { get, ticket, store, metrics, finals, fact, summary, episode, startedAt, at } = await restarted()
  ticket.inputs.push({ id: 'one', kind: 'trigger', triggerId: 'one', deliveredTo: 'first', at: at(45), readAt: at(50) },
    { id: 'two', kind: 'trigger', triggerId: 'two', deliveredTo: 'first', at: at(65), readAt: at(70) })
  store.tickets.save(ticket)
  const prior = { ticket: ticket.id, segment: 'first', grant: fact.grant, startedAt, readyAt: at(40), missingTail: false }
  const one = { ...prior, segment: 'first-one', startedAt: at(50), readyAt: at(60) }
  const pending = KV.workflow.pending(`${ticket.id}:${one.segment}:${fact.grant}`)
  store.set(pending, { ...one, directory: ticket.execution!.directory })
  writeFileSync(finals, [JSON.stringify(prior), JSON.stringify(fact)].join('\n'))
  writeFileSync(metrics, JSON.stringify({ ...summary, episode: { ...episode,
    segments: ['first-one', 'middle', fact.segment], startedAt: at(50), deliveryMs: 1350 } }))
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
  // A read after the pending ready means that simply dropping this Assignment would also be unsafe.
  writeFileSync(metrics, JSON.stringify({ ...summary, episode: { ...episode,
    segments: ['middle', fact.segment], startedAt: at(300), deliveryMs: 1100 } }))
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
  store.delete(pending)
  writeFileSync(finals, [JSON.stringify(one), JSON.stringify(fact), JSON.stringify(prior)].join('\n'))
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
  writeFileSync(metrics, JSON.stringify({ ...summary, episode: { ...episode,
    segments: ['first-one', 'middle', fact.segment], startedAt: at(50), deliveryMs: 1350 } }))
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
  writeFileSync(metrics, JSON.stringify({ ...summary, episode: { ...episode,
    segments: ['first-two', 'middle', fact.segment], startedAt: at(70), deliveryMs: 1330 } }))
  expect((await get()).body).toMatchObject({ partial: 1, delivery: { count: 1, p50Ms: 1330 } })
})

it('requires a real preceding ready and no later closure before joining interrupted follow-up work', async () => {
  const { get, ticket, store, metrics, finals, fact, summary, episode, startedAt, at } = await restarted()
  ticket.inputs.push({ id: 'more', kind: 'trigger', triggerId: 'more', deliveredTo: 'first', at: at(45), readAt: at(50) })
  store.tickets.save(ticket)
  const prior = { ticket: ticket.id, segment: 'first', grant: fact.grant, startedAt, readyAt: at(40), missingTail: false }
  writeFileSync(metrics, JSON.stringify({ ...summary, episode: { ...episode,
    segments: ['first-more', 'middle', fact.segment], startedAt: at(50), deliveryMs: 1350 } }))
  for (const patch of [{ provisional: true }, { startedAt: at(10) }, { endedAt: at(40), outcome: 'completed' }]) {
    writeFileSync(finals, [JSON.stringify({ ...prior, ...patch }), JSON.stringify(fact)].join('\n'))
    expect((await get()).body, JSON.stringify(patch)).toEqual({ ...empty, failed: 1 })
  }
  const foreign = { ...prior, segment: 'first-more', grant: '1:2:3', startedAt: at(50), readyAt: at(80) }
  writeFileSync(finals, [prior, foreign, fact].map(row => JSON.stringify(row)).join('\n'))
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
  writeFileSync(finals, [JSON.stringify(prior), JSON.stringify(fact)].join('\n'))
  ticket.assignments[0]!.report = { state: 'ready', at: at(80), summary: 'private' }
  store.tickets.save(ticket)
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
})

it('keeps a verified review when the first segment has no observed start, without falling back to tail timing', async () => {
  const { get, metrics, summary, episode } = await restarted()
  writeFileSync(metrics, JSON.stringify({ ...summary, episode: { ...episode, startedAt: null, deliveryMs: null,
    confidence: { ...episode.confidence, delivery: { state: 'unknown', reasons: ['missing_start'] } } } }))
  expect((await get()).body).toEqual({ ...empty, partial: 1, review: { pass: 0, fail: 1, blocked: 0 } })
})

it('refuses a fabricated start, truncated restart chain or invalid episode evidence', async () => {
  const { get, metrics, summary, episode, fact, at } = await restarted()
  for (const patch of [
    { grant: '1:2:3' }, { segments: [] }, { segments: ['first', fact.segment] },
    { segments: ['middle', 'first', fact.segment] }, { segments: ['first', 'middle', 'another'] },
    { startedAt: at(10), deliveryMs: 1390 }, { readyAt: at(1300), deliveryMs: 1300 }, { deliveryMs: 500 },
    { review: { first: 'fail', rounds: 2, results: { pass: 2 } } }, { level: 'other' }, { simulated: true },
    { confidence: { ...confidence, agents: undefined } }, { confidence: { ...confidence, extra: verified } },
    { confidence: { ...confidence, review: { state: 'partial', reasons: [] } } },
    { confidence: { ...confidence, delivery: { state: 'verified', reasons: ['gap'] } } },
    { segments: ['middle', fact.segment], startedAt: at(300), deliveryMs: 1100 },
    { segments: [fact.segment], startedAt: at(900), deliveryMs: 500 },
  ]) {
    writeFileSync(metrics, JSON.stringify({ ...summary, episode: { ...episode, ...patch } }))
    expect((await get()).body, JSON.stringify(patch)).toEqual({ ...empty, failed: 1 })
  }
})

it('never crosses a reopened assignment, previous ready or still-pending finalization', async () => {
  const { get, ticket, fact, finals, store, startedAt, at } = await restarted()
  const first = ticket.assignments[0]!
  for (const change of [{ endedReason: undefined }, { endedReason: 'retried' }, { endedAt: at(310) }, { createdAt: at(50) },
    { report: { state: 'ready' as const, at: at(80), summary: 'private' } }]) {
    store.tickets.save({ ...ticket, assignments: [{ ...first, ...change }, ...ticket.assignments.slice(1)] })
    expect((await get()).body, JSON.stringify(change)).toEqual({ ...empty, failed: 1 })
  }
  store.tickets.save(ticket)
  const prior = { ticket: ticket.id, segment: first.id, grant: fact.grant, startedAt, readyAt: at(80), missingTail: true }
  for (const grant of [fact.grant, '1:2:3']) {
    writeFileSync(finals, [JSON.stringify(fact), JSON.stringify({ ...prior, grant })].join('\n'))
    expect((await get()).body).toEqual({ ...empty, failed: 1 })
  }
  writeFileSync(finals, JSON.stringify(fact))
  store.set(KV.workflow.pending(`${ticket.id}:${first.id}:${fact.grant}`), { ...prior, directory: ticket.execution!.directory })
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
})

it('does not count an old tail as a whole episode if the host still shows an unfinished restart', async () => {
  const { get, summary, metrics } = await restarted()
  writeFileSync(metrics, JSON.stringify({ ...summary, issues: ['record_overlap'], firstReview: 'pass',
    checks: { review: { first: 'pass', rounds: 1, results: { pass: 1 } } } }))
  expect((await get()).body).toEqual({ ...empty, partial: 1 })
})

it('counts verified episode metrics independently, including reconciled reviews instead of manual verdicts', async () => {
  const { settle, get } = await fixture()
  const noNotes = settle('no-notes', 120)
  writeFileSync(noNotes.metrics, JSON.stringify({ ...noNotes.summary, checks: null, partial: true, issues: ['missing_manual'],
    episode: { ...episodeFor(noNotes), confidence: { ...confidence, review: { state: 'unknown', reasons: ['missing_manual'] } } } }))
  const corrected = settle('corrected', 200, 'pass')
  writeFileSync(corrected.metrics, JSON.stringify({ ...corrected.summary, partial: true, issues: ['gap'],
    episode: { ...episodeFor(corrected), review: { first: 'blocked', rounds: 2, results: { blocked: 1, pass: 1 } },
      confidence: { ...confidence, delivery: { state: 'partial', reasons: ['gap'] } } } }))
  const uncertain = settle('uncertain', 300, 'fail')
  writeFileSync(uncertain.metrics, JSON.stringify({ ...uncertain.summary, episode: { ...episodeFor(uncertain),
    confidence: { ...confidence, review: { state: 'partial', reasons: ['conflict'] } } } }))
  expect((await get()).body).toEqual({ ...empty, complete: 1, partial: 2,
    delivery: { count: 2, p50Ms: 120, p90Ms: 300 }, review: { pass: 0, fail: 0, blocked: 1 } })
})

it('validates single-segment timing and level against the raw projection, including a merge without ready', async () => {
  const { settle, get } = await fixture()
  const row = settle('merge', null, 'pass')
  const summary = { ...row.summary, level: 'L2' }
  const episode = { ...episodeFor(row), level: 'L2',
    confidence: { ...confidence, delivery: { state: 'unknown', reasons: ['missing_ready'] } } }
  writeFileSync(row.metrics, JSON.stringify({ ...summary, episode }))
  expect((await get()).body).toEqual({ ...empty, complete: 1, review: { pass: 1, fail: 0, blocked: 0 } })
  for (const patch of [{ readyAt: summary.endedAt, deliveryMs: 500, confidence }, { level: 'L3' }]) {
    writeFileSync(row.metrics, JSON.stringify({ ...summary, episode: { ...episode, ...patch } }))
    expect((await get()).body, JSON.stringify(patch)).toEqual({ ...empty, failed: 1 })
  }
})

it('requires the original live grant and registration before reading any metrics, including after renewal', async () => {
  const { settle, get, store } = await fixture()
  const revoked = settle('revoked')
  expect(realpathSync(revoked.gate)).toBe(join(revoked.out, 'active-v2.json'))
  unlinkSync(revoked.gate)
  const invalid = settle('invalid-grant')
  writeFileSync(invalid.gate, 'null')
  const wrong = settle('wrong')
  writeFileSync(wrong.gate, JSON.stringify({ ticket: 'another' }))
  const swapped = settle('swapped')
  writeFileSync(join(swapped.directory, 'TICKET.md'), 'Ticket `another`，分支 `secret`')
  const repo = settle('overlap')
  writeFileSync(join(repo.directory, '.repos.tsv'), 'repo\tPR\tobservability\tmain\tbase\n')
  const linked = settle('alias')
  const alias = join(linked.directory, '..', 'symlink')
  symlinkSync(linked.directory, alias, 'dir')
  store.tickets.save({ ...linked.ticket, execution: { ...linked.ticket.execution!, directory: alias } })
  const unregistered = settle('unregistered')
  store.delete(KV.workflow.closed(unregistered.ticket.id))
  for (const item of [revoked, wrong, swapped, repo, linked, unregistered]) writeFileSync(item.metrics, 'private invalid data')
  expect((await get()).body).toEqual({ ...empty, missing: 1 })
  writeFileSync(revoked.gate, JSON.stringify({ ticket: revoked.ticket.id }))
  expect((await get()).body).toEqual({ ...empty, missing: 2 })
})

it('rejects simulations, foreign or inconsistent projections and invalid measurements', async () => {
  const { settle, get } = await fixture()
  const { summary, metrics } = settle('invalid', 100, 'pass')
  for (const patch of [
    { gaps: ['simulation'] }, { simulated: true }, { issues: ['simulation'], partial: true },
    { ticket: 'other' }, { status: 'stopped' }, { issues: ['missing_tail'] }, { partial: 'false' },
    { deliveryMs: -1 }, { deliveryMs: '100' }, { deliveryMs: 101 }, { firstReview: 'yes' },
    { checks: { review: { first: 'fail', rounds: 1, results: { fail: 1 } } } },
    { checks: null, firstReview: null }, { checks: { review: { first: 'pass', rounds: 0, results: {} } } },
    { checks: { review: { first: 'pass', rounds: 2, results: { fail: 2 } } } },
    { checks: { review: { first: 'pass', rounds: 2, results: { pass: 1 } } } },
    { startedAt: at(50) }, { readyAt: at(300) }, { outcome: 'closed' },
  ]) {
    writeFileSync(metrics, JSON.stringify({ ...summary, ...patch }))
    expect((await get()).body, JSON.stringify(patch)).toEqual({ ...empty, failed: 1 })
  }
})

it('does not accept duplicated, provisional or foreign facts even with matching projected numbers', async () => {
  const { settle, get } = await fixture()
  const { fact, finals, metrics, summary } = settle('fact')
  for (const rows of [[fact, fact], [{ ...fact, ticket: 'other' }], [{ ...fact, provisional: true }],
    [{ ...fact, missingTail: true }], [{ ...fact, grant: 'invalid' }], [{ ...fact, simulated: true }]]) {
    writeFileSync(finals, rows.map(row => JSON.stringify(row)).join('\n'))
    expect((await get()).body).toEqual({ ...empty, failed: 1 })
  }
  writeFileSync(finals, JSON.stringify({ ...fact, endedAt: at(200), readyAt: at(200) }))
  writeFileSync(metrics, JSON.stringify({ ...summary, endedAt: at(200), readyAt: at(200), deliveryMs: 200 }))
  expect((await get()).body).toEqual({ ...empty, failed: 1 })
})

it('never follows a projection link and bounds file reads even for valid-looking JSON', async () => {
  const { settle, get } = await fixture()
  const linked = settle('linked')
  const outside = join(linked.directory, 'outside')
  writeFileSync(outside, JSON.stringify(linked.summary))
  expect(realpathSync(linked.metrics)).toBe(join(linked.out, 'metrics.json'))
  unlinkSync(linked.metrics)
  symlinkSync(outside, linked.metrics)
  const hard = settle('hard')
  linkSync(hard.finals, join(hard.directory, 'copy'))
  const large = settle('large')
  writeFileSync(large.metrics, JSON.stringify(large.summary) + ' '.repeat(1024 * 1024))
  const invalid = settle('encoding')
  const bytes = Buffer.from(JSON.stringify({ ...invalid.summary, workflow: 'XX' }))
  bytes[bytes.indexOf('XX')] = 0xff
  writeFileSync(invalid.metrics, bytes)
  expect((await get()).body).toEqual({ ...empty, failed: 4 })
})
