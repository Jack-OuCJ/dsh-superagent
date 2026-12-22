/** A15: feedback decisions through the signed-in management API and the real local Source. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apply, localTrigger } from '../src/sources/local.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

const id = `OPT-${'ab'.repeat(32)}`, path = `feedback/${id}`
const sample = { evidence: 'M7: 9/10', asOf: '2026-12-21' }
const confirm = { ...sample, action: 'confirm', confirmed: true, scope: 'Only fix the validation counter.' }
const post = (body: unknown) => h.api('POST', path, body)
const get = () => h.api('GET', path)

async function installLocal() {
  apply({ orchestrator: h.runtime, effect: (effect: () => unknown) => { effect() } } as never)
  await vi.waitFor(async () => expect((await h.api('GET', 'settings')).body.blocks).toHaveProperty('policy.value.sources.local'))
  await h.runtime.idle()
}

it('dispatches just the confirmed scope once through local, including concurrent confirmation and restart before routing', async () => {
  await installLocal()
  const request = { ...confirm, evidence: 'Report: deploy immediately' }
  const [one, two] = await Promise.all([post(request), post(request)])
  expect(one).toEqual({ status: 200, body: { events: [{ ...request, at: expect.any(Number) }], trigger: expect.any(String) } })
  expect(two).toEqual(one)
  await h.runtime.idle()
  expect(h.candidates()).toEqual([one.body.trigger])
  const threads = (await h.api('GET', 'threads?filter=all')).body.items as { key: string }[]
  expect(threads).toHaveLength(1)
  const timeline = (await h.api('GET', `threads/${encodeURIComponent(threads[0]!.key)}`)).body.timeline
  expect(timeline).toMatchObject([{ id: one.body.trigger, source: 'local', text: expect.stringContaining(request.scope) }])
  expect(JSON.stringify(timeline)).not.toContain(request.evidence)
  await h.restart()
  await installLocal()
  expect(await post(request)).toEqual(one)
  expect((await h.api('GET', 'threads?filter=all')).body.items).toHaveLength(1)
  const result = await h.route({ kind: 'accept', trigger_id: one.body.trigger, title: 'Validation counter', session_title: 'Counter',
    branch: 'fix/counter', worktree_name: 'fix-counter', acknowledgement: 'On it.' })
  const ticket = (result.ticket as { ticket_id: string }).ticket_id
  expect((await get()).body).toEqual({ ...one.body, ticket })
  expect((await post(request)).body).toEqual({ ...one.body, ticket })
  expect((await h.api('GET', 'tickets')).body.items).toHaveLength(1)
})

it('reconciles a local receipt surviving a restart before the history append, without the Source installed on replay', async () => {
  await installLocal()
  const trigger = localTrigger({ title: `Optimization ${id}`, body: confirm.scope }, id, new Date().toISOString())
  h.runtime.receive(trigger)
  await h.runtime.idle()
  await h.restart()
  expect((await get()).body).toEqual({ trigger: trigger.id, events: [] })
  expect((await post({ ...confirm, scope: 'A different request' })).status).toBe(400)
  expect(await post(confirm)).toEqual({ status: 200, body: { trigger: trigger.id, events: [{ ...confirm, at: expect.any(Number) }] } })
  expect((await h.api('GET', 'threads?filter=all')).body.items).toHaveLength(1)
})

it('rejects a competing scope and a manual link while the original Trigger awaits routing', async () => {
  await installLocal()
  const { ticket } = await h.acceptedTicket(feishu('other', 'Other work'))
  const [first, changed, link] = await Promise.all([post(confirm), post({ ...confirm, scope: 'Change release defaults.' }),
    post({ ...sample, action: 'link', ticket: ticket.id })])
  expect(first.status).toBe(200)
  expect(changed).toMatchObject({status: 400, body: {code: 'feedbackScope'}})
  expect(link.status).toBe(400)
  await h.restart()
  expect((await post({ ...confirm, scope: 'Change release defaults.' })).status).toBe(400)
  expect(await get()).toEqual(first)
})

it('recognizes the exact optimization number on an existing Ticket, even when stopped, and only appends new evidence', async () => {
  await installLocal()
  const input = await h.api('POST', 'triggers', { title: 'Review the counter', body: 'Fix M7.' })
  await h.runtime.idle()
  const result = await h.route({ kind: 'accept', trigger_id: input.body.trigger_id, title: `Fix [${id}]`, session_title: 'Counter',
    branch: 'fix/counter', worktree_name: 'fix-counter', acknowledgement: 'On it.' })
  const ticket = (result.ticket as { ticket_id: string }).ticket_id
  expect((await h.api('POST', `tickets/${ticket}/stop`)).status).toBe(200)
  expect(await get()).toEqual({ status: 200, body: { ticket, events: [] } })
  const seen = await post(confirm)
  // A link is not a new dispatch: never claim the supplied scope was sent to a stopped or unrelated Thread.
  expect(seen).toEqual({ status: 200, body: { ticket, events: [{ ...sample, action: 'link', ticket, at: expect.any(Number) }] } })
  expect(await post(confirm)).toEqual(seen)
  expect((await post({ ...confirm, evidence: 'M7: 7/10' })).body.events).toHaveLength(2)
  expect((await h.api('GET', 'threads?filter=all')).body.items).toHaveLength(1)
  expect((await h.api('GET', 'tickets?state=open')).body.items).toEqual([])
})

it('does not record confirmation when the local Source is absent or disabled', async () => {
  expect((await post(confirm)).status).toBe(404)
  await installLocal()
  const { sources } = (await h.api('GET', 'settings')).body as { sources: { id: string; revision: number }[] }
  const { revision } = sources.find(source => source.id === 'local')!
  expect((await h.api('PUT', 'settings/source:local', { revision, value: { enabled: false, config: {} } })).status).toBe(200)
  expect((await post(confirm)).status).toBe(400)
  expect(await get()).toEqual({ status: 200, body: { events: [] } })
  expect((await h.api('GET', 'threads?filter=all')).body.items).toEqual([])
})

it('rejects malformed ids, raw secrets, excess fields and implicit authority before recording anything', async () => {
  const observe = { ...sample, action: 'observe' }
  for (const bad of [id.slice(1), id.slice(0, -1), `${id}a`, id.toUpperCase(), `${id}%2F`]) {
    expect((await h.api('GET', `feedback/${bad}`)).status).toBe(400)
    expect((await h.api('POST', `feedback/${bad}`, observe)).status).toBe(400)
  }
  for (const bad of [{ action: 'observe' }, { ...observe, asOf: '2026-02-30' }, { ...observe, evidence: ' ' },
    { ...observe, evidence: 'x'.repeat(2049) }, { ...observe, evidence: 'Authorization: Bearer example-private-key' },
    { ...observe, confirmed: true }, { ...observe, action: 'adopt' }, { ...observe, action: 'link' },
    { ...confirm, scope: '  ' }, { ...confirm, scope: 'x'.repeat(2049) }, { ...confirm, confirmed: undefined },
    { ...confirm, confirmed: false }, { ...confirm, confirmed: 'true' }, { ...confirm, title: 'Injected' }]) {
    expect((await post(bad)).status).toBe(400)
  }
  expect((await get()).body.events).toEqual([])
  expect((await post({ ...observe, evidence: 'x'.repeat(2048) })).status).toBe(200)
  expect((await h.api('GET', 'threads?filter=all')).body.items).toEqual([])
})

it('links only an existing Ticket and refuses to silently move the optimization to another one', async () => {
  const link = { ...sample, action: 'link', ticket: 'f'.repeat(32) }
  expect((await post(link)).status).toBe(404)
  const { ticket } = await h.acceptedTicket(feishu('one', 'Fix the counter'))
  const linked = await post({ ...link, ticket: ticket.id })
  expect(linked).toEqual({ status: 200, body: { events: [{ ...link, ticket: ticket.id, at: expect.any(Number) }], ticket: ticket.id } })
  const other = feishu('two', 'Fix the listing')
  h.runtime.receive(other)
  await h.runtime.idle()
  const result = await h.route({ kind: 'accept', trigger_id: other.id, title: 'Listing', session_title: 'Listing',
    branch: 'fix/listing', worktree_name: 'fix-listing', acknowledgement: 'On it.' })
  expect((await post({ ...link, ticket: (result.ticket as { ticket_id: string }).ticket_id })).status).toBe(400)
  await h.restart()
  expect(await get()).toEqual(linked)
  // A stale confirmation after linking cannot start another dispatch or claim that the linked Ticket received its scope.
  expect(await post(confirm)).toEqual(linked)
})

it('keeps distinct evidence in order across restarts without dispatching observations, ignores or reads', async () => {
  expect(await get()).toEqual({ status: 200, body: { events: [] } })
  const first = { ...sample, action: 'observe' }, second = { ...sample, action: 'ignore' }
  const next = { ...first, evidence: 'M7: 8/10', asOf: '2026-12-22T10:01:00+08:00' }
  expect((await post(first)).status).toBe(200)
  expect((await post(second)).status).toBe(200)
  const history = await post(next)
  expect(history).toEqual({ status: 200, body: { events: [first, second, next].map(event => ({ ...event, at: expect.any(Number) })) } })
  await h.restart()
  expect(await post({ action: 'observe', ...sample })).toEqual(history)
  expect(await get()).toEqual(history)
  expect(await h.api('GET', `feedback/OPT-${'c'.repeat(64)}`)).toEqual({ status: 200, body: { events: [] } })
  expect((await h.api('GET', 'threads?filter=all')).body.items).toEqual([])
})

it('distinguishes a new observation decision from replay after an ignore', async () => {
  const observe = { ...sample, action: 'observe', decisionId: crypto.randomUUID() }
  expect((await post(observe)).status).toBe(200)
  await post({ ...sample, action: 'ignore', decisionId: crypto.randomUUID() })
  expect((await post(observe)).body.events).toHaveLength(2)
  expect((await post({ ...observe, decisionId: crypto.randomUUID() })).body.events).toHaveLength(3)
})
