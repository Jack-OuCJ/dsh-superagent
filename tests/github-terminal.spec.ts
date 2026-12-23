import { afterEach, expect, it, vi } from 'vitest'
import type { Thread, Ticket } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { githubKind, pollRound } from '../src/sources/github.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { testDeployment } from './fixtures/deployment.ts'

const repository = 'acme/widgets'
const url = `https://github.com/${repository}/pull/7`
const reads = ['pulls/7', 'issues/7/comments', 'pulls/7/comments', 'pulls/7/reviews']
afterEach(() => { vi.restoreAllMocks() })

function fixture() {
  const deployment = testDeployment({ repository })
  const thread: Thread = { key: 'github:7', ref: { source: 'github', id: '7' }, createdAt: new Date().toISOString(),
    meta: { repository, isPr: true, title: 'Fix', url }, subscriptions: ['ticket'], pending: [], correlated: [] }
  const state = new Map<string, unknown>()
  const receive = vi.fn()
  const ctx: SourceContext = {
    deployment, commands: new Commands(() => deployment, {}, new AbortController().signal), ready: Promise.resolve(), configured: () => true,
    config: vi.fn().mockReturnValue(githubKind.schema.parse({ repository })), receive, notify: vi.fn(), atomic: work => work(),
    state: { get: key => state.get(key) as never, set: (key, value) => { state.set(key, value) }, keys: () => [] },
    threads: { get: key => key === thread.key ? thread : undefined, subscribed: () => [thread],
      patch: (_, patch) => { Object.assign(thread.meta, patch) }, describe: vi.fn() },
    tickets: { get: () => undefined, open: () => [], branchOwner: () => undefined, bindThread: vi.fn(), threadClosed: vi.fn() },
    triggers: { get: () => undefined, latest: () => undefined, reached: () => [] },
    mainSession: vi.fn(), session: vi.fn(), report: vi.fn(),
  }
  const pr = { state: 'closed', merged: false, html_url: url, user: { login: 'alice' }, head: { sha: 'abc', ref: 'fix' } }
  const paths: string[] = []
  const notifications: unknown[] = []
  const notify = () => notifications.push({ repository: { full_name: repository }, subject: { url: `https://api.github.com/repos/${repository}/pulls/7` } })
  const comments: unknown[] = []
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_, [, endpoint]) => {
    const path = endpoint!.split('?')[0]!.replace(`repos/${repository}/`, '')
    if (path === 'notifications') return `HTTP/2 200\r\n\r\n${JSON.stringify(notifications.splice(0))}`
    paths.push(path)
    if (path === 'issues/7/comments') return JSON.stringify([comments.splice(0)])
    if (path === 'pulls/7') return JSON.stringify(pr)
    if (path === 'commits/abc/check-runs') return '[{"check_runs":[]}]'
    if (path === 'commits/abc/statuses' || reads.includes(path)) return '[[]]'
    throw new Error(`Unexpected path: ${path}`)
  })
  const poll = async () => { await pollRound(ctx); return paths.splice(0) }
  return { poll, pr, thread, ctx, receive, notify, comments }
}

it.each([false, true])('finishes the closing round but stops polling a subscribed PR thereafter (merged=%s)', async merged => {
  const { poll, pr, thread } = fixture()
  pr.merged = merged
  expect(await poll()).toEqual(reads)
  expect(await poll()).toEqual([])
  expect(thread.subscriptions).toEqual(['ticket'])
})

it.each([{ repository: 'acme/other' }, { number: 8 }, { state: 'unknown' }, { verified_at: null }])(
  'keeps reading a PR when its stored terminal observation is untrustworthy: %o', async patch => {
    const { poll, thread, pr } = fixture()
    thread.meta.verifiedPull = { repository, number: 7, state: 'merged', head_sha: 'abc', verified_at: thread.createdAt, ...patch }
    pr.state = 'open'
    expect(await poll()).toEqual(reads)
  })

it('honors a terminal observation under a verified former repository name', async () => {
  const { ctx, poll, thread } = fixture()
  ctx.deployment.repositoryAliases = ['acme/old-widgets']
  thread.meta.verifiedPull = { repository: 'acme/old-widgets', number: 7, state: 'closed', head_sha: 'abc', verified_at: thread.createdAt }
  expect(await poll()).toEqual([])
})

