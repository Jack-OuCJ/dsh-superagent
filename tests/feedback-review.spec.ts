import { expect, it } from 'vitest'
import { feishu, startRuntime } from './fixtures/host.ts'

it('records merge and reviews only on the linked case and version, retaining prior findings across restart', async () => {
  const h = await startRuntime()
  try {
    const path = `feedback/OPT-${'7'.repeat(64)}`
    const post = (body: unknown) => h.api('POST', path, body)
    const sample = { asOf: '2026-01-01T00:00:00Z', evidence: 'M1' }
    const merge = { ...sample, action: 'merge', version: 'rev-1', workflow: 'workflow-b', mergedAt: '2026-02-01T00:00:00Z' }
    const samples = Array.from({ length: 30 }, (_, i) => String(i).padStart(64, '0'))
    const review = { action: 'review', samples, version: 'rev-1', workflow: 'workflow-b', asOf: '2026-03-01T00:00:00Z', evidence: 'report-1', verdict: 'watch' }
    expect(await post(merge)).toMatchObject({status: 400, body: {code: 'feedbackLink'}})
    const { ticket } = await h.acceptedTicket(feishu('optimization', 'Reduce redundant waits'))
    expect((await post({ ...sample, action: 'link', ticket: ticket.id })).status).toBe(200)
    expect((await post(review)).status).toBe(400)
    expect((await post(merge)).status).toBe(200)
    expect((await post({ ...review, workflow: 'unrelated' })).status).toBe(400)
    expect((await post({ ...review, asOf: sample.asOf })).status).toBe(400)
    expect((await post(review)).status).toBe(200)
    const failure = { ...review, evidence: 'report-2', verdict: 'rollback' }
    const result = await post(failure)
    expect(result.body.events).toMatchObject([{ action: 'link' }, merge, review, failure])
    const incidentAt = (result.body.events as { at: number }[]).at(-1)!.at
    await h.restart()
    expect(await post(failure)).toEqual(result)
    expect((await post({ ...review, verdict: 'retain', asOf: '2026-03-20T00:00:00Z' })).status).toBe(400)
    expect((await post({ ...review, verdict: 'retain', asOf: '2026-03-20T00:00:00Z', resampledAfter: incidentAt })).status).toBe(400)
    expect((await post({ ...merge, version: 'rev-2', workflow: 'workflow-c', mergedAt: '2026-04-01T00:00:00Z' })).status).toBe(200)
    expect((await post({ ...review, evidence: 'stale' })).status).toBe(400)
    expect((await h.api('GET', path)).body.events).toHaveLength(5)
    const resampling = { incidentAt, historyId: path.slice('feedback/'.length), violations: [], decision: 'expand',
      cuts: [4, 5, 6, 7].map(month => `2026-0${month}-10T00:00:00Z`) }
    const next = { ...review, version: 'rev-2', workflow: 'workflow-c', verdict: 'retain', asOf: '2026-08-01T00:00:00Z', resampling }
    expect((await post(next)).status).toBe(400) // reused incident samples
    const fresh = { ...next, samples: samples.map(hash => 'f' + hash.slice(1)) }
    expect((await post({ ...fresh, resampling: { ...resampling, violations: ['resample'] } })).status).toBe(400)
    expect((await post({ ...fresh, resampling: { ...resampling, historyId: 'another' } })).status).toBe(400)
    expect((await post(fresh)).status).toBe(200)
    const newer = { ...merge, version: 'rev-3', workflow: 'workflow-d', mergedAt: '2026-09-01T00:00:00Z',
      asOf: '2026-08-15T00:00:00Z', incidentSamples: fresh.samples }
    expect((await post(newer)).status).toBe(200)
    const oldProof = { ...resampling, cuts: ['2026-08-02', '2026-09-02', '2026-10-02', '2026-11-02'].map(day => day + 'T00:00:00Z') }
    expect((await post({ ...fresh, version: newer.version, workflow: newer.workflow, asOf: '2026-12-01T00:00:00Z', resampling: oldProof })).status).toBe(400)
  } finally { await h.stop() }
})

it('requires a new pilot after an incident in the original report, even before the first follow-up', async () => {
  const h = await startRuntime()
  try {
    const path = `feedback/OPT-${'b'.repeat(64)}`
    const post = (body: unknown) => h.api('POST', path, body)
    const sample = { asOf: '2026-01-01T00:00:00Z', evidence: 'M7' }
    const { ticket } = await h.acceptedTicket(feishu('initial', 'Address missed validation'))
    await post({ ...sample, action: 'link', ticket: ticket.id })
    const version = { version: 'rev-1', workflow: 'workflow-b' }
    expect((await post({ ...sample, ...version, action: 'merge', mergedAt: '2026-02-01T00:00:00Z', incidentSamples: ['b'.repeat(64)] })).status).toBe(200)
    const samples = Array.from({ length: 30 }, (_, i) => String(i).padStart(64, '0'))
    expect((await post({ ...version, samples, action: 'review', asOf: '2026-07-01T00:00:00Z', evidence: 'r', verdict: 'retain' })).status).toBe(400)
  } finally { await h.stop() }
})
