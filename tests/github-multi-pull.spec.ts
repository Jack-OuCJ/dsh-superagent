import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ticketCard } from '../src/app/cards.ts'
import { ticketEnvironment } from '../src/app/execution-environment.ts'
import { sourceContextOf } from '../src/app/source-context.ts'
import { Store } from '../src/app/store.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { Engine, threadKey, type Ticket, type Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { chooseExecutionRepository, claimPull, observePull, pullEndNotices, pullNumbersFor, threadInScope, type Pull } from '../src/sources/github-pull.ts'
import { branchCiTrigger, issueTrigger, primaryGithubScope, pullTrigger, type GithubScope } from '../src/sources/github-trigger.ts'
import { githubKind } from '../src/sources/github.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testDeployment } from './fixtures/deployment.ts'

const primary = primaryGithubScope('acme/widgets'), extra = { repository: 'acme/gadgets' }
const started = '2026-09-01T00:00:00Z', ended = '2026-09-02T00:00:00Z'
const im = { source: 'feishu', thread: 'feishu:room:msg', address: { chatId: 'room', messageId: 'msg' } }
const origin = (scope: GithubScope, pr: boolean) => (pr ? pullTrigger : issueTrigger)({ number: 42, title: 'Fix', body: '@agent-bot please fix',
  user: { login: 'alice' }, created_at: started, html_url: `https://github.com/${scope.repository}/${pr ? 'pull' : 'issues'}/42` }, 'agent-bot', scope)
const pull = (scope: GithubScope, agent = false): Pull => ({ number: 42, repository: scope.repository, state: 'open',
  html_url: `https://github.com/${scope.repository}/pull/42`, user: { login: agent ? 'agent-bot' : 'alice' },
  head: { sha: 'abc123', ref: 'agent/shared', repo: { full_name: agent ? scope.repository : 'alice/fork' } } })

function fixture(additional: GithubScope & { repositoryAliases?: readonly string[] } = extra) {
  const directory = mkdtempSync(join(tmpdir(), 'github-multi-pull-'))
  const store = new Store(join(directory, 'db.sqlite'))
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const deployment = testDeployment({ repository: primary.repository, repositories: [additional] })
  const settings = SettingsSchema.parse({ sources: { github: { enabled: true, config: {
    repository: primary.repository, additionalRepositories: [{ repository: additional.repository }],
  } } } })
  store.saveSettings(settings)
  const sources = new SourceRegistry(() => store.settings(), new HealthBoard())
  sources.register(githubKind)
  const outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn(async () => {}) }, executor: { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }, outbox })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const ctx = sourceContextOf({ store, engine, outbox, commands, sources, deployment, ready: Promise.resolve(),
    configured: () => true, receive: trigger => engine.receive(trigger) }, githubKind)
  const scoped = { ...ctx, repositoryScope: additional, commands: commands.forRepository(additional.repository) }
  const save = (id: string, source: Trigger): Ticket => {
    store.triggers.save(source)
    const ticket: Ticket = { id, title: id, decisionId: `d-${id}`, mandate: { strength: 'explicit', policyVersion: '',
      basis: { via: 'listed' }, actor: source.actor, scope: 'fix' }, channels: [im], assignments: [{ id: `a-${id}`, state: 'running', createdAt: started }],
      execution: { name: 'shared', directory: '/w/shared', assignment: '' }, inputs: [], undelivered: [], createdAt: started, updatedAt: started,
      origin: { triggerId: source.id, triggerIds: [source.id] } }
    store.tickets.save(ticket)
    return ticket
  }
  const run = (ticket: Ticket, name: string, args: unknown) => {
    const host: ExecutorToolsHost = { store, engine, github: ctx, resources: {} as ExecutorToolsHost['resources'],
      sessions: { relay: vi.fn(), notify: vi.fn() }, sendReplies: vi.fn(async () => {}) }
    const tool = executorTools(host, ticket).find(tool => tool.name === name)!
    return tool.execute(tool.schema.parse(args), new AbortController().signal)
  }
  const env = (ticket: Ticket) => {
    const trigger = store.triggers.get(ticket.origin.triggerId)!, originThread = store.threads.get(threadKey(trigger.threads[0]!))
    return Object.fromEntries(ticketEnvironment({ deployment, settings, sources, ticket, trigger, ...originThread ? { originThread } : {} })
      .map(({ key, value }) => [key, value]))
  }
  return { ctx, scoped, store, save, run, env }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks()
})

