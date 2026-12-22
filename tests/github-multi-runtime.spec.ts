import { dispatcherTools } from '../src/dispatcher.ts'
import { registerWorktrees } from './fixtures/delivery.ts'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { key, type Trigger } from '../src/core/index.ts'
import { githubKind, githubRepositoryContexts, pollRound, watchGithub } from '../src/sources/github.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { apply as applyLocal, LOCAL, localReply } from '../src/sources/local.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const PRIMARY = 'acme/widgets', SECONDARY = 'acme/docs', OUTSIDE = 'outside/private'
const REPOSITORIES = [PRIMARY, SECONDARY] as const
const THREADS = { [PRIMARY]: 'github:42', [SECONDARY]: `github:${SECONDARY}:42` }
const HEAD = 'abc1234'
const now = () => new Date().toISOString()
const url = (repo: string, number: number, type = 'pull') => `https://github.com/${repo}/${type}/${number}`
const notification = (repo: string, number: number, kind = 'pulls') => ({ repository: { full_name: repo },
  subject: { url: `https://api.github.com/repos/${repo}/${kind}/${number}` } })
const pull = (repo: string, number: number, login = 'alice', ref = 'contributor/fix') => ({ number, id: number,
  title: `Correct the ${repo} title`, body: `@agent-bot fix the typo in ${repo}.`, user: { login }, state: 'open',
  html_url: url(repo, number), created_at: now(), head: { sha: HEAD, ref, repo: { full_name: repo } } })
const issue = (repo: string, number: number) => ({ ...pull(repo, number), html_url: url(repo, number, 'issues') })
const embedded = (items: unknown[]) => `HTTP/2 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify(items)}`

/** Fake gh at the argv boundary. The real Commands decide the target/verb, validate JSON and handle pagination. */
function fakeGithub() {
  const details = new Map<string, ReturnType<typeof pull> & { pull_request?: { url: string }; merged?: boolean; merged_at?: string; closed_at?: string }>()
  const notify = new Map<string, Array<ReturnType<typeof notification>>>()
  const stream = new Map<string, Array<ReturnType<typeof issue>>>()
  const reviews = new Map<string, unknown[]>()
  const comments = new Map<string, Array<{ id: number; body: string; user: { login: string }; created_at: string; html_url?: string }>>()
  const checks = new Map<string, 'failure' | 'success'>()
  const statuses = new Map<string, { context: string; state: string }[]>()
  const posts: { target: string; body: string }[] = []
  const unexpected: string[] = []
  const inaccessible = new Set<string>()
  const available = new Set<string>(REPOSITORIES)
  const repositoryIds = new Map<string, number>([[PRIMARY, 101], [SECONDARY, 102]])
  const renamedTo = new Map<string, string>()
  const notifications = vi.fn<(repo: string) => string | Promise<string>>(repo => embedded(notify.get(repo) ?? []))
  const run = vi.fn((args: readonly string[]) => {
    const [command, endpoint, ...flags] = args
    if (command === 'api' && endpoint === 'user') return JSON.stringify({ login: 'agent-bot', id: 7 })
    const match = endpoint?.match(/^repos\/([^/?]+\/[^/?]+)(?:\/([^?]*))?(?:\?.*)?$/)
    const repo = match?.[1], path = match?.[2] ?? ''
    if (command !== 'api' || !repo) throw new Error(`Unexpected gh command: ${args.join(' ')}`)
    if (!path && flags.includes('--jq')) {
      if (inaccessible.has(repo)) throw new CliError('gh: Forbidden (HTTP 403)', 403, 1)
      const name = renamedTo.get(repo) ?? repo
      return JSON.stringify({ name, push: available.has(name), id: repositoryIds.get(name) ?? 999 })
    }
    if (available.has(repo)) {
      if (!path) return JSON.stringify({ default_branch: 'main', permissions: { push: true } })
      if (path === 'notifications') return notifications(repo)
      if (path === 'issues' && flags.includes('--include')) return embedded(stream.get(repo) ?? [])
      if (/^(issues|pulls)\/\d+$/.test(path)) {
        const item = details.get(`${repo}/${path}`)
        if (item) return JSON.stringify(item)
      }
      const list = (items: unknown[]) => JSON.stringify(flags.includes('--slurp') ? [items] : items)
      if (/^pulls\/\d+\/reviews$/.test(path)) return list(reviews.get(`${repo}/${path}`) ?? [])
      if (/^(issues|pulls)\/\d+\/comments$/.test(path)) {
        const target = `${repo}/${path}`, items = comments.get(target) ?? []
        if (flags.includes('POST')) {
          const body = flags.find(flag => flag.startsWith('body='))!.slice('body='.length)
          const posted = { id: 900 + posts.length, body, user: { login: 'agent-bot' }, created_at: now() }
          posts.push({ target, body }); comments.set(target, [...items, posted])
          return JSON.stringify(posted)
        }
        return list(items)
      }
      if (path === 'commits/main') return JSON.stringify({ sha: HEAD })
      if (/^commits\/[a-f0-9]+\/check-runs$/.test(path)) return JSON.stringify([{ check_runs: [{ name: `${repo}-checks`, status: 'completed',
        conclusion: checks.get(repo) ?? 'success' }] }])
      if (/^commits\/[a-f0-9]+\/statuses$/.test(path)) return list(statuses.get(repo) ?? [])
    }
    unexpected.push(args.join(' '))
    throw new Error(`Unexpected gh command: ${args.join(' ')}`)
  })
  return { run, details, notify, stream, reviews, comments, checks, statuses, posts, unexpected, inaccessible, available, repositoryIds, renamedTo, notifications }
}

const acceptArgs = (triggerId: string, name: string) => ({ kind: 'accept', trigger_id: triggerId, title: `Fix ${name}`,
  session_title: `Fix ${name}`, worktree_name: `fix-${name}`, branch: 'fix/title', acknowledgement: `Correcting the ${name} title.` })

let host: Host | undefined
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }) })
afterEach(async () => {
  try { await host?.stop() } finally { host = undefined; vi.useRealTimers() }
})

async function start(gh: ReturnType<typeof fakeGithub>, config: Record<string, unknown> = {}) {
  const h = host = await startRuntime(store => {
    const settings = store.settings()
    store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: ': prepare worktree' } })
  }, { config: { additionalRepositories: [{ repository: SECONDARY }], ...config }, run: gh.run })
  expect(h.runtime.configured(), h.runtime.setupProblem?.detail).toBe(true)
  return h
}

/** Drive exactly one production polling round per configured repository, without sleeping or mocking source cursors. */
async function poll(h: Host, repositories: readonly string[] = REPOSITORIES) {
  const contexts = githubRepositoryContexts(h.runtime.context(githubKind))
  expect(contexts.map(ctx => ctx.commands.repository).sort()).toEqual([...repositories].sort())
  const result = await Promise.allSettled(contexts.map(ctx => pollRound(ctx)))
  await h.runtime.idle()
  for (const round of result) if (round.status === 'rejected') throw round.reason
}

const triggers = (h: Host) => h.runtime.store.read.recentTriggers(0, 100)
const onRepo = (items: Trigger[], repository: string) => items.filter(item => item.meta.repository === repository)
const advance = () => vi.setSystemTime(Date.now() + 1000)

async function secondaryRequests(h: Host, gh: ReturnType<typeof fakeGithub>, numbers: number[]) {
  for (const number of numbers) gh.details.set(`${SECONDARY}/pulls/${number}`, pull(SECONDARY, number))
  gh.notify.set(SECONDARY, numbers.map(number => notification(SECONDARY, number)))
  await poll(h)
  const requests = onRepo(triggers(h), SECONDARY)
  expect(requests.map(item => item.meta.number).sort()).toEqual([...numbers].sort())
  return numbers.map(number => requests.find(item => item.meta.number === number)!)
}

async function accept(h: Host, trigger: Trigger, name: string) {
  const { ticket: card } = await h.route(acceptArgs(trigger.id, name)) as { ticket: { ticket_id: string } }
  await h.runtime.idle()
  const id = card.ticket_id
  return { ticket: () => h.runtime.store.tickets.get(id)!, session: `worker-${id}`, id }
}

const report = (h: Host, session: string, number: number, state: 'progress' | 'ready') =>
  h.runTool(session, 'orchestrator_report', { state, summary: `${state} for #${number}`, pr_number: number })

function prepareEnvironment(h: Host, id: string) {
  return h.subprocess.spawn.mock.calls.map(([spec]) => spec).find(spec => spec.env?.DSH_SUPERAGENT_TICKET === id)?.env
}

