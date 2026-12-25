import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { key, type ReportState, type Ticket } from '../src/core/index.ts'
import { DISPATCHER_PRESET } from '../src/dispatcher.ts'
import { apply as installLocal, DISPATCHER_THREADS, LOCAL, LOCAL_KIND, localReply, localTrigger, OWNER } from '../src/sources/local.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const at = '2026-12-21T00:00:00.000Z'
let h: Host
beforeEach(async () => {
  h = await startRuntime()
  installLocal({ orchestrator: h.runtime, effect: (effect: () => void) => effect() } as never)
  await vi.waitFor(() => expect(h.runtime.sources.policyPart(LOCAL)?.allowed).toEqual([{ id: OWNER }]))
  await h.runtime.idle()
})
afterEach(async () => { await h.stop() })

function thread(session: string, id: string, subscriptions: string[]) {
  const { store } = h.runtime, { state } = h.runtime.context(LOCAL_KIND)
  const index = DISPATCHER_THREADS(session)
  state.set(index, [...state.get(index) ?? [], id])
  const trigger = localTrigger({ title: id, body: 'Please investigate.' }, id, at, session)
  store.triggers.save(trigger)
  store.threads.save({ key: `local:${id}`, ref: trigger.threads[0]!, createdAt: at, subscriptions, correlated: [], pending: [], meta: {} })
}
function ticket(id: string, origin: string, fields: Partial<Ticket> = {}) {
  const triggerId = key(LOCAL, origin)
  h.runtime.store.tickets.save({ id, title: `Fix ${id}`, decisionId: id, createdAt: at, updatedAt: at,
    origin: { triggerId, triggerIds: [triggerId] }, channels: [], inputs: [], undelivered: [],
    mandate: { actor: { source: LOCAL, id: OWNER }, basis: { via: 'addressed', addressed: 'direct' }, policyVersion: '1', scope: id, strength: 'explicit' },
    execution: { name: id, assignment: id, directory: `/work/${id}` },
    assignments: [{ id, state: 'running', startedAt: at, createdAt: at }], ...fields })
}

type Handler = (req: unknown, res: unknown, peer?: unknown) => Promise<void>
type Event = { type: string; data?: unknown }
const start = { type: 'turn/start' }
const write = (todos: unknown[]) => ({ type: 'todo/write', data: { todos } })
/** Exercise the signed-in web route; the 0.3 Host supplies a read-only lease, never an Agent. */
function panel(onRead?: () => void) {
  let handler!: Handler
  const selected = new Map<string, string>()
  const logs = new Map<string, { events: Event[]; source: 'live' | 'prepared'; cwd: string; parentSession?: string; revision?: string }>()
  function worker(id: string, events: Event[], source: 'live' | 'prepared' = 'live') {
    logs.set(`worker-${id}`, { events, source, cwd: `/work/${id}`, revision: source === 'prepared' ? `v${events.length}` : undefined })
    selected.set(`worker-${id}`, 'dsh-superagent-worker')
  }
  const dispose = vi.fn()
  const observeSession = vi.fn(async (id: string) => {
    const log = logs.get(id), events = log?.events ?? []
    if (id === 'missing' || (!log && id.startsWith('worker-'))) throw new Error('private storage path')
    return {
      header: { id, cwd: log?.cwd ?? '/home', agentPreset: id === 'switched' ? DISPATCHER_PRESET : 'standard',
        parentSession: id === 'child' ? 'parent' : log?.parentSession },
      source: log?.source ?? 'live', cursor: events.length - 1, inheritedEventCount: 0, revision: log?.revision,
      data: {
        getState: (key: string) => key === 'agentPreset' ? { value: selected.get(id) ?? DISPATCHER_PRESET, meta: { error: false } } : undefined,
        readEvents: async (from: number, to: number) => { onRead?.(); return events.slice(from, to) },
      },
      [Symbol.dispose]: dispose,
    }
  })
  const sessionPersistence = { identity: Symbol('backend'), stat: async (id: string) => {
    const log = logs.get(id)
    return log && { revision: log.revision, header: { id, cwd: log.cwd, parentSession: log.parentSession } }
  } }
  // Neither sessions nor sessionQuery is in the plugin's inject list. Cordis only exposes them via ctx.get().
  const sessions = { get: (id: string) => logs.get(id)?.source === 'live' ? logs.get(id) : undefined }
  const ctx = { get: (key: string) => key === 'sessionQuery' ? { observeSession } : key === 'sessions' ? sessions : undefined,
    sessionPersistence, workspaceRegistry: { archivedSessionIds: [] as string[] },
    webServer: { host: '127.0.0.1', port: 3082, register: (route: { kind: string; handler: Handler }) => {
      if (route.kind === 'prefix') handler = route.handler
      return () => {}
    } } }
  registerHttp(ctx as never, h.runtime as unknown as HttpHost)
  async function get(id: string, detail = '1', kind = 'owner', signal = new AbortController().signal) {
    let status = 0, text = ''
    const url = `/orchestrator/api/dispatchers/${encodeURIComponent(id)}/progress?detail=${detail}`
    await handler({ method: 'GET', url, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' } },
      { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } }, { principal: { kind }, signal })
    return { status, body: JSON.parse(text) }
  }
  return { get, observeSession, selected, logs, worker, dispose, sessionPersistence, archived: ctx.workspaceRegistry.archivedSessionIds }
}

