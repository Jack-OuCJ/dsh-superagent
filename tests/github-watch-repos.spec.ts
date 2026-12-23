import { expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import type { Deployment } from '../src/deployment.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { githubKind, githubRepositoryContexts, pollRound, watchGithub, type GithubConfig } from '../src/sources/github.ts'
import type { Health, SourceContext } from '../src/sources/host.ts'
import { testDeployment } from './fixtures/deployment.ts'

const primary = 'acme/widgets'
const extra = 'Acme/Docs'
const unavailable = 'acme/not-connected'
const raw = 'acme/unverified'
const included = (seconds = 60) => `HTTP/2 200\r\nX-Poll-Interval: ${seconds}\r\n\r\n[]`

function host(deployment: Deployment, config: GithubConfig, controller = new AbortController()) {
  const state = new Map<string, unknown>(), reports: Health[] = [], receive = vi.fn()
  const ctx: SourceContext = {
    deployment, commands: new Commands(() => deployment, {}, controller.signal), ready: Promise.resolve(), configured: () => true,
    config: <C extends Record<string, unknown>>(kind: string) => kind === githubKind.kind ? config as unknown as C : undefined,
    receive, notify: vi.fn(), atomic: work => work(),
    state: { get: key => state.get(key) as never, set: (key, value) => { if (value === undefined) state.delete(key); else state.set(key, value) }, keys: () => [] },
    threads: { get: () => undefined, subscribed: () => [], patch: vi.fn(), describe: vi.fn() },
    tickets: { get: () => undefined, open: () => [], branchOwner: () => undefined, bindThread: vi.fn(), threadClosed: vi.fn() },
    triggers: { get: () => undefined, latest: () => undefined, reached: () => [] },
    mainSession: vi.fn(async () => {}), session: vi.fn(async () => true), report: (_, health) => { reports.push(health) },
  }
  return { ctx, receive, state, reports }
}

it.each([0, 84])('uses one request per idle tick across nine repositories with %i terminal PRs', async count => {
  const names = Array.from({ length: 9 }, (_, i) => `acme/repo${i}`)
  const repositories = names.slice(1).map(repository => ({ repository }))
  const controller = new AbortController()
  const { ctx, reports } = host(testDeployment({ repository: names[0]!, repositories }),
    githubKind.schema.parse({ repository: names[0], additionalRepositories: repositories }), controller)
  const at = new Date().toISOString()
  const threads = Array.from({ length: count }, (_, i) => {
    const repository = names[i % names.length]!, number = Math.floor(i / names.length) + 1
    const id = repository === names[0] ? String(number) : `${repository}:${number}`
    const verifiedPull = { repository, number, head_sha: 'abc', state: i % 2 ? 'closed' : 'merged', verified_at: at }
    return { key: `github:${id}`, ref: { source: 'github', id }, createdAt: at, subscriptions: ['ticket'], pending: [], correlated: [],
      meta: { repository, isPr: true, number, title: 'Fix', verifiedPull } }
  })
  ctx.threads.subscribed = () => threads
  ctx.threads.get = key => threads.find(thread => thread.key === key)
  const run = vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_, [, endpoint]) => {
    const path = endpoint!.split('?')[0]!
    if (path.endsWith('notifications')) return included()
    if (/\/pulls\/\d+$/.test(path)) return JSON.stringify({ state: 'closed', user: { login: 'alice' }, head: { sha: 'abc', ref: 'fix' },
      html_url: path.replace('repos/', 'https://github.com/').replace('/pulls/', '/pull/') })
    return '[[]]'
  })
  vi.useFakeTimers()
  const watching = watchGithub(ctx, controller.signal)
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(reports.filter(report => report.state === 'ready')).toHaveLength(9)
    const paths = run.mock.calls.map(([, args]) => args[1]!.split('?')[0]!)
    const inbox = paths.filter(path => path.endsWith('notifications')).length
    expect({ inbox, perPull: paths.length - inbox }).toEqual({ inbox: 1, perPull: 0 })
    expect(paths).toEqual(['notifications'])
  } finally { controller.abort(); await watching; run.mockRestore(); vi.useRealTimers() }
})

