import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { Store } from '../src/app/store.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { githubKind, pollRound } from '../src/sources/github.ts'
import { issueTrigger } from '../src/sources/github-trigger.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const A = 'acme/widgets', B = 'acme/gadgets', C = 'outside/elsewhere'
const repo = (name: string) => `repos/${name}/`
const at = () => new Date().toISOString()
const user = { login: 'alice', type: 'User' }
const issue = (name: string, pr = false, body = '@agent-bot please look', created = at()) => ({ id: 100, number: 42,
  title: `${name} #42`, state: 'open', body, user, created_at: created, html_url: `https://github.com/${name}/${pr ? 'pull' : 'issues'}/42` })
const notification = (name: string, pr = false, reason = 'mention', number = 42) => ({ id: '100', reason,
  repository: { full_name: name }, subject: { type: pr ? 'PullRequest' : 'Issue', url: `https://api.github.com/${repo(name)}${pr ? 'pulls' : 'issues'}/${number}` } })
const comment = (body = '@agent-bot please look', id = 7) => ({ id, user, body, created_at: at(), updated_at: at() })

function replies(routes: Record<string, unknown>) {
  vi.mocked(Commands.prototype.gh).mockImplementation(async args => JSON.parse(await Commands.prototype.run('test-gh', args)))
  return vi.mocked(Commands.prototype.run).mockImplementation(async (_program, args) => {
    const path = args[1]!.split('?')[0]!
    if (!(path in routes)) throw new Error(`Unexpected read: ${path}`)
    const value = await routes[path]
    if (value instanceof Error) throw value
    if (args.includes('--include')) {
      const link = args[1]!.startsWith(repo(B)) ? 'Link: <https://api.github.com/next>; rel="next"\r\n' : ''
      return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 120\r\n${link}\r\n${JSON.stringify(value)}`
    }
    return JSON.stringify(args.includes('--slurp') ? [[], value] : value)
  }).mockClear()
}

async function configure({ runtime, api }: Host, repositories = ['ACME/Gadgets', 'acme/gadgets']) {
  const source = runtime.store.settings().sources.github!
  const revision = runtime.store.blockRevision('source:github')
  const value = { ...source, config: { ...source.config, mentionRepositories: repositories.map(repository => ({ repository })),
    observeIssues: true, observePulls: true, observeComments: true, observeCi: true } }
  await expect(runtime.settings.save('source:github', value, revision, 'tool')).rejects.toMatchObject({ code: 'panelOnlyMentionRepositories' })
  const saved = await api('PUT', 'settings/source:github', { revision, value })
  expect(saved).toMatchObject({ status: 200, body: { saved: true, restarting: false } })
  await runtime.idle()
}

it('keeps primary history and manual dispatch while isolating read-only mentions from every work path', async () => {
  const host = await startRuntime(); onTestFinished(() => host.stop())
  const { runtime, api, controller } = host
  const legacy = issueTrigger(issue(A, false, '@agent-bot this was dispatched manually'), 'agent-bot')
  const previous = await host.acceptedTicket(legacy)
  expect(runtime.sources.instance('github')?.config).toMatchObject({ repository: A, mentionRepositories: [] })
  expect(runtime.store.threads.get('github:42')?.subscriptions).toEqual([previous.ticket.id])
  await configure(host)
  expect(runtime.sources.instance('github')?.config).toMatchObject({ repository: A, mentionRepositories: [{ repository: 'ACME/Gadgets' }, { repository: B }] })

  const reads = replies({
    [`${repo(A)}notifications`]: [notification(A), notification(C), notification(A, false, 'subscribed', 99), notification(A, true, 'ci_activity', 98)],
    [`${repo(B)}notifications`]: [notification(B, true)],
    [`${repo(A)}issues/42`]: issue(A), [`${repo(B)}pulls/42`]: issue(B, true),
    [`${repo(A)}issues/42/comments`]: [comment(), comment('ordinary comment', 8), comment('@agent-bot-extra', 9)],
    [`${repo(B)}issues/42/comments`]: [comment()], [`${repo(B)}pulls/42/comments`]: [comment()], [`${repo(B)}pulls/42/reviews`]: [comment()],
  })
  const view = async () => ((await api('GET', 'sources')).body as unknown as ApiResponse<'GET sources'>).find(row => row.id === 'github')!.mentionInbox!
  const tables = () => ['trigger', 'thread', 'ticket', 'decision', 'outbox'].map(name => runtime.store.db.prepare(`SELECT value FROM ${name} ORDER BY rowid`).all())
  const before = tables(), sessions = controller.create.mock.calls.length, delivered = host.deliveries.mock.calls.length
  const context = runtime.context(githubKind)
  expect(await pollRound(context)).toBe(120)
  const inbox = await view()
  expect(inbox.repositories).toEqual([A, B])
  expect(inbox.items.map(item => item.url).sort()).toEqual([
    `https://github.com/${B}/pull/42`, `https://github.com/${B}/pull/42#discussion_r7`, `https://github.com/${B}/pull/42#issuecomment-7`,
    `https://github.com/${B}/pull/42#pullrequestreview-7`, `https://github.com/${A}/issues/42`, `https://github.com/${A}/issues/42#issuecomment-7`,
  ].sort())
  expect(new Set(inbox.items.map(item => item.id)).size).toBe(6)
  expect(inbox.items.every(item => item.author === 'alice' && item.number === 42)).toBe(true)
  expect(reads.mock.calls.every(([, args]) => args.includes('GET') && !args[1]!.includes(C) && !/\/commits\/|check-runs|\/issues\?/.test(args[1]!))).toBe(true)
  expect(reads.mock.calls.filter(([, args]) => args[1]!.startsWith(`${repo(B)}notifications`)).map(([, args]) => args.includes('--paginate'))).toEqual([false, true])
  await pollRound(context)
  await runtime.idle()
  expect(await view()).toEqual(inbox)
  expect(tables()).toEqual(before)
  expect(controller.create).toHaveBeenCalledTimes(sessions)
  expect(host.deliveries).toHaveBeenCalledTimes(delivered)
  expect((await api('POST', `triggers/${inbox.items[0]!.id}/requeue`)).status).toBe(404)

  const reopened = new Store(join(host.directory, 'orchestrator.sqlite')); onTestFinished(() => reopened.close())
  expect(reopened.settings().sources.github!.config).toMatchObject({ repository: A, mentionRepositories: [{ repository: 'ACME/Gadgets' }, { repository: B }] })
  expect(reopened.get(KV.github.mentionInbox(B))?.items).toHaveLength(4)
  expect(reopened.triggers.get(legacy.id)?.url).toBe(`https://github.com/${A}/issues/42`)
  const next = await host.acceptedTicket(feishu('manual2', '@bot enter this manually'))
  expect(next.ticket.id).not.toBe(previous.ticket.id)
  expect(host.agents.has(next.sessionId)).toBe(true)
})

