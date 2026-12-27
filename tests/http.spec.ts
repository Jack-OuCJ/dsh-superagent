import { expect, it } from 'vitest'
import { z } from 'zod'
import { DISPATCH_ROUTE, registerHttp, sameOrigin } from '../src/app/http.ts'

const TOKEN = 'a'.repeat(43)
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown, peer?: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  const handlers = new Map<string, Handler>()
  const ctx = { webServer: { host, port: 3082, register: (route: { kind: string; path: string; auth?: string; handler: Handler }) => {
    handlers.set(`${route.kind}:${route.path}:${route.auth ?? 'required'}`, route.handler); return () => {}
  } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), dispatchToken: () => TOKEN, ...runtime } as unknown as HttpHost)
  /** Calls the panel route with a signed-in Peer, or with `anonymous` the dispatch route as a script without one. */
  return async (method: string, path: string, body?: unknown, headers: Headers = {}, anonymous = false) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    const handler = anonymous ? handlers.get(`exact:${DISPATCH_ROUTE}:anonymous`)! : handlers.get('prefix:/orchestrator:required')!
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } }, anonymous ? undefined : {})
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('only accepts manual ticket IDs and a separate explicit run confirmation', async () => {
  const runs: string[] = []
  const call = serve({ cleanup: { manualItems: () => ({ items: [] }), manualPreview: (tickets: string[]) => ({ tickets }),
    manualRun: (token: string) => { runs.push(token); return { rows: [] } } } })
  const preview = 'cleanup/manual/preview', run = 'cleanup/manual/run'
  expect(await call('GET', 'cleanup/manual')).toEqual({ status: 200, body: { items: [] } })
  expect(await call('POST', preview, { tickets: ['one'] })).toEqual({ status: 200, body: { tickets: ['one'] } })
  for (const body of [{ tickets: [] }, { tickets: ['one'], directory: '/work' }, { tickets: ['../other'] }]) {
    expect((await call('POST', preview, body)).status).toBe(400)
  }
  for (const body of [{ token: 'a' }, { token: 'a', confirm: false }, { token: 'a', confirm: true, tickets: ['other'] }]) {
    expect((await call('POST', run, body)).status).toBe(400)
  }
  expect((await call('POST', run, { token: 'a', confirm: true }, { origin: 'https://other.invalid' })).status).toBe(403)
  expect((await call('POST', run, { token: 'a', confirm: true })).status).toBe(200)
  expect(runs).toEqual(['a'])
})

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('rejects management requests when the webserver has not bound a port', () => {
  expect(sameOrigin({ headers: { host: '127.0.0.1:undefined', 'x-orchestrator-request': '1' } }, undefined)).toBe(false)
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('validates both IDs and requires local management authorization before rebinding', async () => {
  const seen: string[][] = []
  const call = serve({ rebindMaster: (id: string, expected: string) => {
    seen.push([id, expected]); return { masterId: id, previousMasterId: expected, changed: true }
  } })
  const body = { sessionId: 'target', expectedMasterId: 'old' }
  expect(await call('PUT', 'main-session', body, { origin: 'http://other.invalid' })).toMatchObject({ status: 403 })
  expect(await call('PUT', 'main-session', { ...body, sessionId: '../../other' })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'main-session', { sessionId: 'target' })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'main-session', body)).toEqual({ status: 200, body: { masterId: 'target', previousMasterId: 'old', changed: true } })
  expect(seen).toEqual([['target', 'old']])
})

it('takes a dispatch only as a same-origin request from this machine, and answers 202 with its Trigger id', async () => {
  const received: unknown[] = []
  const call = serve({
    sources: { kind: (id: string) => id === 'local' ? { kind: 'local' } : undefined },
    context: () => ({ config: () => ({}), receive: (trigger: { id: string }) => { received.push(trigger.id); return 'stored' },
      threads: { describe: () => {} } }),
  })
  const json = { title: 'Fix the footer', body: 'It overlaps the menu.' }
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { origin: 'http://evil.example' }]) {
    expect(await call('POST', 'triggers', json, headers), JSON.stringify(headers)).toMatchObject({ status: 403 })
  }
  expect(received).toEqual([])
  const answer = await call('POST', 'triggers', json)
  expect(answer).toEqual({ status: 202, body: { trigger_id: received[0] } })
  expect(await call('POST', 'triggers', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })

  // A script without a DSH sign-in reaches only the dispatch route, and only with the dispatch token.
  const bearer = { authorization: `Bearer ${TOKEN}` }
  expect(await call('POST', 'triggers', json, {}, true)).toMatchObject({ status: 401 })
  expect(await call('POST', 'triggers', json, { authorization: `Bearer ${'b'.repeat(43)}` }, true)).toMatchObject({ status: 401 })
  expect(await call('POST', 'triggers', json, { ...bearer, origin: 'http://evil.example' }, true)).toMatchObject({ status: 403 })
  expect(await call('POST', 'triggers', json, bearer, true)).toEqual({ status: 202, body: { trigger_id: received[1] } })
})
