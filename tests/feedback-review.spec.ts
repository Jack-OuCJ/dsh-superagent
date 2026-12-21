import { expect, it } from 'vitest'
import { feishu, startRuntime } from './fixtures/host.ts'

it('records merge and reviews only on the linked case and version, retaining prior findings across restart', async () => {
  const h = await startRuntime()
  try {
    const path = `feedback/OPT-${'7'.repeat(64)}`
    const post = (body: unknown) => h.api('POST', path, body)
    const sample = { asOf: '2026-01-01T00:00:00Z', evidence: 'M1' }
    const merge = { ...sample, action: 'merge', version: 'rev-1', workflow: 'workflow-b', mergedAt: '2026-02-01T00:00:00Z' }
    const review = { action: 'review', version: 'rev-1', workflow: 'workflow-b', asOf: '2026-03-01T00:00:00Z', evidence: 'report-1', verdict: 'watch' }
    expect((await post(merge)).status).toBe(409)
    const { ticket } = await h.acceptedTicket(feishu('optimization', 'Reduce redundant waits'))
    expect((await post({ ...sample, action: 'link', ticket: ticket.id })).status).toBe(200)
    expect((await post(review)).status).toBe(409)
    expect((await post(merge)).status).toBe(200)
    expect((await post({ ...review, workflow: 'unrelated' })).status).toBe(409)
    expect((await post({ ...review, asOf: sample.asOf })).status).toBe(409)
    expect((await post(review)).status).toBe(200)
    const failure = { ...review, evidence: 'report-2', verdict: 'rollback' }
    const result = await post(failure)
    expect(result.body.events).toMatchObject([{ action: 'link' }, merge, review, failure])
    await h.restart()
    expect(await post(failure)).toEqual(result)
    expect((await post({ ...review, verdict: 'retain', asOf: '2026-03-20T00:00:00Z' })).status).toBe(409)
    expect((await post({ ...merge, version: 'rev-2', workflow: 'workflow-c', mergedAt: '2026-04-01T00:00:00Z' })).status).toBe(200)
    expect((await post({ ...review, evidence: 'stale' })).status).toBe(409)
    expect((await h.api('GET', path)).body.events).toHaveLength(5)
  } finally { await h.stop() }
})