it('reads, binds, and closes both repositories’ PR #42 independently through numeric Worker reports', async () => {
  const h = fixture()
  const a = h.save('primary', origin(primary, true)), b = h.save('additional', origin(extra, true))
  const gh = vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, argv) => {
    if (argv[1] === `repos/${primary.repository}/pulls/42`) return JSON.stringify(pull(primary))
    if (argv[1] === `repos/${extra.repository}/pulls/42`) return JSON.stringify(pull(extra))
    throw new Error(`Unexpected API call: ${argv.join(' ')}`)
  })
  const report = { state: 'progress', summary: 'Bound to source PR', pr_number: 42 }
  await h.run(a, 'orchestrator_report', report)
  await h.run(b, 'orchestrator_report', report)
  expect(gh.mock.calls.map(([, argv]) => argv)).toEqual([['api', 'repos/acme/widgets/pulls/42'], ['api', 'repos/acme/gadgets/pulls/42']])
  const tracked = (ticket: Ticket) => h.store.tickets.get(ticket.id)!
  expect(tracked(a).follows).toEqual([{ thread: 'github:42', own: false }])
  expect(tracked(b).follows).toEqual([{ thread: 'github:acme/gadgets:42', own: false }])
  expect(pullNumbersFor(tracked(a), extra, true)).toEqual([])
  expect(pullNumbersFor(tracked(b), extra, true)).toEqual([42])
  expect(ticketCard(tracked(a))).toMatchObject({ pr_number: 42 })
  expect(ticketCard(tracked(b))).toMatchObject({ pr_number: 42, pr_repository: extra.repository })

  // A same-repository head is not enough to accept a response with a foreign base URL.
  expect(claimPull(h.scoped, b.id, { ...pull(extra), html_url: pull(primary).html_url })).toMatch(/configured GitHub repository/)
  expect(claimPull(h.scoped, a.id, pull(extra))).toMatch(/different repository than the ticket/)
  await observePull(h.scoped, { ...pull(extra), state: 'closed', closed_at: ended })
  expect(tracked(b).ended?.outcome).toBe('closed')
  expect(tracked(a).ended).toBeUndefined()
  await observePull(h.ctx, { ...pull(primary), state: 'closed', closed_at: ended })
  expect(tracked(a).ended?.outcome).toBe('closed')
  const [first] = pullEndNotices(tracked(a), 'Done', primary.repository)
  const [second] = pullEndNotices(tracked(b), 'Done', primary.repository)
  expect(first?.text).toContain('https://github.com/acme/widgets/pull/42')
  expect(second?.text).toContain('https://github.com/acme/gadgets/pull/42')
  expect(first?.id).not.toBe(second?.id)
})

it('chooses an auto-bind candidate only inside the PR’s repository, even for identical branch names', async () => {
  const h = fixture()
  const a = h.save('primary', origin(primary, false)), b = h.save('additional', origin(extra, false))
  // Agent PRs and issues share the number sequence, so use a different number than the origin issue.
  const own = (scope: GithubScope) => ({ ...pull(scope, true), number: 43, html_url: `https://github.com/${scope.repository}/pull/43` })
  await observePull(h.scoped, own(extra))
  expect(h.store.tickets.get(a.id)?.follows).toBeUndefined()
  expect(h.store.tickets.get(b.id)?.follows).toEqual([{ thread: 'github:acme/gadgets:43', own: true }])
  await observePull(h.ctx, own(primary))
  expect(h.store.tickets.get(a.id)?.follows).toEqual([{ thread: 'github:43', own: true }])
})