/** Loads the local Source's plugin, as DSH does once the profile enables it, and dispatches through its API. */
async function localDispatch(h: Host) {
  applyLocal({ orchestrator: h.runtime, effect: (effect: () => () => unknown) => { effect() } } as never)
  await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]).toBeDefined())
  await h.runtime.idle()
  return async (title: string) => {
    const answer = await h.api('POST', 'triggers', { title, body: `${title}; the change is in the docs repository.` })
    await h.runtime.idle()
    return answer.body.trigger_id as string
  }
}
const repositoryOf = (h: Host, id: string) =>
  h.runtime.ticketEnvironment(h.runtime.store.tickets.get(id)!).find(item => item.key === 'DSH_SUPERAGENT_GITHUB_REPOSITORY')?.value

async function deliveryFixture(dispatcher?: string) {
  const gh = fakeGithub(), h = await start(gh), dispatch = await localDispatch(h)
  const title = 'Update widgets and docs together'
  const trigger = dispatcher ? (await dispatcherTools(h.runtime)[0].run(dispatcher, { title, body: title })).trigger_id : await dispatch(title)
  await h.runtime.idle()
  const { ticket: card } = await h.route(acceptArgs(trigger, 'pair')) as { ticket: { ticket_id: string } }
  await h.runtime.idle()
  const id = card.ticket_id, session = `worker-${id}`
  const execution = h.runtime.store.tickets.get(id)!.execution!
  const { branch } = execution
  for (const repository of REPOSITORIES) {
    const pr = pull(repository, 42, 'agent-bot', branch)
    pr.head.sha = 'a'.repeat(40)
    gh.details.set(`${repository}/pulls/42`, pr)
    gh.details.set(`${repository}/issues/42`, { ...pr, pull_request: { url: pr.html_url } })
  }
  const register = () => registerWorktrees(h, execution, REPOSITORIES)
  const submit = (acceptance: object, pr_number?: number, state = 'progress') => h.runTool(session, 'orchestrator_report',
    { state, summary: 'Update deliveries', acceptance, pr_number })
  const bind = (repository: string) => submit({ item: { id: basename(repository), repository, criterion: 'updated', endpoint: 'merged' },
    evidence: { id: basename(repository), version: 'a'.repeat(40), revision: 1, kind: 'verification', receipt: 'passed' } }, 42)
  const read = () => h.runTool(session, 'orchestrator_read', { resource: `ticket/${id}` })
  return { gh, h, id, register, submit, bind, read, session, trigger }
}