it('reports a rate-limited deployment without launching any watcher or exposing an unverified account', async () => {
  const deployment = testDeployment({ repository: '', primaryUnavailable: true, repositories: [],
    unavailableRepositories: [{ repository: primary, detail: 'API rate limit exceeded' }], github: { cli: '/bin/false', login: '', noreply: '' } })
  const controller = new AbortController()
  const { ctx, reports } = host(deployment, githubKind.schema.parse({}), controller)
  const run = vi.spyOn(Commands.prototype, 'run')
  const watching = watchGithub(ctx, controller.signal)
  try {
    await Promise.resolve()
    expect(reports.at(-1)).toMatchObject({ state: 'error', detail: expect.stringContaining('rate limit') })
    expect(githubKind.facts?.(deployment)).toEqual({})
    expect(run).not.toHaveBeenCalled()
  } finally { controller.abort(); await watching; run.mockRestore() }
})

it('ends a throttled round before further repository requests without advancing any cursor', async () => {
  const deployment = testDeployment({ repositories: [{ repository: extra }] })
  const { ctx, state } = host(deployment, githubKind.schema.parse({ observeIssues: true }))
  const before = '2026-09-09T00:00:00.000Z'
  ctx.state.set(KV.github.since, before)
  const run = vi.spyOn(Commands.prototype, 'run').mockRejectedValue(new CliError('HTTP 429', 429))
  try {
    await expect(pollRound(ctx)).rejects.toThrow('429')
    expect(run).toHaveBeenCalledOnce()
    expect(state.get(KV.github.since)).toBe(before)
  } finally { run.mockRestore() }
})

it('continues subsequent polls independently and applies the shared account interval even when its stream fails', async () => {
  const config = githubKind.schema.parse({ failuresBeforeError: 1, observeIssues: true,
    additionalRepositories: [{ repository: extra }, { repository: unavailable }, { repository: raw }] })
  const deployment = testDeployment({ repository: primary, repositories: [{ repository: extra }],
    unavailableRepositories: [{ repository: unavailable, detail: 'push access denied' }] })
  const controller = new AbortController(), slow = Promise.withResolvers<string>()
  const { ctx, state, reports } = host(deployment, config, controller)
  let extras = 0, primaries = 0, inboxes = 0
  const run = vi.spyOn(Commands.prototype, 'run').mockImplementation(async (program, args) => {
    expect(program).toBe(deployment.github.cli)
    const path = args[1]?.split('?')[0]
    if (path === 'notifications') {
      inboxes++
      const item = { repository: { full_name: primary }, subject: { url: `https://api.github.com/repos/${primary}/issues/1` } }
      return included(90).replace('[]', JSON.stringify([item]))
    }
    if (path === `repos/${primary}/issues/1`) { primaries++; return slow.promise }
    if (path !== `repos/${extra}/issues`) throw new Error(`Unexpected path: ${path}`)
    if (++extras === 1) throw new CliError('first stream was unavailable', 503)
    return included()
  })
  vi.useFakeTimers()
  const started = new Date().toISOString()
  const watching = watchGithub(ctx, controller.signal)
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect([primaries, extras]).toEqual([1, 1])
    expect(reports.at(-1)).toMatchObject({ state: 'error', detail: expect.stringContaining('first stream was unavailable') })
    await vi.advanceTimersByTimeAsync(89_999)
    expect([primaries, extras]).toEqual([1, 1])
    await vi.advanceTimersByTimeAsync(1)
    expect([primaries, extras]).toEqual([1, 2])
    const status = reports.at(-1)!
    expect(status.detail).toContain(`${primary}: starting`)
    expect(status.detail).toContain(`${extra}: 0 notifications; next poll ≥ 90s`)
    expect(status.detail).toContain(`${unavailable}: push access denied`)
    expect(inboxes).toBe(2)
    expect(run).toHaveBeenCalledTimes(5)
    expect(state.get(KV.github.since)).toBe(started)
    const scoped = KV.githubRepository(extra.toLowerCase())
    expect(scoped.since).toBe(`github-repo:${extra.toLowerCase()}:since`)
    expect(state.get(scoped.since)).not.toBe(started)
    expect(state.get(scoped.retries)).toEqual({})
    expect(state.get(scoped.stream('issues'))).toMatchObject({ started: { issues: expect.any(String) } })
    expect(state.get(KV.github.stream('issues'))).toBeUndefined()
  } finally {
    controller.abort()
    slow.resolve(included())
    try { await watching } finally { run.mockRestore(); vi.useRealTimers() }
  }
})