it('projects only ownership keys for ended tickets when history is not requested', () => {
  thread('alpha', 'one', [])
  ticket('active', 'one')
  ticket('old', 'one', { ended: { at, by: 'human', outcome: 'stopped' } })
  const triggerId = key(LOCAL, 'one')
  expect(h.runtime.store.read.originatingTickets(['local:one'], false)).toEqual(expect.arrayContaining([
    { id: 'old', triggerId },
    { id: 'active', triggerId, ticket: expect.objectContaining({ title: 'Fix active' }) },
  ]))
})

it('counts 128 ended tickets without touching their Workers until history is requested', async () => {
  const { get, worker, observeSession, sessionPersistence } = panel()
  const stat = vi.spyOn(sessionPersistence, 'stat')
  const ids = Array.from({ length: 128 }, (_, i) => `old-${i}`)
  thread('alpha', 'one', ['active', ...ids])
  ticket('active', 'one', { attention: { id: 'q', question: 'Which branch?' } })
  const todos = [{ content: 'Verify', status: 'in_progress' }]
  worker('active', [write(todos), start])
  for (const id of ids) {
    ticket(id, 'one', { ended: { at, by: 'executor', outcome: 'completed' } })
    worker(id, [write(todos)], 'prepared')
  }
  const counts = { open: 1, person: 1, total: 129 }
  expect((await get('alpha', '0')).body).toEqual(counts)
  const open = await get('alpha', 'open')
  expect(open).toMatchObject({ status: 200, body: { ...counts, tickets: [
    { id: 'active', ticketNumber: 1, stage: 'person', progress: { previous: true, todos } },
  ] } })
  expect(observeSession.mock.calls.map(([id]) => id)).toEqual(['alpha', 'alpha', 'worker-active'])
  const all = await get('alpha', '1')
  expect(all.body.tickets).toHaveLength(129)
  expect(all.body.tickets).toContainEqual(expect.objectContaining({ id: 'old-127', ticketNumber: 129, progress: { previous: false, todos } }))
  observeSession.mockClear()
  expect(await get('alpha', 'open')).toEqual(open)
  expect(observeSession.mock.calls.map(([id]) => id)).toEqual(['alpha', 'worker-active'])
  expect(stat).not.toHaveBeenCalled()
})

it('stops reading history pages and later Workers when the client cancels', async () => {
  const controller = new AbortController()
  const onRead = vi.fn(() => controller.abort())
  const { get, worker, observeSession } = panel(onRead)
  thread('alpha', 'one', ['a', 'b'])
  for (const id of ['a', 'b']) {
    ticket(id, 'one', { ended: { by: 'human', at, outcome: 'stopped' } })
    worker(id, Array(300).fill(start))
  }
  await get('alpha', '1', 'owner', controller.signal)
  expect(observeSession).toHaveBeenCalledTimes(2) // Dispatcher and one Worker
  expect(onRead).toHaveBeenCalledTimes(1)
})