describe('GitHub multi-repository Runtime', () => {
  async function ownedPull() {
    const gh = fakeGithub(), h = await start(gh)
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot fix this title'))
    const pr = pull(PRIMARY, 83, 'agent-bot', ticket.execution!.branch!)
    gh.details.set(`${PRIMARY}/pulls/83`, pr)
    gh.details.set(`${PRIMARY}/issues/83`, { ...pr, pull_request: { url: pr.html_url } })
    await report(h, sessionId, 83, 'progress')
    return { gh, h, sessionId, pr, failures: () => triggers(h).filter(t => t.meta.ci && t.text.startsWith('CI failed')) }
  }

  it('delivers an initially failing owned PR to its existing ticket once per failure episode without GitHub writes', async () => {
    const { gh, h, sessionId, failures } = await ownedPull()
    gh.checks.set(PRIMARY, 'failure')
    await poll(h)
    expect(failures()).toHaveLength(1)
    const first = failures()[0]!
    expect(first).toMatchObject({ human: false, meta: { repository: PRIMARY, number: 83, sha: HEAD } })
    expect(h.relays(sessionId).filter(item => item.trigger_id === first.id)).toHaveLength(1)
    await poll(h)
    expect(failures()).toHaveLength(1)
    gh.checks.set(PRIMARY, 'success')
    await poll(h)
    gh.checks.set(PRIMARY, 'failure')
    await poll(h)
    expect(failures()).toHaveLength(2)
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
    expect(gh.posts).toEqual([])
    expect(gh.unexpected).toEqual([])
  })

  it('keeps owned check and status failures separate across unrelated churn, pending reruns and missing results', async () => {
    const { gh, h, failures } = await ownedPull()
    gh.checks.set(PRIMARY, 'failure')
    const observe = async (state?: string) => {
      gh.statuses.set(PRIMARY, state ? [{ context: `${PRIMARY}-checks`, state }] : [])
      await poll(h)
      return failures().length
    }
    expect(await observe('pending')).toBe(1)
    expect(await observe('success')).toBe(1)
    expect(await observe('error')).toBe(2)
    expect(failures().find(t => t.text.includes('2/2'))?.text).toContain(`New failures: status: ${PRIMARY}-checks\n`)
    expect(await observe('pending')).toBe(2)
    expect(await observe()).toBe(2)
    expect(await observe('failure')).toBe(2)
    expect(await observe('success')).toBe(2)
    expect(await observe('failure')).toBe(3)
  })

  it('does not report success when the only failed status disappears without a recovery', async () => {
    const { gh, h, failures } = await ownedPull()
    gh.statuses.set(PRIMARY, [{ context: 'deploy', state: 'error' }])
    await poll(h)
    gh.statuses.delete(PRIMARY)
    await poll(h)
    expect(triggers(h).filter(t => t.meta.ci && t.text.startsWith('CI passed'))).toHaveLength(0)
    gh.statuses.set(PRIMARY, [{ context: 'deploy', state: 'failure' }])
    await poll(h)
    expect(failures()).toHaveLength(1)
  })

  it('records CI facts without dispatching failure diagnosis in observe mode', async () => {
    const { gh, h, sessionId, failures } = await ownedPull()
    const { runtime } = h
    await runtime.settings.save('eval', { ...runtime.store.settings().eval, mode: 'observe' }, runtime.store.blockRevision('eval'), 'panel')
    const before = h.relays(sessionId).length
    gh.checks.set(PRIMARY, 'failure')
    await poll(h)
    expect(failures()).toHaveLength(0)
    expect(h.relays(sessionId)).toHaveLength(before)
    gh.checks.set(PRIMARY, 'success')
    await poll(h)
    expect(triggers(h).filter(t => t.meta.ci && t.text.startsWith('CI passed'))).toHaveLength(1)
    gh.checks.set(PRIMARY, 'failure')
    await poll(h)
    // The original explicit subscription still receives ordinary changes, not a diagnosis request.
    expect(failures()).toHaveLength(1)
    expect(failures()[0]!.text).not.toContain('New failures:')
    expect(h.relays(sessionId).filter(item => item.trigger_id === failures()[0]!.id)).toHaveLength(1)
    expect(gh.posts).toEqual([])
    expect(gh.unexpected).toEqual([])
  })

  it('does not give a fork the first-failure exception even with the bound branch and account', async () => {
    const { gh, h, pr, failures } = await ownedPull()
    pr.head.repo.full_name = OUTSIDE
    gh.checks.set(PRIMARY, 'failure')
    await poll(h)
    expect(failures()).toHaveLength(0)
    expect(gh.posts).toEqual([])
  })

  it('diagnoses first failures independently for both registered #42s on the same ticket', async () => {
    const { h, gh, register, bind, session } = await deliveryFixture()
    register()
    for (const repo of REPOSITORIES) {
      await bind(repo)
      gh.checks.set(repo, 'failure')
    }
    const failures = () => triggers(h).filter(t => t.meta.ci && t.text.startsWith('CI failed'))
    await poll(h)
    for (const repo of REPOSITORIES) {
      const events = onRepo(failures(), repo)
      expect(events, repo).toMatchObject([{ meta: { diagnosis: true, number: 42, sha: 'a'.repeat(40) } }])
      expect(h.relays(session).filter(item => item.trigger_id === events[0]!.id)).toHaveLength(1)
    }
    gh.statuses.set(SECONDARY, [{ context: 'deploy', state: 'pending' }])
    await poll(h)
    expect(failures()).toHaveLength(2)
    expect(gh.posts).toEqual([])
    expect(gh.unexpected).toEqual([])
  })

  it('keeps both registered #42s distinct for Dispatcher reads and checks both heads before continuation', async () => {
    const { h, id, gh, register, bind, read } = await deliveryFixture('dispatcher')
    register()
    for (const repo of REPOSITORIES) await bind(repo)
    const [, reply, list] = dispatcherTools(h.runtime)
    const query = () => list.run('dispatcher', { ticket_id: id })
    const follow = () => reply.run('dispatcher', { ticket_id: id, text: 'Continue with both changes.' })
    expect(await query()).toMatchObject({ pulls: REPOSITORIES.map(repository => ({ repository, number: 42, head_sha: 'a'.repeat(40) })) })
    expect(await follow()).toMatchObject({ delivered_to: [{ ticket_id: id }] })
    gh.details.get(`${SECONDARY}/pulls/42`)!.head.sha = 'b'.repeat(40)
    await poll(h)
    expect(await read()).toMatchObject({ acceptance: { items: [{ pull: { sha: 'a'.repeat(40) } }, { pull: { sha: 'b'.repeat(40) }, evidence: [] }] } })
    expect(await follow()).toMatchObject({ refused: expect.stringMatching(/baseline/) })
  })

  it('keeps a replaced PR in history without using it as a continuation baseline', async () => {
    const { h, id, gh, register, bind, submit } = await deliveryFixture('dispatcher')
    register(); await bind(SECONDARY)
    const old = gh.details.get(`${SECONDARY}/pulls/42`)!
    const current = pull(SECONDARY, 43, 'agent-bot', old.head.ref)
    current.head.sha = 'c'.repeat(40)
    gh.details.set(`${SECONDARY}/pulls/43`, current)
    await submit({ item: { id: 'new-docs', replaces: 'docs', repository: SECONDARY, criterion: 'updated', endpoint: 'merged' } }, 43)
    const [, reply, list] = dispatcherTools(h.runtime)
    old.head.sha = 'b'.repeat(40)
    const follow = () => reply.run('dispatcher', { ticket_id: id, text: 'Continue with the replacement.' })
    expect(await follow()).toMatchObject({ delivered_to: [{ ticket_id: id }] })
    expect(await list.run('dispatcher', { ticket_id: id })).toMatchObject({ pulls: [{ number: 42 }, { number: 43 }] })
    current.head.sha = 'd'.repeat(40)
    expect(await follow()).toMatchObject({ refused: expect.stringMatching(/baseline/) })
  })

  it('rehashes a registered local artifact before accepting ready', async () => {
    const { h, id, session, submit } = await deliveryFixture()
    const local = join(realpathSync(h.directory), 'local-artifacts')
    mkdirSync(local)
    const root = h.runtime.store.tickets.get(id)!.execution!.directory
    writeFileSync(join(root, '.repos.tsv'), `manual\t本地目录，直接修改\t${local}\t—\t—\n`)
    const path = join(local, 'guide.txt')
    writeFileSync(path, 'reviewed')
    const fingerprint = createHash('sha256').update('reviewed').digest('hex')
    await submit({ item: { id: 'guide', repository: 'manual', criterion: 'reviewed', endpoint: 'artifact', artifact: 'guide.txt', fingerprint },
      evidence: { id: 'guide', revision: 1, version: fingerprint, kind: 'verification', receipt: 'tested' } })
    const ready = () => h.runTool(session, 'orchestrator_report', { state: 'ready', summary: 'Ready' })
    await submit({ seal: true })
    const row = `manual\t本地目录，直接修改\t${local}\t—\t—\n`
    writeFileSync(join(root, '.repos.tsv'), row + 'another\tPR\tanother\tmain\torigin/main')
    await expect(ready()).rejects.toThrow(/branch/)
    expect((await h.api('GET', `tickets/${id}`)).body).toMatchObject({ acceptance: { items: [{ revision: 1, evidence: [{ receipt: 'tested' }] }] } })
    writeFileSync(join(root, '.repos.tsv'), row)
    writeFileSync(path, 'changed')
    await expect(ready()).rejects.toThrow(/fingerprint/i)
    expect((await h.api('GET', `tickets/${id}`)).body).toMatchObject({ acceptance: { status: 'pending', items: [{ evidence: [], revision: 2 }] } })
    writeFileSync(path, 'reviewed')
    await expect(ready()).rejects.toThrow(/incomplete/)
    await submit({ evidence: { id: 'guide', revision: 2, version: fingerprint, kind: 'verification', receipt: 'retested' } })
    expect(await ready()).toMatchObject({ acceptance: { status: 'met' } })
  })

  it('allows a checkpoint without opting a lightweight ticket into delivery gates', async () => {
    const { h, id, session, submit, read } = await deliveryFixture()
    const checkpoint = { summary: 'verified', verifiedAt: now() }
    await submit({ checkpoint })
    expect(await read()).toMatchObject({ checkpoint })
    expect(await h.runTool(session, 'orchestrator_report', { state: 'ready', summary: 'done' })).toMatchObject({ reported: true })
    expect((await h.api('GET', `tickets/${id}`)).body).toMatchObject({ checkpoint })
  })

  it('does not end before all planned deliveries are registered', async () => {
    const { h, register, bind, gh, read } = await deliveryFixture()
    register(); await bind(PRIMARY)
    advance()
    const path = `${PRIMARY}/pulls/42`
    gh.details.set(path, { ...gh.details.get(path)!, state: 'closed', closed_at: now(), merged: true })
    await poll(h)
    expect(await read()).toMatchObject({ acceptance: { status: 'pending', sealed: false } })
    await bind(SECONDARY)
  })

  it('rejects missing registration, a different branch and unconfigured PRs without binding or moving the ticket', async () => {
    const { h, gh, id, register, bind, read } = await deliveryFixture()
    await expect(bind(SECONDARY)).rejects.toThrow(/repos.tsv/)
    register()
    await expect(bind(OUTSIDE)).rejects.toThrow(/not a configured/)
    await expect(h.runTool(`worker-${id}`, 'orchestrator_report', { state: 'progress', summary: 'local',
      acceptance: { item: { id: 'docs', repository: SECONDARY, criterion: 'local', endpoint: 'artifact', artifact: 'guide.txt', fingerprint: 'd'.repeat(64) } } })).rejects.toThrow(/local/i)
    gh.details.get(`${SECONDARY}/pulls/42`)!.head.ref = 'unrelated'
    await expect(bind(SECONDARY)).rejects.toThrow(/does not belong/)
    expect(await read()).not.toHaveProperty('acceptance')
    expect(repositoryOf(h, id)).toBe(PRIMARY)
  })

  it('reads only the registered PR outside the execution repository', async () => {
    const { h, session, register, bind } = await deliveryFixture()
    const read = (n: number) => h.runTool(session, 'orchestrator_read', { resource: `github/repos/${SECONDARY}/pulls/${n}` })
    register()
    await expect(read(42)).rejects.toThrow(/different repository/)
    await bind(SECONDARY)
    expect(JSON.parse(String((await read(42)).text))).toMatchObject({ url: url(SECONDARY, 42) })
    await expect(read(43)).rejects.toThrow(/different repository/)
  })

  it('withdraws result eligibility when a previously ready PR changes', async () => {
    const { h, id, register, submit, gh } = await deliveryFixture()
    register()
    await submit({ item: { id: 'widgets', repository: PRIMARY, criterion: 'ready', endpoint: 'reviewable' },
      evidence: { id: 'widgets', revision: 1, version: 'a'.repeat(40), kind: 'verification', receipt: 'tested' } }, 42, 'ready')
    gh.details.get(`${PRIMARY}/pulls/42`)!.head.sha = 'b'.repeat(40)
    advance(); await poll(h)
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'result', ticket_id: id, text: 'Ready' })).rejects.toThrow(/ready/i)
    expect(await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${id}` })).not.toMatchObject({ state: 'person/review' })
  })

  it('does not require unrelated optional PRs to be available to report ready', async () => {
    const { gh, h, session, register, submit } = await deliveryFixture()
    register()
    await submit({ item: { id: 'docs', required: false, repository: SECONDARY, criterion: 'optional', endpoint: 'merged' } }, 42)
    await submit({ item: { id: 'widgets', repository: PRIMARY, criterion: 'ready', endpoint: 'reviewable' },
      evidence: { id: 'widgets', revision: 1, version: 'a'.repeat(40), kind: 'verification', receipt: 'tested' } }, 42)
    gh.details.delete(`${SECONDARY}/pulls/42`)
    expect(await h.runTool(session, 'orchestrator_report', { state: 'ready', summary: 'Ready' })).toMatchObject({ acceptance: { status: 'met' } })
    expect(gh.unexpected).toEqual([])
  })

  it('does not turn an accepted delivery into a failure because an optional PR closed last', async () => {
    const { h, id, register, bind, submit, gh } = await deliveryFixture()
    register(); await bind(PRIMARY)
    await submit({ item: { id: 'docs', required: false, repository: SECONDARY, criterion: 'optional', endpoint: 'merged' }, seal: true }, 42)
    for (const repo of REPOSITORIES) {
      advance()
      const path = `${repo}/pulls/42`
      gh.details.set(path, { ...gh.details.get(path)!, state: 'closed', closed_at: now(), merged: repo === PRIMARY })
      await poll(h)
    }
    expect(await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${id}` })).toMatchObject({ state: 'completed', acceptance: { status: 'met' } })
    const notices = vi.mocked(h.agents.get(h.runtime.masterId)!.inject).mock.calls.map(args => JSON.stringify(args))
    expect(notices.filter(text => text.includes('Required deliveries accepted') && text.includes('acme/widgets#42'))).toHaveLength(1)
  })

  it('retains a remote version change even if the stale report is refused', async () => {
    const { gh, register, submit, read, bind } = await deliveryFixture()
    register(); await bind(PRIMARY)
    gh.details.get(`${PRIMARY}/pulls/42`)!.head.sha = 'c'.repeat(40)
    await expect(submit({ evidence: { id: 'widgets', revision: 1, version: 'a'.repeat(40), kind: 'verification', receipt: 'old' } })).rejects.toThrow(/stale|changed/i)
    expect(await read()).toMatchObject({ acceptance: { items: [{ pull: { sha: 'c'.repeat(40) }, evidence: [] }] } })
  })

  it('refreshes current heads before ready and keeps the unrelated verification across a replacement', async () => {
    const { h, gh, register, submit, read, session } = await deliveryFixture()
    register()
    const a = 'a'.repeat(40), b = 'b'.repeat(40)
    const verify = (id: string, version: string) => ({ id, revision: 1, version, kind: 'verification', receipt: 'tested' })
    for (const repository of REPOSITORIES) {
      const id = basename(repository)
      await submit({ item: { id, repository, criterion: 'ready for review', endpoint: 'reviewable' }, evidence: verify(id, a), integrationRequired: true }, 42)
    }
    const docs = gh.details.get(`${SECONDARY}/pulls/42`)!
    const replacement = pull(SECONDARY, 43, 'agent-bot', docs.head.ref)
    replacement.head.sha = a
    gh.details.set(`${SECONDARY}/pulls/43`, replacement)
    await submit({ item: { id: 'new-docs', replaces: 'docs', repository: SECONDARY, criterion: 'ready for review', endpoint: 'reviewable' },
      evidence: verify('new-docs', a) }, 43)
    const joint = (version: string) => ({ integration: { versions: [{ id: 'widgets', revision: 1, version: a }, { id: 'new-docs', revision: 1, version }], receipt: 'tested together' } })
    await submit(joint(a))
    const ready = () => h.runTool(session, 'orchestrator_report', { state: 'ready', summary: 'Ready for review' })
    replacement.head.sha = b
    await expect(ready()).rejects.toThrow(/incomplete|changed/)
    expect(await read()).toMatchObject({ acceptance: { status: 'pending', items: [{ status: 'met' }, { status: 'replaced' }, { status: 'pending' }] } })
    await submit({ evidence: verify('new-docs', b) })
    await expect(ready()).rejects.toThrow(/incomplete/)
    await submit(joint(b))
    expect(await ready()).toMatchObject({ acceptance: { status: 'met' } })
  })

  it('notifies an active delegate and rejects stale evidence after a confirmed change', async () => {
    const { h, trigger, session, register, bind, submit, read } = await deliveryFixture()
    register(); await bind(PRIMARY); await bind(SECONDARY)
    await h.controller.create({ sessionId: 'delegate' })
    const agent = h.agents.get('delegate')!
    Object.assign((agent as unknown as { session: object }).session, { header: { parentSession: session } })
    agent.status = 'running'
    await h.ctx.parallel('agent/created', { agent } as never)
    const gate = () => h.ctx.waterfall('tools/pre-execute', { agent, name: 'edit', arguments: {},
      signal: new AbortController().signal } as never, async () => ({ kind: 'allow' as const }))
    expect(await gate()).toMatchObject({ kind: 'allow' })
    const origin = h.runtime.store.triggers.get(trigger)!
    advance()
    const history = localReply('Old request', origin.threads[0]!.id, '', new Date(Date.parse(origin.at) - 1000).toISOString(), 'history')
    h.runtime.receive(history); await h.runtime.idle(); h.step(session)
    await expect(submit({ change: { trigger: history.id, revision: 1, items: ['widgets'], modules: ['color'], requirement: history.text } })).rejects.toThrow(/stale/i)
    const reply = localReply('Only change widget color', origin.threads[0]!.id, '', now(), 'new-color')
    h.runtime.receive(reply); await h.runtime.idle()
    await expect(submit({ seal: true })).rejects.toThrow(/unread/i)
    await expect(submit({ evidence: { id: 'widgets', revision: 1, version: 'a'.repeat(40), kind: 'verification', receipt: 'too early' } })).rejects.toThrow(/unread/i)
    h.step(session)
    const change = { trigger: reply.id, revision: 1, items: ['widgets'], modules: ['color'], requirement: reply.text }
    await expect(submit({ change: { ...change, trigger } })).rejects.toThrow(/follow-up/)
    await expect(submit({ change: { ...change, requirement: 'Deploy now' } })).rejects.toThrow(/follow-up/)
    await expect(submit({ change: { ...change, requirement: 'change widget color' } })).rejects.toThrow(/follow-up/)
    const other = await h.acceptedTicket(feishu('busy', 'Another build'))
    const build = (owner: string, body: () => unknown) => h.ctx.waterfall('tools/execute', {
      agent: h.agents.get(owner), name: 'bash', arguments: { command: 'pnpm build' }, signal: new AbortController().signal,
    } as never, (async () => ({ value: await body() })) as never)
    const done = Promise.withResolvers<void>(), stale = vi.fn()
    const running = build(other.sessionId, () => done.promise)
    const queued = build('delegate', stale)
    await submit({ change })
    expect(await gate()).toMatchObject({ kind: 'deny' })
    await vi.waitFor(() => expect(h.deliveries).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'delegate',
      text: expect.stringContaining('Only change widget color') })))
    h.step('delegate')
    expect(await gate()).toMatchObject({ kind: 'allow' })
    // Reading the change does not make an already queued command current.
    done.resolve()
    await running
    await expect(queued).rejects.toMatchObject({ code: 'heavyJobStale' })
    expect(stale).not.toHaveBeenCalled()
    const older = localReply('Earlier choice', origin.threads[0]!.id, '', new Date(Date.parse(reply.at) - 100).toISOString(), 'backfilled')
    h.runtime.receive(older); await h.runtime.idle(); h.step(session)
    await expect(submit({ change: { ...change, revision: 2, trigger: older.id, requirement: older.text } })).rejects.toThrow(/stale/i)
    await expect(submit({ evidence: { id: 'widgets', revision: 1, version: 'a'.repeat(40), kind: 'verification', receipt: 'old' } })).rejects.toThrow(/stale/i)
    expect(await read()).toMatchObject({ acceptance: { items: [{ revision: 2, evidence: [] }, { revision: 1, evidence: [{ receipt: 'passed' }] }] } })
  })

  it('only removes a required closure from the decision after the requester withdraws that obligation', async () => {
    const { gh, h, register, bind, submit, trigger, session, read } = await deliveryFixture()
    register(); await bind(PRIMARY); await bind(SECONDARY)
    await submit({ seal: true })
    for (const repo of REPOSITORIES) {
      const path = `${repo}/pulls/42`
      gh.details.set(path, { ...gh.details.get(path)!, state: 'closed', closed_at: now(), merged: repo === PRIMARY })
    }
    await poll(h)
    expect(await read()).toMatchObject({ acceptance: { status: 'decision' } })
    const original = h.runtime.store.triggers.get(trigger)!
    advance()
    const reply = localReply('Docs are optional now', original.threads[0]!.id, '', now(), 'optional')
    h.runtime.receive(reply); await h.runtime.idle(); h.step(session)
    await submit({ change: { trigger: reply.id, revision: 1, items: ['docs'], modules: ['guide'], requirement: reply.text,
      amendments: [{ id: 'docs', required: false }] } })
    expect(await read()).toMatchObject({ acceptance: { status: 'met', items: [{ status: 'met' }, { required: false, revision: 2 }] } })
  })

  it.each(REPOSITORIES)('keeps a single partial delivery pending decision when %s closes first', async first => {
    const { gh, h, id, register, bind, read } = await deliveryFixture()
    register()
    await bind(PRIMARY); await bind(SECONDARY)
    await poll(h)
    for (const repo of [first, first === PRIMARY ? SECONDARY : PRIMARY]) {
      advance()
      const path = `${repo}/pulls/42`
      gh.details.set(path, { ...gh.details.get(path)!, state: 'closed', closed_at: now(), merged: repo === PRIMARY })
      await poll(h)
    }
    expect(h.runtime.store.tickets.list()).toHaveLength(1)
    const acceptance = { status: 'decision', partial: true, items: [
      { repository: PRIMARY, pull: { state: 'merged' } }, { repository: SECONDARY, pull: { state: 'closed' } }] }
    expect(await read()).toMatchObject({ acceptance })
    expect((await h.api('GET', `tickets/${id}`)).body).toMatchObject({ acceptance, effectiveRequiredIds: ['widgets', 'docs'] })
    const notices = vi.mocked(h.agents.get(h.runtime.masterId)!.inject).mock.calls.map(args => JSON.stringify(args))
    expect(notices.filter(text => text.includes('acme/docs#42') && text.includes('replacement'))).toHaveLength(1)
  })
  it('isolates two #42 requests, workers, reads, replies, PR reviews, CI and closure while rejecting other input', async () => {
    const gh = fakeGithub(), h = await start(gh), { runtime } = h
    for (const repo of REPOSITORIES) {
      gh.details.set(`${repo}/pulls/42`, pull(repo, 42))
      gh.notify.set(repo, [notification(repo, 42), notification(repo, 42), notification(OUTSIDE, 42),
        { ...notification(OUTSIDE, 99), repository: { full_name: repo } }])
    }
    // This address is configured, so it is read, but the default Policy does not authorize Mallory's mention.
    gh.details.set(`${SECONDARY}/pulls/52`, pull(SECONDARY, 52, 'mallory'))
    gh.notify.get(SECONDARY)!.push(notification(SECONDARY, 52))
    await poll(h)
    const all = triggers(h)
    expect(all).toHaveLength(3)
    const admitted = all.filter(item => item.actor.id === 'alice')
    const [left, right] = REPOSITORIES.map(repo => onRepo(admitted, repo)[0]!) as [Trigger, Trigger]
    const denied = all.find(item => item.actor.id === 'mallory')!
    expect(left.id).not.toBe(right.id)
    expect(h.candidates().sort()).toEqual([left.id, right.id].sort())
    expect(h.relays(runtime.masterId).filter(item => item.kind === 'candidate')).toEqual(expect.arrayContaining(
      REPOSITORIES.map((repo, i) => expect.objectContaining({ trigger_id: [left, right][i]!.id, strength: 'explicit',
        thread: THREADS[repo], source_url: url(repo, 42) }))))
    await expect(h.route(acceptArgs(denied.id, 'unauthorized'))).rejects.toThrow()
    expect(runtime.store.tickets.list()).toEqual([])

    const a = await accept(h, left, 'widgets'), b = await accept(h, right, 'docs')
    expect(a.id).not.toBe(b.id)
    expect(a.ticket().execution!.directory).not.toBe(b.ticket().execution!.directory)
    for (const [repo, worker, origin] of [[PRIMARY, a, left], [SECONDARY, b, right]] as const) {
      expect(worker.ticket()).toMatchObject({ origin: { triggerId: origin.id }, assignments: [{ state: 'running' }] })
      expect(runtime.store.threads.get(THREADS[repo])).toMatchObject({ subscriptions: [worker.id], meta: { repository: repo } })
      expect(h.controller.create).toHaveBeenCalledWith(expect.objectContaining({ sessionId: worker.session }))
      expect(prepareEnvironment(h, worker.id)).toMatchObject({ DSH_SUPERAGENT_TICKET: worker.id,
        DSH_SUPERAGENT_DIR: worker.ticket().execution!.directory, DSH_SUPERAGENT_GITHUB_REPOSITORY: repo,
        DSH_SUPERAGENT_GITHUB_NUMBER: '42', DSH_SUPERAGENT_GITHUB_PR_HEAD: 'refs/pull/42/head' })
      expect(h.relays(worker.session)).toEqual([expect.objectContaining({ ticket_id: worker.id,
        trigger: expect.objectContaining({ trigger_id: origin.id, thread: THREADS[repo], source_url: url(repo, 42), text: origin.text }) })])
      const original = await h.runTool(worker.session, 'orchestrator_read', { resource: 'github/pulls/42' })
      expect(JSON.parse(String(original.text))).toMatchObject({ url: url(repo, 42), text: `@agent-bot fix the typo in ${repo}.` })
      expect(await h.runTool(worker.session, 'orchestrator_read', { resource: `trigger/${origin.id}` }))
        .toMatchObject({ source_url: url(repo, 42), thread: THREADS[repo] })
      expect(runtime.store.replyStatus(key('ack', origin.id))).toBe('sent')
    }
    await expect(h.runTool(b.session, 'orchestrator_read', { resource: `trigger/${left.id}` })).rejects.toThrow()
    await expect(h.runTool(b.session, 'orchestrator_read', { resource: `github/repos/${PRIMARY}/pulls/42` }))
      .rejects.toThrow(/different repository/i)
    await expect(h.runTool(runtime.masterId, 'orchestrator_read', { resource: `github/repos/${OUTSIDE}/pulls/42` }))
      .rejects.toThrow(/configured repository/i)
    for (const [repo, resource] of [[PRIMARY, 'github/pulls/42'], [SECONDARY, `github/repos/${SECONDARY}/pulls/42`]] as const) {
      const page = await h.runTool(runtime.masterId, 'orchestrator_read', { resource })
      expect(JSON.parse(String(page.text))).toMatchObject({ url: url(repo, 42) })
    }

    await expect(report(h, b.session, 52, 'progress')).rejects.toThrow(/does not belong/i)
    expect(b.ticket().follows).toBeUndefined()
    const postTargets = REPOSITORIES.map(repo => `${repo}/issues/42/comments`)
    expect(gh.posts).toEqual(postTargets.map((target, i) => ({ target,
      body: expect.stringContaining(`Correcting the ${['widgets', 'docs'][i]} title.\n\n<!-- dsh-superagent:`) })))
    await h.route(acceptArgs(right.id, 'duplicate'))
    await poll(h)
    await runtime.sendReplies()
    expect(triggers(h)).toHaveLength(3)
    expect(h.candidates().sort()).toEqual([left.id, right.id].sort())
    expect(runtime.store.tickets.list()).toHaveLength(2)
    expect(gh.posts).toHaveLength(2)

    expect(await report(h, a.session, 42, 'progress')).toMatchObject({ reported: true })
    expect(await report(h, b.session, 42, 'progress')).toMatchObject({ reported: true })
    expect(a.ticket().follows).toEqual([{ thread: THREADS[PRIMARY], own: false }])
    expect(b.ticket().follows).toEqual([{ thread: THREADS[SECONDARY], own: false }])
    await poll(h) // Establish a passing CI baseline for both bound PRs.
    expect(triggers(h).filter(item => item.meta.ci)).toEqual([])

    advance()
    h.deliveries.mockClear()
    for (const repo of REPOSITORIES) {
      gh.notify.set(repo, []) // Review delivery now comes through the ticket's subscription, not notifications.
      gh.reviews.set(`${repo}/pulls/42/reviews`, [{ id: 81, state: 'APPROVED', user: { login: 'alice' }, submitted_at: now(),
        body: `Reviewed ${repo}`, commit_id: HEAD }])
      gh.checks.set(repo, 'failure')
    }
    await poll(h)
    const afterEvents = triggers(h)
    const workerInputs = (session: string) => h.relays(session).map(item => item.trigger_id).filter(Boolean)
    for (const [repo, worker] of [[PRIMARY, a], [SECONDARY, b]] as const) {
      const review = onRepo(afterEvents, repo).find(item => item.meta.kind === 'review')!
      const ci = onRepo(afterEvents, repo).find(item => item.meta.ci === true)!
      expect(review.text).toContain(`Reviewed ${repo}`)
      expect(ci.text).toContain(`${repo}-checks`)
      expect(runtime.store.triggers.disposition(review.id)?.fanout).toEqual([worker.id])
      expect(runtime.store.triggers.disposition(ci.id)?.fanout).toEqual([worker.id])
      expect(workerInputs(worker.session).sort()).toEqual([ci.id, review.id].sort())
      h.step(worker.session) // The next Worker step consumes the live review and CI inputs.
    }
    await poll(h)
    expect(triggers(h)).toHaveLength(afterEvents.length)
    expect(workerInputs(a.session)).toHaveLength(2)
    expect(workerInputs(b.session)).toHaveLength(2)

    for (const [repo, worker] of [[PRIMARY, a], [SECONDARY, b]] as const) {
      await report(h, worker.session, 42, 'ready')
      expect(await h.runTool(runtime.masterId, 'orchestrator_reply', { ticket_id: worker.id, purpose: 'result', text: `Ready in ${repo}` }))
        .toMatchObject({ status: 'sent' })
    }
    expect(gh.posts.slice(2)).toEqual(postTargets.map((target, i) => ({ target,
      body: expect.stringContaining(`Ready in ${REPOSITORIES[i]}`) })))
    advance()
    gh.details.set(`${PRIMARY}/pulls/42`, { ...gh.details.get(`${PRIMARY}/pulls/42`)!, state: 'closed', merged: true, merged_at: now() })
    await poll(h)
    expect(a.ticket().ended).toMatchObject({ outcome: 'merged', at: now() })
    expect(b.ticket().ended).toBeUndefined()
    expect(b.ticket().follows).toEqual([{ thread: THREADS[SECONDARY], own: false }])
    advance()
    gh.details.set(`${SECONDARY}/pulls/42`, { ...gh.details.get(`${SECONDARY}/pulls/42`)!, state: 'closed', merged: false, closed_at: now() })
    await poll(h)
    expect(b.ticket().ended).toMatchObject({ outcome: 'closed', at: now() })
    const ended = [a.ticket().ended, b.ticket().ended]
    await poll(h)
    expect([a.ticket().ended, b.ticket().ended]).toEqual(ended)
    expect(gh.posts).toHaveLength(4) // PR terminal transitions do not post another GitHub reply.
    expect(gh.unexpected).toEqual([])
  })

  it('keeps an observed Issue stream running in both repositories when one notification read fails', async () => {
    const gh = fakeGithub(), h = await start(gh, { observeIssues: true, failuresBeforeError: 1 })
    const primary = Promise.withResolvers<string>()
    gh.notifications.mockImplementation(repo => repo === PRIMARY ? primary.promise : embedded([]))
    for (const repo of REPOSITORIES) gh.stream.set(repo, [issue(repo, 77)])
    const controller = new AbortController()
    const watching = watchGithub(h.runtime.context(githubKind), controller.signal)
    try {
      // The secondary must finish a real round and deliver its observed Issue while the primary CLI is still blocked.
      await Promise.resolve() // Let watchGithub pass the already-ready Runtime and capture both round timestamps.
      await vi.waitFor(() => expect(onRepo(triggers(h), SECONDARY), h.runtime.health.github?.detail).toHaveLength(1))
      await h.runtime.idle()
      expect(onRepo(triggers(h), PRIMARY)).toEqual([])
      expect(h.candidates()).toEqual([onRepo(triggers(h), SECONDARY)[0]!.id])
      primary.reject(new CliError('HTTP 503 from the primary notification API', 503))
      await vi.waitFor(() => expect(h.runtime.health.github).toMatchObject({ state: 'error', detail: expect.stringContaining('HTTP 503') }))
      await h.runtime.idle()
      const accepted = triggers(h)
      expect(accepted).toHaveLength(2)
      expect(h.candidates().sort()).toEqual(accepted.map(item => item.id).sort())
      expect(h.runtime.health.github?.detail).toContain(`${SECONDARY}: 0 notifications`)
      expect(gh.unexpected).toEqual([])
    } finally {
      controller.abort()
      primary.resolve(embedded([]))
      await watching
    }
  })

  it('tracks default-branch CI transitions independently when the repositories share a branch and commit SHA', async () => {
    const gh = fakeGithub(), h = await start(gh, { observeCi: true })
    await poll(h)
    expect(triggers(h)).toEqual([])
    for (const repo of REPOSITORIES) gh.checks.set(repo, 'failure')
    advance()
    await poll(h)
    const failed = triggers(h)
    expect(failed).toHaveLength(2)
    for (const repo of REPOSITORIES) expect(onRepo(failed, repo)).toEqual([expect.objectContaining({
      url: `https://github.com/${repo}/commit/${HEAD}`, text: expect.stringContaining(`${repo}-checks`),
      meta: expect.objectContaining({ branch: 'main', revision: 1 }) })])
    gh.checks.set(SECONDARY, 'success')
    advance()
    await poll(h)
    const recovered = triggers(h)
    expect(onRepo(recovered, PRIMARY)).toHaveLength(1)
    expect(onRepo(recovered, SECONDARY)).toEqual([expect.objectContaining({ text: expect.stringContaining('CI passed') }),
      expect.objectContaining({ text: expect.stringContaining('CI failed') })])
    await poll(h)
    expect(triggers(h)).toEqual(recovered)
    expect(gh.unexpected).toEqual([])
  })

  it('cold-starts a verified secondary and accepts its request when the primary repository probe returns 403', async () => {
    const gh = fakeGithub()
    gh.inaccessible.add(PRIMARY)
    for (const repo of REPOSITORIES) {
      gh.details.set(`${repo}/pulls/42`, pull(repo, 42))
      gh.notify.set(repo, [notification(repo, 42)])
    }
    const h = await start(gh)
    expect(gh.run).toHaveBeenCalledWith(['api', `repos/${PRIMARY}`, '--jq', expect.any(String)])
    expect(gh.run).toHaveBeenCalledWith(['api', `repos/${SECONDARY}`, '--jq', expect.any(String)])
    const controller = new AbortController()
    const watching = watchGithub(h.runtime.context(githubKind), controller.signal)
    try {
      await Promise.resolve()
      await vi.waitFor(() => expect(h.candidates(), h.runtime.health.github?.detail).toHaveLength(1))
      await h.runtime.idle()
      const requests = triggers(h)
      expect(requests).toEqual([expect.objectContaining({ meta: expect.objectContaining({ repository: SECONDARY, number: 42 }) })])
      const worker = await accept(h, requests[0]!, 'docs')
      expect(worker.ticket().assignments).toEqual([expect.objectContaining({ state: 'running' })])
      expect(prepareEnvironment(h, worker.id)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: SECONDARY })
      expect(await report(h, worker.session, 42, 'progress')).toMatchObject({ reported: true })
      expect(worker.ticket().follows).toEqual([{ thread: THREADS[SECONDARY], own: false }])
      expect(gh.posts.map(item => item.target)).toEqual([`${SECONDARY}/issues/42/comments`])
      expect(gh.notifications).not.toHaveBeenCalledWith(PRIMARY)
      expect(gh.run).not.toHaveBeenCalledWith(['api', `repos/${PRIMARY}/pulls/42`])
      expect(gh.unexpected).toEqual([])
    } finally {
      controller.abort()
      await watching
    }
  })

  it('rejects a saved candidate and a queued worker after removing their repository and reopening the same Store', async () => {
    const gh = fakeGithub(), h = await start(gh), before = h.runtime
    expect(await h.api('PUT', 'settings/executor', { revision: before.store.blockRevision('executor'),
      value: { ...before.store.settings().executor, maxWorkers: 1 } })).toMatchObject({ status: 200 })
    const blocker = await h.acceptedTicket(feishu('1', '@bot fix the title'))
    expect(blocker.ticket.assignments.at(-1)?.state).toBe('running')
    const [queuedRequest, oldCandidate] = await secondaryRequests(h, gh, [42, 43])
    expect(h.candidates()).toEqual(expect.arrayContaining([queuedRequest!.id, oldCandidate!.id]))
    const worker = await accept(h, queuedRequest!, 'queued-docs')
    const assignment = worker.ticket().assignments.at(-1)!
    expect(assignment.state).toBe('pending')
    expect(h.agents.has(worker.session)).toBe(false)
    const candidateThread = `github:${SECONDARY}:43`
    const evaluation = before.store.threads.get(candidateThread)?.evaluating
    expect(evaluation?.primary).toBe(oldCandidate!.id)

    expect(await h.api('POST', 'executor/pause', { paused: true })).toMatchObject({ status: 200 })
    expect(await h.api('POST', `tickets/${blocker.ticket.id}/stop`)).toMatchObject({ status: 200 })
    const github = before.store.settings().sources.github!
    expect(await h.api('PUT', 'settings/source:github', { revision: before.store.blockRevision('source:github'),
      value: { ...github, config: { ...github.config, additionalRepositories: [] } } }))
      .toMatchObject({ status: 200, body: { restarting: true } })
    h.controller.create.mockClear()
    h.subprocess.spawn.mockClear()
    gh.posts.length = 0
    await h.restart()
    const after = h.runtime
    expect(after).not.toBe(before)
    expect(after.configured()).toBe(true)
    expect(githubRepositoryContexts(after.context(githubKind)).map(ctx => ctx.commands.repository)).toEqual([PRIMARY])
    expect(after.store.triggers.get(oldCandidate!.id)).toEqual(oldCandidate)
    expect(after.store.threads.get(candidateThread)?.evaluating?.id).toBe(evaluation?.id)
    expect(worker.ticket().assignments.at(-1)).toMatchObject({ id: assignment.id, state: 'pending' })
    expect(await h.api('POST', 'executor/pause', { paused: false })).toMatchObject({ status: 200 })
    await after.idle()

    expect(worker.ticket().assignments.at(-1)).toMatchObject({ report: { state: 'failed',
      summary: expect.stringMatching(/GitHub repository is no longer available/i) } })
    expect(h.controller.create).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: worker.session }))
    expect(prepareEnvironment(h, worker.id)).toBeUndefined()
    await expect(h.route(acceptArgs(oldCandidate!.id, 'expired-docs'))).rejects.toThrow(/Ticket was not created/i)
    const decision = after.store.triggers.disposition(oldCandidate!.id)?.decisionId
    expect(after.store.decisions.get(decision!)).toMatchObject({ kind: 'unavailable', reason: [{ code: 'githubRepositoryUnavailable' }] })
    expect(after.store.tickets.list().map(ticket => ticket.id).sort()).toEqual([blocker.ticket.id, worker.id].sort())
    expect(gh.posts).toEqual([])
    expect(gh.unexpected).toEqual([])
  })

  it('rejects a prepared checkout of the primary before starting a secondary worker and accepts the correct checkout', async () => {
    const gh = fakeGithub(), h = await start(gh)
    let checkoutRepository: string = PRIMARY
    const checkouts = new Map<string, string>()
    h.hooks.stdout = (argv, { cwd, env }) => {
      if (argv[0] === 'sh' && argv[1] === '-c' && env?.DSH_SUPERAGENT_DIR) {
        const directory = env.DSH_SUPERAGENT_DIR
        mkdirSync(directory, { recursive: true })
        checkouts.set(directory, checkoutRepository)
        return ''
      }
      const repo = checkouts.get(cwd)
      if (!repo) return undefined
      switch (argv.join(' ')) {
        case 'git rev-parse --show-toplevel': return `${cwd}\n`
        case 'git remote get-url origin': return `https://github.com/${repo}.git\n`
        case 'git remote get-url --push --all origin': return `git@github.com:${repo}.git\n`
      }
      return undefined
    }
    const [badRequest, goodRequest] = await secondaryRequests(h, gh, [42, 43])
    const bad = await accept(h, badRequest!, 'wrong-checkout')
    expect(prepareEnvironment(h, bad.id)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: SECONDARY })
    expect(bad.ticket().assignments.at(-1)).toMatchObject({ report: { state: 'failed',
      summary: expect.stringContaining(`origin does not match ${SECONDARY}`) } })
    expect(h.controller.create).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: bad.session }))
    expect(h.relays(bad.session)).toEqual([])

    checkoutRepository = SECONDARY
    const good = await accept(h, goodRequest!, 'right-checkout')
    expect(good.ticket().assignments.at(-1)).toMatchObject({ state: 'running' })
    expect(h.relays(good.session)).toEqual([expect.objectContaining({ ticket_id: good.id,
      trigger: expect.objectContaining({ trigger_id: goodRequest!.id }) })])
    for (const worker of [bad, good]) {
      const checked = h.subprocess.spawn.mock.calls.map(([spec]) => spec).filter(spec => spec.cwd === worker.ticket().execution!.directory)
      expect(checked.map(spec => spec.argv)).toEqual(expect.arrayContaining([
        ['git', 'rev-parse', '--show-toplevel'], ['git', 'remote', 'get-url', 'origin'], ['git', 'remote', 'get-url', '--push', '--all', 'origin'],
      ]))
    }
    expect(gh.unexpected).toEqual([])
  })

  it('reopens the same threads and cursor after a verified repository rename, using only the canonical API', async () => {
    const previous = 'acme/other', canonical = 'acme/renamed', repositoryId = 103
    const gh = fakeGithub()
    gh.available.add(previous); gh.repositoryIds.set(previous, repositoryId)
    const original = pull(previous, 42)
    gh.details.set(`${previous}/pulls/42`, original)
    gh.details.set(`${previous}/issues/42`, { ...original, pull_request: notification(previous, 42).subject })
    gh.notify.set(previous, [notification(previous, 42)])
    const h = await start(gh, { additionalRepositories: [{ repository: previous }] })
    const thread = `github:${previous}:42`, keys = KV.githubRepository(previous)
    await poll(h, [PRIMARY, previous])
    const origin = onRepo(triggers(h), previous)[0]!
    const worker = await accept(h, origin, 'rename-docs')
    advance()
    const comment = { id: 808, body: 'Please preserve the wording.', user: { login: 'alice' }, created_at: now(),
      html_url: `${url(previous, 42)}#issuecomment-808` }
    gh.notify.set(previous, [])
    gh.comments.set(`${previous}/issues/42/comments`, [comment])
    await poll(h, [PRIMARY, previous])
    expect(triggers(h)).toHaveLength(2)
    expect(triggers(h).filter(item => item.meta.commentId === comment.id)).toHaveLength(1)
    h.step(worker.session)
    expect(await report(h, worker.session, 42, 'progress')).toMatchObject({ reported: true })
    expect(worker.ticket().follows).toEqual([{ thread, own: false }])
    const before = h.runtime.store.get(keys.since)!, beforeThread = h.runtime.store.get(keys.cursor(42))!
    expect(before).toBeTruthy(); expect(beforeThread).toBeTruthy()

    gh.available.delete(previous); gh.available.add(canonical)
    gh.renamedTo.set(previous, canonical); gh.repositoryIds.set(canonical, repositoryId)
    const renamed = { ...original, html_url: url(canonical, 42), head: { ...original.head, repo: { full_name: canonical } } }
    gh.details.set(`${canonical}/pulls/42`, renamed)
    gh.notify.set(canonical, [notification(canonical, 42)])
    gh.comments.set(`${canonical}/issues/42/comments`, [{ ...comment, html_url: `${url(canonical, 42)}#issuecomment-808` }])
    gh.run.mockClear()
    await h.restart()
    await h.runtime.idle()
    expect(h.runtime.deployment.repositories).toEqual([expect.objectContaining({ repository: canonical, keyRepository: previous })])
    expect(h.runtime.store.threads.get(thread)?.subscriptions).toEqual([worker.id])
    expect(h.runtime.store.get(keys.since)).toBe(before)
    expect(h.runtime.store.get(keys.cursor(42))).toBe(beforeThread)
    expect(gh.run).toHaveBeenCalledWith(['api', `repos/${previous}`, '--jq', expect.any(String)])
    advance()
    await poll(h, [PRIMARY, canonical])
    expect(gh.run).toHaveBeenCalledWith(['api', `repos/${canonical}/notifications?all=true&per_page=50&since=${encodeURIComponent(before)}`, '--include'])
    expect(gh.run).toHaveBeenCalledWith(['api', expect.stringContaining(`repos/${canonical}/issues/42/comments?per_page=100&since=${encodeURIComponent(beforeThread)}`),
      '--paginate', '--slurp'])
    expect(triggers(h)).toHaveLength(2) // Same PR and same comment with changed URLs, not new events.
    expect(h.runtime.store.threads.get(`github:${canonical}:42`)).toBeUndefined()
    expect(h.runtime.store.get(KV.githubRepository(canonical).since)).toBeUndefined()
    expect(worker.ticket().follows).toEqual([{ thread, own: false }])

    expect(await report(h, worker.session, 42, 'ready')).toMatchObject({ reported: true })
    expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: worker.id, purpose: 'result', text: 'Corrected the title.' }))
      .toMatchObject({ status: 'sent' })
    expect(gh.posts.map(item => item.target)).toEqual([`${previous}/issues/42/comments`, `${canonical}/issues/42/comments`])
    advance()
    gh.details.set(`${canonical}/pulls/42`, { ...renamed, state: 'closed', merged: true, merged_at: now() })
    await poll(h, [PRIMARY, canonical])
    expect(worker.ticket()).toMatchObject({ ended: { outcome: 'merged' }, follows: [{ thread, closed: { outcome: 'merged' } }] })
    expect(h.runtime.store.threads.get(thread)?.subscriptions).toEqual([worker.id])
    expect(h.runtime.store.threads.get(`github:${canonical}:42`)).toBeUndefined()
    expect(gh.unexpected).toEqual([])
  })

  it('rejects a read-only repository through panel settings and keeps Feishu execution on the primary repository', async () => {
    const gh = fakeGithub(), h = await start(gh), { runtime } = h
    const before = runtime.store.settings().sources.github!
    const result = await h.api('PUT', 'settings/source:github', { revision: runtime.store.blockRevision('source:github'),
      value: { ...before, config: { ...before.config, additionalRepositories: [...before.config.additionalRepositories as object[], { repository: OUTSIDE }] } } })
    expect(result).toMatchObject({ status: 400 })
    expect(runtime.store.settings().sources.github).toEqual(before)
    expect(gh.run).toHaveBeenCalledWith(['api', `repos/${OUTSIDE}`, '--jq', expect.any(String)])

    const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot fix this title'))
    expect(prepareEnvironment(h, ticket.id)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: PRIMARY,
      DSH_SUPERAGENT_GITHUB_NUMBER: '', DSH_SUPERAGENT_GITHUB_PR_HEAD: '', DSH_SUPERAGENT_FEISHU_CHAT: 'oc_team' })
    expect(runtime.store.replyStatus(key('ack', trigger.id))).toBe('sent')
    expect(prepareEnvironment(h, ticket.id)).toMatchObject({ DSH_SUPERAGENT_BRANCH: 'fix/regression' })
    const primaryPull = pull(PRIMARY, 83, 'agent-bot', ticket.execution!.branch!)
    gh.details.set(`${PRIMARY}/pulls/83`, primaryPull)
    // Another repository has the same number, branch name and agent account; Feishu still defaults to the primary.
    gh.details.set(`${SECONDARY}/pulls/83`, pull(SECONDARY, 83, 'agent-bot', primaryPull.head.ref))
    expect(await report(h, sessionId, 83, 'progress')).toMatchObject({ reported: true })
    expect(runtime.store.tickets.get(ticket.id)?.follows).toEqual([{ thread: 'github:83', own: true }])
    expect(gh.run).not.toHaveBeenCalledWith(['api', `repos/${SECONDARY}/pulls/83`])
    expect(await h.api('POST', `tickets/${ticket.id}/stop`)).toMatchObject({ status: 200, body: { stopped: true } })
    await runtime.idle()
    expect(runtime.store.tickets.get(ticket.id)?.ended).toMatchObject({ by: 'human' })
    expect(vi.mocked(Commands.prototype.lark)).toHaveBeenCalledWith(expect.arrayContaining(['--message-id', 'om_1']))
    expect(gh.unexpected).toEqual([])
  })

  it('runs a local dispatch in the configured repository its accept names, binds its PR there and ends with the merge', async () => {
    const gh = fakeGithub(), h = await start(gh), { runtime } = h
    const dispatch = await localDispatch(h)
    const triggerId = await dispatch('Fix the docs title')
    // A repository setup did not verify is refused with the configured ones, and nothing is accepted.
    await expect(h.route({ ...acceptArgs(triggerId, 'docs'), repository: OUTSIDE }))
      .rejects.toThrow(`repository: ${OUTSIDE} is not a configured GitHub repository; configured: ${PRIMARY}, ${SECONDARY}`)
    expect(runtime.store.tickets.list()).toEqual([])
    // A bare name that one configured repository has names it.
    const { ticket: card } = await h.route({ ...acceptArgs(triggerId, 'docs'), repository: 'docs' }) as { ticket: { ticket_id: string } }
    await runtime.idle()
    const id = card.ticket_id, session = `worker-${id}`, ticket = () => runtime.store.tickets.get(id)!
    expect(ticket().execution).toMatchObject({ repository: SECONDARY })
    expect(prepareEnvironment(h, id)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: SECONDARY,
      DSH_SUPERAGENT_GITHUB_NUMBER: '', DSH_SUPERAGENT_GITHUB_PR_HEAD: '' })
    expect(await h.runTool(runtime.masterId, 'orchestrator_read', { resource: `ticket/${id}` })).toMatchObject({ repository: SECONDARY })

    gh.details.set(`${SECONDARY}/pulls/84`, pull(SECONDARY, 84, 'agent-bot', ticket().execution!.branch))
    // Polling the PR's Thread reads its title once through the Issues API.
    gh.details.set(`${SECONDARY}/issues/84`, { ...pull(SECONDARY, 84, 'agent-bot'), pull_request: { url: url(SECONDARY, 84) } })
    const page = await h.runTool(session, 'orchestrator_read', { resource: 'github/pulls/84' })
    expect(JSON.parse(String(page.text))).toMatchObject({ url: url(SECONDARY, 84) })
    expect(await report(h, session, 84, 'ready')).toMatchObject({ reported: true })
    expect(ticket().follows).toEqual([{ thread: `github:${SECONDARY}:84`, own: true }])
    expect(gh.run).not.toHaveBeenCalledWith(['api', `repos/${PRIMARY}/pulls/84`])
    await poll(h)
    expect(ticket().ended).toBeUndefined()
    advance()
    gh.details.set(`${SECONDARY}/pulls/84`, { ...gh.details.get(`${SECONDARY}/pulls/84`)!, state: 'closed', merged: true, merged_at: now() })
    await poll(h)
    expect(ticket().ended).toMatchObject({ outcome: 'merged', at: now() })
    expect(gh.unexpected).toEqual([])
  })

  it('keeps a local dispatch without a named repository on the primary until its worker reports the one it works in', async () => {
    const gh = fakeGithub(), h = await start(gh), { runtime } = h
    const dispatch = await localDispatch(h)
    const { ticket: card } = await h.route(acceptArgs(await dispatch('Fix the docs footer'), 'footer')) as { ticket: { ticket_id: string } }
    await runtime.idle()
    const id = card.ticket_id, session = `worker-${id}`, ticket = () => runtime.store.tickets.get(id)!
    expect(ticket().execution?.repository).toBeUndefined()
    expect(prepareEnvironment(h, id)).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: PRIMARY })
    const move = (repository: string, extra: Record<string, unknown> = {}) =>
      h.runTool(session, 'orchestrator_report', { state: 'progress', summary: `Working in ${repository}`, repository, ...extra })

    await expect(move(OUTSIDE)).rejects.toThrow(`${OUTSIDE} is not a configured GitHub repository`)
    expect(await move(SECONDARY)).toMatchObject({ reported: true, repository: SECONDARY })
    expect(ticket().execution?.repository).toBe(SECONDARY)
    expect(repositoryOf(h, id)).toBe(SECONDARY)
    // Moving back records the primary by name, so a later change of the primary does not move the ticket.
    expect(await move(PRIMARY)).toMatchObject({ reported: true, repository: PRIMARY })
    expect(ticket().execution?.repository).toBe(PRIMARY)
    expect(repositoryOf(h, id)).toBe(PRIMARY)

    // A refused PR in the same report rolls the move back too.
    gh.details.set(`${SECONDARY}/pulls/86`, pull(SECONDARY, 86))
    await expect(move(SECONDARY, { pr_number: 86 })).rejects.toThrow(/does not belong to this ticket/)
    expect(ticket().execution?.repository).toBe(PRIMARY)
    expect(ticket().follows).toBeUndefined()
    // The move and the PR in the same report: the PR number is read in the new repository.
    gh.details.set(`${SECONDARY}/pulls/85`, pull(SECONDARY, 85, 'agent-bot', ticket().execution!.branch))
    expect(await move(SECONDARY, { pr_number: 85 })).toMatchObject({ reported: true, repository: SECONDARY })
    expect(ticket().follows).toEqual([{ thread: `github:${SECONDARY}:85`, own: true }])
    // Once it follows a PR, it stays.
    await expect(move(PRIMARY)).rejects.toThrow(`already follows github:${SECONDARY}:85`)
    expect(repositoryOf(h, id)).toBe(SECONDARY)
    expect(gh.unexpected).toEqual([])
  })

  it('fails the launch of a local dispatch whose chosen repository was removed from the settings, rather than using the primary', async () => {
    const gh = fakeGithub(), h = await start(gh), before = h.runtime
    expect(await h.api('PUT', 'settings/executor', { revision: before.store.blockRevision('executor'),
      value: { ...before.store.settings().executor, maxWorkers: 1 } })).toMatchObject({ status: 200 })
    const blocker = await h.acceptedTicket(feishu('1', '@bot fix the title'))
    const dispatch = await localDispatch(h)
    const { ticket: card } = await h.route({ ...acceptArgs(await dispatch('Fix the docs title'), 'docs'), repository: SECONDARY }) as { ticket: { ticket_id: string } }
    await before.idle()
    const id = card.ticket_id, ticket = () => h.runtime.store.tickets.get(id)!
    expect(ticket()).toMatchObject({ execution: { repository: SECONDARY }, assignments: [{ state: 'pending' }] })

    expect(await h.api('POST', 'executor/pause', { paused: true })).toMatchObject({ status: 200 })
    expect(await h.api('POST', `tickets/${blocker.ticket.id}/stop`)).toMatchObject({ status: 200 })
    const github = before.store.settings().sources.github!
    expect(await h.api('PUT', 'settings/source:github', { revision: before.store.blockRevision('source:github'),
      value: { ...github, config: { ...github.config, additionalRepositories: [] } } })).toMatchObject({ status: 200 })
    h.subprocess.spawn.mockClear()
    await h.restart()
    expect(h.runtime.configured()).toBe(true)
    expect(repositoryOf(h, id)).toBe('')
    expect(await h.api('POST', 'executor/pause', { paused: false })).toMatchObject({ status: 200 })
    await h.runtime.idle()
    expect(ticket().assignments.at(-1)).toMatchObject({ report: { state: 'failed',
      summary: expect.stringContaining(`GitHub repository ${SECONDARY} is no longer available`) } })
    expect(prepareEnvironment(h, id)).toBeUndefined()
    expect(gh.unexpected).toEqual([])
  })
})