it('keeps PR and CI thread keys through a verified rename while a Worker reports against the canonical API repository', async () => {
  const was = { repository: 'acme/docs' }
  const now = { repository: 'acme/book', repositoryAliases: ['acme/docs'], keyRepository: 'acme/docs' }
  const h = fixture(now)
  const source = origin(was, true), ticket = h.save('renamed', source), other = h.save('primary', origin(primary, true))
  const key = threadKey(source.threads[0]!)
  h.store.tickets.save({ ...ticket, follows: [{ thread: key, own: false }] })
  h.store.tickets.save({ ...other, follows: [{ thread: 'github:42', own: false }] })
  h.store.threads.save({ key, ref: source.threads[0]!, subscriptions: [ticket.id], correlated: [], pending: [], createdAt: started,
    meta: { repository: was.repository, number: 42, isPr: true, url: source.url } })
  expect(h.env(ticket)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: now.repository,
    DSH_SUPERAGENT_GITHUB_NUMBER: '42', DSH_SUPERAGENT_GITHUB_PR_HEAD: 'refs/pull/42/head' })
  const gh = vi.spyOn(Commands.prototype, 'run').mockResolvedValue(JSON.stringify(pull(now)))
  await expect(h.run(ticket, 'orchestrator_report', { state: 'progress', summary: 'Still working', pr_number: 42 })).resolves.toMatchObject({ reported: true })
  expect(gh.mock.calls.map(([, argv]) => argv)).toEqual([['api', 'repos/acme/book/pulls/42']])
  const tracked = () => h.store.tickets.get(ticket.id)!
  expect(tracked().follows).toEqual([{ thread: 'github:acme/docs:42', own: false }])
  expect(pullNumbersFor(tracked(), now, true)).toEqual([42])
  expect(pullNumbersFor(tracked(), primary, true)).toEqual([])
  expect(threadInScope(h.scoped, 'github:acme/docs:42')).toBe(true)
  expect(threadInScope(h.scoped, 'github:acme/book:42')).toBe(false)
  expect(threadInScope(h.scoped, 'github:acme/unverified:42')).toBe(false)
  expect(claimPull(h.scoped, ticket.id, { ...pull(now), repository: 'acme/unverified' })).toMatch(/configured GitHub repository/)

  const ci = (scope: GithubScope) => branchCiTrigger('main', 'abc123', 2, 'CI failed', `https://github.com/${scope.repository}/commit/abc123`, scope)
  const oldCi = ci(was), newCi = ci(now), oldCiKey = threadKey(oldCi.threads[0]!)
  h.store.threads.save({ key: oldCiKey, ref: oldCi.threads[0]!, subscriptions: [ticket.id], correlated: [], pending: [], createdAt: started,
    meta: { repository: was.repository, branch: 'main', url: oldCi.url } })
  expect(newCi.id).toBe(oldCi.id)
  expect(threadKey(newCi.threads[0]!)).toBe('github:acme/docs:ci:main')
  expect(threadInScope(h.scoped, oldCiKey)).toBe(true)
  expect(threadInScope(h.scoped, 'github:acme/book:ci:main')).toBe(false)
  await expect(h.run(ticket, 'orchestrator_thread_follow', { thread: 'github:acme/docs:43', reason: 'related issue' })).resolves.toMatchObject({ followed: true })

  await observePull(h.scoped, { ...pull(now), state: 'closed', merged: true, merged_at: ended })
  expect(tracked().ended?.outcome).toBe('merged')
  expect(h.store.tickets.get(other.id)?.ended).toBeUndefined()
  expect(h.store.threads.get(key)?.meta.repository).toBe(now.repository)
  const [oldLink] = pullEndNotices(tracked(), 'Done', primary.repository, () => was.repository)
  const [newLink] = pullEndNotices(tracked(), 'Done', primary.repository, () => now.repository)
  expect(newLink?.text).toContain('https://github.com/acme/book/pull/42')
  expect(newLink?.id).toBe(oldLink?.id)
})