it('retains unchanged history, withholding archived links and discarding stale steps on storage or session changes', async () => {
  const { get, worker, logs, archived, sessionPersistence } = panel()
  thread('alpha', 'one', ['a'])
  ticket('a', 'one', { ended: { at, by: 'human', outcome: 'stopped' } })
  const todos = [{ content: 'Done', status: 'completed' }]
  worker('a', [write(todos)], 'prepared')
  const first = await get('alpha')
  expect(first.body.tickets[0]).toMatchObject({ sessionId: 'worker-a', progress: { previous: false, todos } })
  expect(await get('alpha')).toEqual(first)
  archived.push('worker-a')
  const history = (await get('alpha')).body.tickets[0]
  expect(history).not.toHaveProperty('sessionId')
  expect(history.progress).toEqual(first.body.tickets[0].progress)
  archived.pop()
  expect(await get('alpha')).toEqual(first)
  worker('a', [write(todos), start], 'prepared')
  expect((await get('alpha')).body.tickets[0].progress).toEqual({ previous: true, todos })
  sessionPersistence.identity = Symbol('replaced')
  worker('a', [write(todos), write([])], 'prepared')
  expect((await get('alpha')).body.tickets[0]).not.toHaveProperty('progress')
  logs.delete('worker-a')
  expect((await get('alpha')).body.tickets[0]).toEqual({ id: 'a', ticketNumber: 1, title: 'Fix a', stage: 'ended', outcome: 'stopped', updatedAt: at,
    progress: 'unavailable' })
})

it('restores a cold previous list on first open, replaces it live, and distinguishes zero progress from no list or a clear', async () => {
  const { get, worker, logs, dispose, observeSession } = panel()
  thread('alpha', 'one', ['a', 'b'])
  ticket('a', 'one'); ticket('b', 'one')
  const done = Array.from({ length: 4 }, (_, index) => ({ content: `Step ${index}`, status: 'completed' }))
  const prior = [...done, { content: 'Testing', status: 'in_progress' }]
  const pending = done.map(item => ({ ...item, status: 'pending' }))
  const next = [...done, ...pending]
  const history = [start, write(prior), ...Array.from({ length: 300 }, () => ({ type: 'tool/result' })), start]
  worker('a', history, 'prepared')
  worker('b', [])
  logs.set('child-a', { events: [write(done.slice(0, 2))], source: 'live', cwd: '/work/a', parentSession: 'worker-a' })
  const a = { id: 'a', ticketNumber: 1, title: 'Fix a', stage: 'working', updatedAt: at, sessionId: 'worker-a' }
  const b = { id: 'b', ticketNumber: 2, title: 'Fix b', stage: 'working', updatedAt: at, sessionId: 'worker-b' }
  expect((await get('alpha')).body.tickets).toEqual([{ ...a, progress: { previous: true, todos: prior } }, b])
  worker('a', [...history, write(next)])
  worker('b', [start, write(pending)])
  expect((await get('alpha')).body.tickets).toEqual([
    { ...a, progress: { previous: false, todos: next } }, { ...b, progress: { previous: false, todos: pending } },
  ])
  worker('a', [...history, write([]), start])
  worker('b', [start, write(pending), write([])])
  expect((await get('alpha')).body.tickets).toEqual([a, b])
  expect(observeSession.mock.calls.map(([id]) => id)).not.toContain('child-a')
  expect(dispose).toHaveBeenCalledTimes(observeSession.mock.calls.length)
})