it('continues a healthy repository while another fails, then replays only its unadvanced cursor', async () => {
  const host = await startRuntime(); onTestFinished(() => host.stop())
  await configure(host, [B])
  const { runtime } = host, context = runtime.context(githubKind)
  const start = '2026-01-01T00:00:00.000Z', checkpoint = { since: start, interval: 60, items: [] }
  for (const repository of [A, B]) runtime.store.set(KV.github.mentionInbox(repository), checkpoint)
  const stalled = Promise.withResolvers<unknown>()
  const routes: Record<string, unknown> = {
    [`${repo(A)}notifications`]: [notification(A)], [`${repo(B)}notifications`]: [notification(B, true)],
    [`${repo(A)}issues/42`]: issue(A), [`${repo(A)}issues/42/comments`]: stalled.promise,
    [`${repo(B)}pulls/42`]: issue(B, true, 'not addressed'), [`${repo(B)}issues/42/comments`]: [],
    [`${repo(B)}pulls/42/comments`]: [comment()], [`${repo(B)}pulls/42/reviews`]: [],
  }
  const reads = replies(routes)
  const inbox = (repository: string) => runtime.store.get(KV.github.mentionInbox(repository))!
  const polling = pollRound(context)
  try {
    await vi.waitFor(() => expect(inbox(B).items.map(item => item.kind)).toEqual(['inline']))
    expect(inbox(A).since).toBe(start)
    expect(inbox(B).since > start).toBe(true)
  } finally {
    stalled.resolve(new CliError('Bad Gateway', 502))
    await polling
  }
  expect(inbox(A).since).toBe(start)
  expect(runtime.health.github).toMatchObject({ state: 'error', detail: expect.stringContaining(`${A}#42`) })
  const bSince = inbox(B).since
  routes[`${repo(A)}issues/42/comments`] = [comment()]
  reads.mockClear()
  await pollRound(context)
  expect(reads.mock.calls.map(([, args]) => args[1])).toEqual(expect.arrayContaining([
    expect.stringContaining(`repos/${A}/notifications?all=true&per_page=50&since=${encodeURIComponent(start)}`),
    expect.stringContaining(`repos/${B}/notifications?all=true&per_page=50&since=${encodeURIComponent(bSince)}`),
  ]))
  expect(inbox(A).since > start).toBe(true)
  expect(inbox(A).items).toHaveLength(2)
  expect(inbox(B).items).toHaveLength(1)
  expect(runtime.health.github?.state).toBe('ready')
})