it('tracks live ticket CI and merge, including the last round of discussion', async () => {
  const { poll, pr, thread, ctx } = fixture()
  const ticket: Ticket = { id: 'ticket', title: 'Fix', decisionId: 'd', origin: { triggerId: 'source', triggerIds: ['source'] },
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
    channels: [], assignments: [], inputs: [], undelivered: [], createdAt: thread.createdAt, updatedAt: thread.createdAt,
    follows: [{ thread: thread.key, own: false }] }
  ctx.tickets.open = () => [ticket]
  ctx.tickets.get = () => ticket
  ctx.tickets.threadClosed = vi.fn((_, outcome, at) => { ticket.follows![0]!.closed = { outcome, at } })
  pr.state = 'open'
  expect(await poll()).toEqual(['pulls/7', 'commits/abc/check-runs', 'commits/abc/statuses', ...reads.slice(1)])
  pr.state = 'closed'
  pr.merged = true
  delete thread.meta.title // A report may have bound the PR without reading its Issue.
  expect(await poll()).toEqual(reads)
  expect(ctx.tickets.threadClosed).toHaveBeenCalledWith(thread.ref, 'merged', expect.any(String))
  expect(await poll()).toEqual([])
  expect(ticket.follows).toMatchObject([{ thread: thread.key, closed: { outcome: 'merged' } }])
})

it('retries a failed final discussion from its old cursor, then stops without a notification', async () => {
  const { poll, thread, comments, receive } = fixture()
  const run = vi.mocked(Commands.prototype.run)
  const read = run.getMockImplementation()!
  let failed = false
  run.mockImplementation(async (program, args) => {
    if (!failed && args[1]?.includes('issues/7/comments')) { failed = true; throw new Error('HTTP 503') }
    return read(program, args)
  })
  comments.push({ id: 87, body: 'Last note', user: { login: 'bob' }, created_at: thread.createdAt })
  await expect(poll()).rejects.toThrow('503')
  expect(thread.meta.pollError).toContain('503')
  run.mockClear()
  await poll()
  expect(receive).toHaveBeenCalledWith(expect.objectContaining({ text: 'Last note' }))
  expect(run.mock.calls.map(([, args]) => args[1]!.split('?')[0])).toEqual(['notifications',
    ...reads.slice(1).map(path => `repos/${repository}/${path}`)])
  expect(thread.meta.pollError).toBeUndefined()
  expect(await poll()).toEqual([])
})

it('gives a new reopen notification its own retry window when the final discussion retry expires', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const { poll, pr, notify } = fixture()
    const run = vi.mocked(Commands.prototype.run), read = run.getMockImplementation()!
    let fail = 'issues/7/comments'
    run.mockImplementation(async (program, args) => {
      if (fail && args[1]?.includes(fail)) { fail = ''; throw new Error('HTTP 503') }
      return read(program, args)
    })
    await expect(poll()).rejects.toThrow('503')
    vi.setSystemTime(Date.now() + 86400_000)
    pr.state = 'open'
    notify()
    fail = 'pulls/7'
    await expect(poll()).rejects.toThrow('503')
    vi.setSystemTime(Date.now() + 60_000)
    await poll()
    expect(await poll()).toEqual(reads)
  } finally { vi.useRealTimers() }
})

it('reads notified comments on the historical thread and resumes regular reads after a notified reopen', async () => {
  const { poll, pr, thread, notify, comments, receive } = fixture()
  await poll()
  notify()
  comments.push({ id: 12, body: 'Please reopen', user: { login: 'bob' }, created_at: new Date().toISOString() })
  expect(await poll()).toEqual(reads)
  expect(receive).toHaveBeenCalledWith(expect.objectContaining({ text: 'Please reopen', threads: [thread.ref] }))
  expect(await poll()).toEqual([])
  pr.state = 'open'
  notify()
  expect(await poll()).toEqual(reads)
  expect(await poll()).toEqual(reads)
  expect(thread.subscriptions).toEqual(['ticket'])
})
