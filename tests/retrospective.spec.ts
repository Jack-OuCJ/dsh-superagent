import { linkSync, mkdirSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { startRuntime } from './fixtures/host.ts'

const startedAt = '2026-01-01T00:00:00.000Z'
const at = (ms: number) => new Date(Date.parse(startedAt) + ms).toISOString()

async function fixture() {
  const h = await startRuntime()
  onTestFinished(async () => { vi.unstubAllEnvs(); await h.stop() })
  const base = realpathSync(h.directory), root = join(base, 'Projects/home-repo/work')
  vi.stubEnv('HOME', base)
  const { store } = h.runtime
  // Host records plus the two projections produced by finalize.py. No worker or raw events required.
  function settle(id: string, deliveryMs: number | null = 100, firstReview: string | null = null) {
    const directory = join(root, '20260101', id), out = join(directory, 'observability')
    mkdirSync(out, { recursive: true })
    writeFileSync(join(directory, 'TICKET.md'), `Ticket \`${id}\`，分支 \`private\`\n`)
    writeFileSync(join(directory, '.repos.tsv'), '')
    const gate = join(out, 'active-v2.json'), metrics = join(out, 'metrics.json'), finals = join(out, 'finalizations.jsonl')
    writeFileSync(gate, JSON.stringify({ ticket: id }))
    const stat = statSync(gate, { bigint: true }), grant = `${stat.dev}:${stat.ino}:${stat.ctimeNs}`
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
    return { ticket, directory, out, gate, metrics, finals, fact, summary }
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