it('uses only the origin for Worker variables and rejects context follows in a different repository', async () => {
  const h = fixture()
  const b = h.save('additional', origin(extra, true)), foreign = origin(primary, true)
  h.store.triggers.save(foreign)
  h.store.tickets.save({ ...b, origin: { ...b.origin, triggerIds: [...b.origin.triggerIds, foreign.id] } })
  expect(h.env(h.store.tickets.get(b.id)!)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: extra.repository,
    DSH_SUPERAGENT_GITHUB_NUMBER: '42', DSH_SUPERAGENT_GITHUB_PR_HEAD: 'refs/pull/42/head' })
  expect(h.env(h.save('issue', origin(primary, false)))).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: primary.repository,
    DSH_SUPERAGENT_GITHUB_NUMBER: '42', DSH_SUPERAGENT_GITHUB_PR_HEAD: '' })
  const manual = h.save('manual', { ...foreign, id: 'manual', source: 'tool', text: `Look at ${foreign.url}` })
  expect(h.env(manual)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: primary.repository,
    DSH_SUPERAGENT_GITHUB_NUMBER: '', DSH_SUPERAGENT_GITHUB_PR_HEAD: '' })
  await expect(h.run(b, 'orchestrator_thread_follow', { thread: 'github:42', reason: 'other context' })).rejects.toThrow('different repository')
  await expect(h.run(b, 'orchestrator_thread_follow', { thread: 'github:acme/gadgets:43', reason: 'nearby issue' })).resolves.toMatchObject({ followed: true })
  const ci = branchCiTrigger('main', 'abc123', 2, 'CI failed', 'https://github.com/acme/gadgets/commit/abc123', extra)
  expect(threadInScope(h.scoped, threadKey(ci.threads[0]!))).toBe(true)
  expect(threadInScope(h.ctx, threadKey(ci.threads[0]!))).toBe(false)
  const stale = h.save('unconfigured', origin({ repository: 'someone/else' }, true))
  expect(h.env(stale)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: '', DSH_SUPERAGENT_GITHUB_NUMBER: '', DSH_SUPERAGENT_GITHUB_PR_HEAD: '' })
  await expect(h.run(stale, 'orchestrator_report', { state: 'progress', summary: 'stale', pr_number: 42 })).rejects.toThrow('no configured GitHub execution repository')

  const { channel: _channel, url: _url, ...legacySource } = foreign
  const legacy = h.save('legacy', { ...legacySource, id: 'legacy', meta: { number: 42, isPr: true } })
  h.store.threads.save({ key: 'github:42', ref: { source: 'github', id: '42' }, subscriptions: [legacy.id], correlated: [], pending: [],
    createdAt: started, meta: { repository: 'someone/else' } })
  expect(h.env(legacy)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: '', DSH_SUPERAGENT_GITHUB_NUMBER: '', DSH_SUPERAGENT_GITHUB_PR_HEAD: '' })
})

const local = (id: string): Trigger => ({ id, source: 'local', threads: [{ source: 'local', id }], actor: { source: 'local', id: 'owner' },
  human: true, at: started, text: '# Fix the docs\n\nThe change is in acme/gadgets.', channel: { source: 'local', thread: `local:${id}`, address: { thread: id } }, meta: {} })

it('works a ticket not from GitHub in its chosen repository, binds only its PRs there and never falls back to the primary', async () => {
  const h = fixture()
  const chosen = h.save('chosen', local('dispatch-1')), plain = h.save('plain', local('dispatch-2'))
  h.store.tickets.save({ ...chosen, execution: { ...chosen.execution!, repository: extra.repository } })
  expect(h.env(h.store.tickets.get(chosen.id)!)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: extra.repository, DSH_SUPERAGENT_GITHUB_NUMBER: '' })
  expect(h.env(plain)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: primary.repository })
  // The same agent branch in both repositories: each PR binds the ticket that works in its repository.
  const own = (scope: GithubScope) => ({ ...pull(scope, true), number: 43, html_url: `https://github.com/${scope.repository}/pull/43` })
  await observePull(h.scoped, own(extra))
  expect(h.store.tickets.get(chosen.id)?.follows).toEqual([{ thread: 'github:acme/gadgets:43', own: true }])
  expect(h.store.tickets.get(plain.id)?.follows).toBeUndefined()
  await observePull(h.ctx, own(primary))
  expect(h.store.tickets.get(plain.id)?.follows).toEqual([{ thread: 'github:43', own: true }])
  expect(h.store.tickets.get(chosen.id)?.follows).toEqual([{ thread: 'github:acme/gadgets:43', own: true }])
  await observePull(h.scoped, { ...own(extra), state: 'closed', merged: true, merged_at: ended })
  expect(h.store.tickets.get(chosen.id)?.ended?.outcome).toBe('merged')
  expect(h.store.tickets.get(plain.id)?.ended).toBeUndefined()

  // A chosen repository removed from the settings leaves the ticket without one, rather than on the primary.
  const gone = h.save('gone', local('dispatch-3'))
  h.store.tickets.save({ ...gone, execution: { ...gone.execution!, repository: 'acme/retired' } })
  expect(h.env(h.store.tickets.get(gone.id)!)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: '' })
  await expect(h.run(gone, 'orchestrator_report', { state: 'progress', summary: 'PR', pr_number: 43 })).rejects.toThrow('no configured GitHub execution repository')
})