it('isolates unavailable or unrelated Workers and keeps completed lists independent of person actions', async () => {
  const { get, selected, worker, logs } = panel()
  const rejected = ['missing', 'unrelated', 'child', 'bad-list', 'not-worker']
  const states = ['ready', 'blocked', 'failed'] as const
  thread('alpha', 'one', [...rejected, ...states])
  const todos = Array.from({ length: 5 }, (_, i) => ({ content: `Step ${i}`, status: 'completed' }))
  for (const id of rejected) {
    ticket(id, 'one')
    if (id !== 'missing') worker(id, [write([{ content: 'Private', status: 'completed' }])])
  }
  logs.get('worker-child')!.parentSession = 'worker-elsewhere'
  logs.get('worker-unrelated')!.cwd = '/elsewhere'
  logs.get('worker-bad-list')!.events.push(write([{ content: 'Malformed', status: 'invalid' }]))
  selected.set('worker-not-worker', 'standard')
  for (const state of states) {
    ticket(state, 'one', { assignments: [{ id: state, state: 'running', createdAt: at, startedAt: at, report: { state, summary: state, at } }] })
    worker(state, [start, write(todos)])
  }
  const result = await get('alpha')
  expect(result).toMatchObject({ status: 200, body: { total: 8, open: 8, person: 3 } })
  expect(result.body.tickets).toEqual(expect.arrayContaining([
    ...rejected.map((id, index) => ({ id, ticketNumber: index + 1, title: `Fix ${id}`, updatedAt: at, stage: 'working', progress: 'unavailable',
      ...id === 'bad-list' && { sessionId: 'worker-bad-list' } })),
    ...states.map(id => expect.objectContaining({ id, sessionId: `worker-${id}`, stage: 'person', action: id === 'ready' ? 'review' : id,
      progress: { previous: false, todos } })),
  ]))
})

it.each(['1', 'open'])('withholds detail=%s when the local owner loses authorization during the Worker read', async detail => {
  thread('alpha', 'one', ['a']); ticket('a', 'one')
  const { get, worker } = panel(() => {
    const { store } = h.runtime, settings = store.settings()
    settings.policy.sources[LOCAL]!.allowed = []
    store.saveSettings(settings)
  })
  worker('a', [write([{ content: 'Private', status: 'pending' }])])
  const result = await get('alpha', detail)
  expect(result.status).toBe(403)
  expect(result.body).not.toHaveProperty('tickets')
  expect((await get('alpha', '0')).status).toBe(403)
})

it('requires the owner and the actual Dispatcher preset, excluding children, main and Worker identities', async () => {
  const { get, selected, observeSession } = panel()
  selected.set('switched', 'standard')
  expect((await get('alpha', '0', 'share-viewer')).status).toBe(403)
  expect((await get('alpha', 'other')).status).toBe(400)
  expect(observeSession).not.toHaveBeenCalled()
  expect(await get(h.runtime.masterId, '0')).toEqual({ status: 410, body: { error: 'Not a Dispatcher' } })
  for (const id of ['switched', 'child', 'worker-pretender', 'missing']) {
    expect(await get(id, '0'), id).toEqual({ status: 404, body: { error: 'Dispatcher unavailable' } })
  }
})

it('returns stages, reasons and the actual outcome without exposing another Dispatcher or changing tickets and messages', async () => {
  const { get, observeSession } = panel()
  const question = `Approve **both**?\n${'Details '.repeat(30)}`
  const reports: ReportState[] = ['ready', 'blocked', 'failed', 'handoff', 'waiting']
  thread('alpha', 'one', ['queued', 'stopped', 'a', 'b', ...reports, 'secret'])
  thread('alpha', 'two', ['b'])
  thread('beta', 'three', ['secret'])
  ticket('secret', 'three')
  ticket('queued', 'one', { assignments: [] })
  ticket('stopped', 'one', { ended: { by: 'human', outcome: 'stopped', at } })
  ticket('a', 'one', { attention: { id: 'question', question } })
  ticket('b', 'one', { delivery: { at, error: 'Not delivered' } })
  for (const state of reports) ticket(state, 'one', { assignments: [{ id: state, state: 'running', createdAt: at, startedAt: at,
    report: { state, summary: `${state} reason\nlong details`, at } }] })
  const { store } = h.runtime
  const snapshot = () => ({ tickets: store.tickets.list(), threads: store.threads.list(), messages: store.receipts.waiting(),
    delivered: h.deliveries.mock.calls.length, resolutions: h.controller.resolveAgent.mock.calls.length, created: h.controller.create.mock.calls.length })
  const before = snapshot()
  const result = await get('alpha')
  expect(result).toMatchObject({ status: 200, body: { total: 9, open: 8, person: 6 } })
  expect(result.body.tickets).toHaveLength(9)
  expect(result.body.tickets).toEqual(expect.arrayContaining([
    { id: 'queued', ticketNumber: 2, title: 'Fix queued', updatedAt: at, stage: 'working', action: 'queued' },
    expect.objectContaining({ id: 'stopped', stage: 'ended', outcome: 'stopped' }),
    expect.objectContaining({ id: 'a', stage: 'person', action: 'answer', reason: question }),
    expect.objectContaining({ id: 'b', stage: 'person', action: 'delivery', reason: 'Not delivered' }),
    expect.objectContaining({ id: 'blocked', stage: 'person', action: 'blocked', reason: 'blocked reason\nlong details' }),
    expect.objectContaining({ id: 'failed', stage: 'person', action: 'failed', reason: 'failed reason\nlong details' }),
    expect.objectContaining({ id: 'handoff', stage: 'person', action: 'handoff' }),
    expect.objectContaining({ id: 'ready', stage: 'person', action: 'review' }),
    expect.objectContaining({ id: 'waiting', stage: 'idle' }),
  ]))
  expect(observeSession.mock.calls.map(([id]) => id)).not.toContain('worker-secret')
  expect(await get('empty')).toEqual({ status: 200, body: { open: 0, person: 0, total: 0, tickets: [] } })
  expect(snapshot()).toEqual(before)
})