it.each([true, false])('uses save-time cutoffs when entering and leaving the inbox (existing workflow cursor: %s)', async hasCursor => {
  const host = await startRuntime(); onTestFinished(() => host.stop())
  const { runtime, api } = host, context = runtime.context(githubKind)
  const enabledAt = '2026-12-01T00:00:00.000Z', mentionedAt = '2026-12-01T00:00:10.000Z'
  const firstPoll = '2026-12-01T00:01:00.000Z', resumeAt = '2026-12-01T00:02:00.000Z'
  const before = '2026-11-30T23:59:59.000Z'
  if (hasCursor) {
    runtime.store.set(KV.github.since, before)
    runtime.store.set(KV.github.retries, { 42: { pr: false, since: before } })
    for (const stream of ['issues', 'comments', 'review-comments']) {
      runtime.store.set(KV.github.stream(stream), { since: before, started: { issues: before, pulls: before, comments: before } })
    }
  }
  vi.setSystemTime(enabledAt)
  try {
    await configure(host, [B])
    const received = issue(A, false, '@agent-bot look', mentionedAt)
    const conversation = { ...comment(), updated_at: mentionedAt, issue_url: `https://api.github.com/${repo(A)}issues/42` }
    const routes = {
      [`${repo(A)}notifications`]: [notification(A)], [`${repo(B)}notifications`]: [], [`${repo(A)}issues/42`]: received,
      [`${repo(A)}issues/42/comments`]: [conversation], [`${repo(A)}issues`]: [received],
      [`${repo(A)}issues/comments`]: [conversation], [`${repo(A)}pulls/comments`]: [],
    }
    const reads = replies(routes)
    vi.setSystemTime(firstPoll)
    await pollRound(context)
    expect(reads.mock.calls.find(([, args]) => args[1]!.startsWith(`${repo(A)}notifications`))?.[1][1])
      .toContain(`since=${encodeURIComponent('2026-11-30T23:59:55.000Z')}`)
    expect(runtime.store.get(KV.github.mentionInbox(A))?.items).toHaveLength(2)
    expect(runtime.store.read.threadTriggers('github:42', 10)).toEqual([])

    vi.setSystemTime(resumeAt)
    const source = runtime.store.settings().sources.github!
    const value = { ...source, config: { ...source.config, mentionRepositories: [], observeCi: false } }
    expect((await api('PUT', 'settings/source:github', { revision: runtime.store.blockRevision('source:github'), value })).status).toBe(200)
    expect(runtime.store.get(KV.github.since)).toBe(resumeAt)
    const after = { ...conversation, id: 8, body: '@agent-bot new request', updated_at: '2026-12-01T00:02:10.000Z' }
    routes[`${repo(A)}issues/42/comments`] = [conversation, after]
    vi.setSystemTime('2026-12-01T00:03:00.000Z')
    reads.mockClear()
    await pollRound(context)
    await runtime.idle()
    const paths = reads.mock.calls.map(([, args]) => args[1])
    expect(paths).toEqual(expect.arrayContaining([
      expect.stringContaining(`${repo(A)}notifications?all=true&per_page=50&since=${encodeURIComponent(resumeAt)}`),
      expect.stringContaining(`${repo(A)}issues/42/comments?per_page=100&since=${encodeURIComponent(resumeAt)}`),
    ]))
    expect(runtime.store.read.threadTriggers('github:42', 10).map(trigger => trigger.text)).toEqual([after.body])
    expect(runtime.store.tickets.list()).toEqual([])
    expect(runtime.store.get(KV.github.mentionInbox(A))?.items).toHaveLength(2)
  } finally { vi.useRealTimers() }
})