it('keeps a ticket from GitHub in its origin\'s repository whatever repository is named for it', async () => {
  const h = fixture()
  const ticket = h.save('github', origin(extra, false))
  expect(chooseExecutionRepository(testDeployment({ repository: primary.repository, repositories: [extra] }), origin(extra, false), undefined, primary.repository))
    .toEqual({ refused: 'A ticket from GitHub works in its origin\'s repository, acme/gadgets' })
  expect(chooseExecutionRepository(testDeployment({ repository: primary.repository, repositories: [extra] }), origin(extra, false), undefined, 'gadgets'))
    .toEqual({})
  await expect(h.run(ticket, 'orchestrator_report', { state: 'progress', summary: 'move', repository: primary.repository }))
    .rejects.toThrow('works in its origin\'s repository')
  // A stored choice never moves it either.
  h.store.tickets.save({ ...ticket, execution: { ...ticket.execution!, repository: primary.repository } })
  expect(h.env(h.store.tickets.get(ticket.id)!)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: extra.repository })
})

it('resolves a named repository among the verified ones, by owner/name or by a name only one of them has', () => {
  const deployment = testDeployment({ repository: primary.repository, repositoryAliases: ['acme/old-widgets'],
    repositories: [extra, { repository: 'other/widgets' }] })
  const named = (name: string) => chooseExecutionRepository(deployment, local('d'), undefined, name)
  expect(named('acme/gadgets')).toEqual({ repository: 'acme/gadgets' })
  expect(named('ACME/Gadgets')).toEqual({ repository: 'acme/gadgets' })
  expect(named('gadgets')).toEqual({ repository: 'acme/gadgets' })
  // The primary repository is recorded by its canonical name too, also when named by a verified alias.
  expect(named('acme/widgets')).toEqual({ repository: 'acme/widgets' })
  expect(named('acme/old-widgets')).toEqual({ repository: 'acme/widgets' })
  expect(named('widgets')).toEqual({ refused: 'widgets is not a configured GitHub repository with a unique name; configured: acme/widgets, acme/gadgets, other/widgets' })
  expect(named('acme/unknown')).toEqual({ refused: 'acme/unknown is not a configured GitHub repository; configured: acme/widgets, acme/gadgets, other/widgets' })
  // A verified earlier name counts as the repository's name, also when another repository now has it.
  const renamed = testDeployment({ repository: primary.repository, repositories: [{ repository: 'acme/new-docs', repositoryAliases: ['acme/old-docs'] }] })
  expect(chooseExecutionRepository(renamed, local('d'), undefined, 'old-docs')).toEqual({ repository: 'acme/new-docs' })
  const clash = testDeployment({ repository: primary.repository, repositories: [{ repository: 'acme/new-docs', repositoryAliases: ['acme/old-docs'] },
    { repository: 'other/old-docs' }] })
  expect(chooseExecutionRepository(clash, local('d'), undefined, 'old-docs')).toEqual({ refused: expect.stringContaining('with a unique name') })
  expect(chooseExecutionRepository(clash, local('d'), undefined, 'other/old-docs')).toEqual({ repository: 'other/old-docs' })
  expect(chooseExecutionRepository({ ...deployment, primaryUnavailable: true }, local('d'), undefined, 'acme/widgets'))
    .toEqual({ refused: 'acme/widgets is not a configured GitHub repository; configured: acme/gadgets, other/widgets' })
})