it('keeps a renamed repository’s cursor and CI revisions while querying its current slug', async () => {
  const renamed = 'Acme/Manual', oldNamespace = extra.toLowerCase()
  const deployment = testDeployment({ repositories: [{ repository: renamed, repositoryAliases: [extra], keyRepository: extra }] })
  const { ctx, receive, state } = host(deployment, githubKind.schema.parse({ observeCi: true }))
  const keys = KV.githubRepository(extra), newKeys = KV.githubRepository(renamed)
  const before = '2026-09-09T00:00:00.000Z', sha = '123abc789', branch = 'main'
  const prUrl = `https://github.com/${renamed}/pull/7`
  // The PR read and the subsequent CI read share the same subscribed thread, even after a rename.
  const thread = { key: `github:${oldNamespace}:7`, ref: { source: 'github', id: `${oldNamespace}:7` }, createdAt: before,
    meta: { repository: extra }, subscriptions: ['ticket'], pending: [], correlated: [] }
  const ticket = { id: 'ticket', assignments: [{ id: 'assignment', state: 'running' }], follows: [{ thread: thread.key, own: false }] } as Ticket
  ctx.tickets.open = () => [ticket]
  ctx.tickets.get = id => id === ticket.id ? ticket : undefined
  ctx.threads.get = key => key === thread.key ? thread : undefined
  ctx.threads.patch = (key, patch) => { if (key === thread.key) Object.assign(thread.meta, patch) }
  ctx.state.set(keys.since, before)
  ctx.state.set(keys.branchCi, { branch, failures: [], revision: 5 })
  ctx.state.set(keys.ci(7), { fingerprint: 'old', revision: 2 })
  ctx.state.set(newKeys.ci(7), { fingerprint: 'unrelated', revision: 11 })
  const run = vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, [, endpoint]) => {
    const prefix = `repos/${renamed}`
    const path = endpoint?.split('?')[0]
    switch (path) {
      case 'notifications': return included()
      case prefix: return JSON.stringify({ default_branch: branch })
      case `${prefix}/commits/${branch}`: return JSON.stringify({ sha })
      case `${prefix}/pulls/7`: return JSON.stringify({ state: 'open', html_url: prUrl, user: { login: 'alice' }, head: { sha, ref: 'fix' } })
      case `${prefix}/commits/${sha}/check-runs`: return JSON.stringify([{ check_runs: [{ name: 'build', status: 'completed', conclusion: 'failure' }] }])
      case `${prefix}/commits/${sha}/statuses`: return '[[]]'
      default: throw new Error(`Unexpected path: ${path}`)
    }
  })
  try {
    const renamedContext = githubRepositoryContexts(ctx).find(item => item.commands.repository === renamed)!
    expect(renamedContext.repositoryScope).toMatchObject({ repository: renamed, keyRepository: extra })
    await pollRound(renamedContext)
    expect(run).toHaveBeenCalledWith(deployment.github.cli, ['api',
      `notifications?all=true&per_page=50&since=${encodeURIComponent(before)}`, '--include'])
    expect(receive.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({ threads: [{ source: 'github', id: `${oldNamespace}:ci:${branch}` }],
        url: `https://github.com/${renamed}/commit/${sha}`, meta: expect.objectContaining({ repository: renamed, revision: 6 }),
        text: expect.stringContaining(`github/repos/${renamed.toLowerCase()}/commits/${sha}/checks`) }),
      expect.objectContaining({ threads: [{ source: 'github', id: `${oldNamespace}:7` }], url: prUrl,
        assignmentIds: ['assignment'], meta: expect.objectContaining({ repository: renamed, revision: 3, sha }),
        text: expect.stringContaining(`github/repos/${renamed.toLowerCase()}/pulls/7/checks`) }),
    ])
    expect(state.get(keys.branchCi)).toMatchObject({ revision: 6 })
    expect(state.get(keys.ci(7))).toMatchObject({ revision: 3 })
    expect(state.get(newKeys.ci(7))).toMatchObject({ revision: 11 })
    expect(state.get(newKeys.since)).toBeUndefined()
  } finally { run.mockRestore() }
})