it('keeps a stopped ticket in its original Dispatcher history after unsubscribing', async () => {
  thread('alpha', 'one', ['a'])
  ticket('a', 'one', { ended: { at, by: 'human', outcome: 'stopped' }, assignments: [] })
  const { get } = panel()
  const before = await get('alpha')
  expect(before.body.tickets).toMatchObject([{ id: 'a', outcome: 'stopped' }])
  h.runtime.engine.unsubscribe('local:one')
  expect(h.runtime.store.threads.get('local:one')?.subscriptions).toEqual([])
  expect(await get('alpha')).toEqual(before)
  expect((await get('alpha', '0')).body).toEqual({ open: 0, person: 0, total: 1 })
  expect((await get('alpha', 'open')).body).toEqual({ open: 0, person: 0, total: 1, tickets: [] })
})

it('excludes context-only and other Dispatcher origins on the same Thread even from history counts', async () => {
  const { store } = h.runtime
  thread('alpha', 'one', ['own', 'context', 'foreign'])
  store.threads.save({ ...store.threads.get('local:one')!, context: ['context'] })
  const foreign = localReply('Private', 'one', 'beta', at, 'reply')
  store.triggers.save(foreign)
  const ended = { at, by: 'human', outcome: 'stopped' } as const
  ticket('own', 'one', { ended })
  ticket('context', 'one', { ended })
  ticket('foreign', 'one', { ended, origin: { triggerId: foreign.id, triggerIds: [foreign.id] } })
  const { get } = panel()
  const counts = { open: 0, person: 0, total: 1 }
  expect((await get('alpha', '0')).body).toEqual(counts)
  expect((await get('alpha', 'open')).body).toEqual({ ...counts, tickets: [] })
  expect((await get('alpha', '1')).body).toMatchObject({ ...counts, tickets: [{ id: 'own' }] })
})

it('counts each authorized ticket once without observing Workers, including on multi-ticket and shared threads', async () => {
  thread('alpha', 'one', ['a', 'b', 'foreign'])
  thread('alpha', 'two', ['b'])
  thread('beta', 'three', ['foreign'])
  thread('empty', 'undecided', [])
  ticket('a', 'one', { attention: { id: 'q', question: 'Which branch?' } })
  ticket('b', 'one')
  ticket('foreign', 'three', { ended: { outcome: 'completed', by: 'executor', at } })
  const { get, observeSession } = panel()
  expect(await get('alpha', '0')).toEqual({ status: 200, body: { open: 2, person: 1, total: 2 } })
  expect(await get('beta', '0')).toEqual({ status: 200, body: { open: 0, person: 0, total: 1 } })
  expect(await get('empty', '0')).toEqual({ status: 200, body: { open: 0, person: 0, total: 0 } })
  expect(observeSession.mock.calls.map(([id]) => id)).toEqual(['alpha', 'beta', 'empty'])
})
