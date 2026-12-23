/** Exercise local dispatch and Worker reports while the GitHub CLI cannot serve requests. */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { key } from '../src/core/index.ts'
import { CliError } from '../src/infra/commands.ts'
import { githubChannel, issueTrigger } from '../src/sources/github-trigger.ts'
import { githubKind, watchGithub } from '../src/sources/github.ts'
import { apply, LOCAL, OWNER } from '../src/sources/local.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const limited = 'gh: API rate limit exceeded for user ID 7 (HTTP 403)'
let h: Host
afterEach(async () => { vi.useRealTimers(); await h.stop() })

// Read the actual helper written on restart, not the fixture's previously verified one.
const gitConfig: NonNullable<Host['hooks']['stdout']> = (argv, { cwd, env }) =>
  argv[0] === 'git' && argv[1] === 'config' && argv.includes('--show-origin')
    ? execFileSync('git', argv.slice(1), { cwd, env, encoding: 'utf8' }) : undefined

async function restartable(pendingSha?: string) {
  let throttled = false
  const run = vi.fn((args: readonly string[]) => {
    if (throttled) throw new Error(limited)
    if (args[1] === 'user') return '{"login":"agent-bot","id":7}'
    if (args[1] === 'repos/acme/widgets') return '{"name":"acme/widgets","push":true}'
    if (args[1]?.endsWith('/comments')) return args.includes('POST') ? '{}' : '[[]]'
    if (pendingSha && args[1]?.startsWith('repos/acme/widgets/pulls?')) return JSON.stringify([[{
      number: 42, user: { login: 'agent-bot' }, state: 'open', html_url: 'https://github.com/acme/widgets/pull/42',
      head: { ref: 'fix/regression', sha: pendingSha, repo: { full_name: 'acme/widgets' } },
    }]])
    throw new Error('Unexpected GitHub request')
  })
  h = await startRuntime(undefined, { run })
  h.hooks.stdout = gitConfig
  vi.useFakeTimers({ toFake: ['Date'] })
  const restart = async (limited: boolean) => {
    throttled = limited
    run.mockClear()
    await h.restart()
    expect(h.runtime.configured(), h.runtime.setupProblem?.detail).toBe(true)
    // Let effects that ran before Source registration schedule their next attempt first.
    await h.runtime.idle()
    vi.setSystemTime(Date.now() + 6000)
    await h.runtime.idle()
  }
  return { run, restart }
}

async function dispatch() {
  apply({ orchestrator: h.runtime, effect: (effect: () => unknown) => effect() } as never)
  await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]?.allowed).toEqual([{ id: OWNER }]))
  const { status, body } = await h.api('POST', 'triggers', { title: 'Check local logs', body: 'Summarize the local logs.' })
  expect(status).toBe(202)
  await h.runtime.idle()
  expect(h.candidates()).toContain(body.trigger_id)
  return { kind: 'accept', trigger_id: body.trigger_id, title: 'Check local logs', session_title: 'Check local logs',
    branch: 'fix/logs', worktree_name: 'check-logs', acknowledgement: 'Checking the logs.' }
}

async function execute(decision: Awaited<ReturnType<typeof dispatch>>) {
  const result = await h.route(decision)
  await h.runtime.idle()
  const id = (result.ticket as { ticket_id: string }).ticket_id, worker = `worker-${id}`
  expect(h.relays(worker)).toContainEqual(expect.objectContaining({ ticket_id: id,
    trigger: expect.objectContaining({ trigger_id: decision.trigger_id, text: expect.stringContaining('Summarize the local logs.') }) }))
  const agent = h.agents.get(worker)!
  expect(agent.status).toBe('running')
  const cwd = h.runtime.store.tickets.get(id)!.execution!.directory, env = h.shellEnv.executionEnv(agent, 'local')!
  writeFileSync(join(cwd, 'local.log'), 'first\nsecond\n')
  const count = execFileSync('wc', ['-l', 'local.log'], { cwd, env, encoding: 'utf8' }).trim()
  expect(count).toMatch(/^2\s+local\.log$/)
  await expect(h.runTool(worker, 'orchestrator_report', { state: 'progress', summary: count })).resolves.toMatchObject({ reported: true })
  return worker
}

it.each(['user', 'repos/acme/widgets'])('starts local work without granting any repository after api %s is rate limited on restart', async endpoint => {
  const user = '{"login":"agent-bot","id":7}'
  const run = vi.fn((args: readonly string[]) => args[1] === 'user' ? user : JSON.stringify({ name: args[1]!.slice(6), push: true }))
  h = await startRuntime(undefined, { run, config: { additionalRepositories: [{ repository: 'acme/docs' }] } })
  expect(h.runtime.configured()).toBe(true)
  run.mockClear().mockImplementation(args => {
    if (args[1] === 'user' && endpoint !== 'user') return user
    throw new Error(limited)
  })
  h.hooks.stdout = gitConfig
  await h.restart()
  expect(h.runtime.configured(), h.runtime.setupProblem?.detail).toBe(true)
  const decision = await dispatch()
  await expect(h.route({ ...decision, repository: 'acme/widgets' })).rejects.toThrow(/not a configured GitHub repository/)
  await expect(h.route({ ...decision, repository: 'acme/docs' })).rejects.toThrow(/not a configured GitHub repository/)
  const worker = await execute(decision)
  await expect(h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'PR', pr_number: 12 }))
    .rejects.toThrow('no configured GitHub execution repository')
  await expect(h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'Local logs checked' })).resolves.toMatchObject({ reported: true })
  expect(run.mock.calls.map(([args]) => args[1])).toEqual(endpoint === 'user' ? ['user'] : ['user', 'repos/acme/widgets'])
})

it('retains queued GitHub replies through throttled startup without holding local acknowledgements', async () => {
  const { run, restart } = await restartable()
  h.runtime.effects.hold(['reply'])
  h.runtime.outbox.send({ id: 'queued-comment', channel: githubChannel(42), kind: 'reply', ticketId: 't1', text: 'Still working' })
  await restart(true)
  expect(h.runtime.outbox.status('queued-comment')).toBe('pending')
  const decision = await dispatch()
  const local = await execute(decision)
  expect(h.runtime.outbox.status(key('ack', String(decision.trigger_id)))).toBe('sent')
  await h.runTool(local, 'orchestrator_report', { state: 'ready', summary: 'Local logs checked' })
  expect(run.mock.calls).toEqual([[['api', 'user']]])
  await restart(false)
  expect(h.runtime.outbox.status('queued-comment')).toBe('sent')
  expect(run.mock.calls.filter(([args]) => args.includes('POST'))).toEqual([[
    ['api', 'repos/acme/widgets/issues/42/comments', '--method', 'POST', '-f', expect.stringContaining('Still working')],
  ]])
})

const issue = (number: number) => issueTrigger({ number, title: 'Check logs', body: '@agent-bot check logs', user: { login: 'alice' },
  created_at: new Date().toISOString(), html_url: `https://github.com/acme/widgets/issues/${number}` }, 'agent-bot')
const accept = (trigger_id: string) => ({ kind: 'accept', trigger_id, title: 'Check logs', session_title: 'Check logs',
  branch: 'fix/logs', worktree_name: 'check-logs', acknowledgement: 'Checking logs.' })

it('keeps a default-repository PR from displacing local work during recovery', async () => {
  const { run, restart } = await restartable()
  expect((await h.api('PUT', 'settings/executor', { revision: h.runtime.store.blockRevision('executor'),
    value: { ...h.runtime.store.settings().executor, maxWorkers: 1 } })).status).toBe(200)
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', 'Check the repository'))
  expect(ticket.execution?.repository).toBeUndefined()
  run.mockReturnValueOnce(JSON.stringify({ number: 42, user: { login: 'agent-bot' }, state: 'open',
    html_url: 'https://github.com/acme/widgets/pull/42', head: { ref: 'fix/regression', sha: 'abc', repo: { full_name: 'acme/widgets' } } }))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Bound', pr_number: 42 })
  await restart(true)
  expect(h.runtime.executor.activeCount()).toBe(0)
  expect(h.runtime.store.tickets.get(ticket.id)?.assignments).toHaveLength(1)
  const local = await execute(await dispatch())
  await h.runTool(local, 'orchestrator_report', { state: 'ready', summary: 'Local logs checked' })
  await restart(false)
  expect(h.agents.get(sessionId)?.status).toBe('running')
})

it('defers queued and recovering repository workers without taking the only local slot until verification', async () => {
  const { run, restart } = await restartable()
  const capacity = (maxWorkers: number) => h.api('PUT', 'settings/executor', { revision: h.runtime.store.blockRevision('executor'),
    value: { ...h.runtime.store.settings().executor, maxWorkers } })
  expect((await capacity(1)).status).toBe(200)
  const recovering = await h.acceptedTicket(issue(42))
  const queued = await h.acceptedTicket(issue(43))
  const request = feishu('1', 'Check the repository')
  h.runtime.receive(request)
  await h.runtime.idle()
  const chosen = await h.route({ ...accept(request.id), repository: 'acme/widgets' })
  const ids = [recovering.ticket.id, queued.ticket.id, (chosen.ticket as { ticket_id: string }).ticket_id]
  const assignments = () => ids.map(id => h.runtime.store.tickets.get(id)!.assignments.at(-1)!)
  expect(assignments().map(item => item.state)).toEqual(['running', 'pending', 'pending'])
  await restart(true)
  h.runtime.engine.note(recovering.ticket.id, 'A retained note')
  await h.runtime.idle()
  expect(assignments().map(item => item.report?.state)).toEqual([undefined, undefined, undefined])
  expect(h.runtime.executor.activeCount()).toBe(0)
  const local = await execute(await dispatch())
  await h.runTool(local, 'orchestrator_report', { state: 'ready', summary: 'Local logs checked' })
  expect(ids.some(id => h.agents.has(`worker-${id}`))).toBe(false)
  expect(run.mock.calls).toEqual([[['api', 'user']]])
  expect((await capacity(3)).status).toBe(200)
  await restart(false)
  expect(assignments().map(item => item.state)).toEqual(['running', 'running', 'running'])
  for (const id of ids) expect(h.agents.get(`worker-${id}`)?.status).toBe('running')
  expect(h.deliveries.mock.calls.filter(([message]) => message.sessionId === recovering.sessionId && message.text.includes('A retained note'))).toHaveLength(1)
})

it('does not turn a surviving worker cancellation into a completed turn during throttled reload', async () => {
  const { run } = await restartable()
  const { ticket, sessionId } = await h.acceptedTicket(issue(47))
  await h.runtime.stop()
  // A hot reload can leave the Session active when the new executor attaches and cancels it.
  h.agents.get(sessionId)!.status = 'running'
  run.mockImplementation(() => { throw new Error(limited) })
  await h.openRuntime().ready
  await h.runtime.idle()
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(h.agents.get(sessionId)?.status).toBe('idle')
  expect(h.runtime.store.tickets.get(ticket.id)?.assignments.at(-1)?.report).toBeUndefined()
})

it('does not exhaust an uncertain PR verification budget over repeated throttled restarts', async () => {
  const sha = 'a'.repeat(40)
  const { restart, run } = await restartable(sha)
  const { ticket, sessionId } = await h.acceptedTicket(feishu('2', 'Check the repository'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Creating PR', pending_pull: sha })
  for (let i = 0; i < 3; i++) {
    await restart(true)
    expect(run.mock.calls).toEqual([[['api', 'user']]])
    expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)?.report?.state).toBe('progress')
  }
  await restart(false)
  expect(h.runtime.store.tickets.get(ticket.id)?.pullReceipts).toMatchObject([{ number: 42, sha }])
  expect(run.mock.calls.some(([args]) => args.includes('POST'))).toBe(false)
})

it('keeps a delivered GitHub candidate undecided when an accept arrives before verification', async () => {
  const { restart } = await restartable()
  const request = issue(44)
  h.runtime.receive(request)
  await h.runtime.idle()
  expect(h.candidates()).toContain(request.id)
  await restart(true)
  await expect(h.route(accept(request.id))).rejects.toThrow('Retry after GitHub verification')
  expect(h.runtime.store.triggers.disposition(request.id)?.decisionId).toBeUndefined()
  await restart(false)
  await expect(h.route(accept(request.id))).resolves.toMatchObject({ decision: 'accept' })
})

it('does not exhaust GitHub evaluation deadlines or deliver queued cards while verification is pending', async () => {
  const { restart } = await restartable()
  const delivered = issue(45), queued = issue(46)
  h.runtime.receive(delivered)
  await h.runtime.idle()
  h.runtime.effects.hold(['assessment'])
  h.runtime.receive(queued)
  await h.runtime.idle()
  expect(h.candidates()).toEqual([delivered.id])
  await restart(true)
  await h.runtime.pump()
  for (let i = 0; i < 3; i++) {
    vi.setSystemTime(Date.now() + 3600_000)
    await h.runtime.pump()
    await h.runtime.idle()
  }
  for (const { id } of [delivered, queued]) expect(h.runtime.store.triggers.disposition(id)?.decisionId).toBeUndefined()
  expect(h.candidates()).toEqual([])
  await restart(false)
  await h.runtime.pump()
  await h.runtime.idle()
  expect(h.candidates()).toContain(queued.id)
  await expect(h.route(accept(delivered.id))).resolves.toMatchObject({ decision: 'accept' })
})

it('continues local work while the running GitHub watcher is throttled, without accepting an unverifiable PR', async () => {
  const run = vi.fn((args: readonly string[]) => {
    if (args[1] === 'user') return '{"login":"agent-bot","id":7}'
    if (args[1] === 'repos/acme/widgets') return '{"name":"acme/widgets","push":true}'
    throw new CliError('gh: You have exceeded a secondary rate limit (HTTP 403)', 403)
  })
  h = await startRuntime(undefined, { run, config: { failuresBeforeError: 1 } })
  const controller = new AbortController()
  const watching = watchGithub(h.runtime.context(githubKind), controller.signal)
  try {
    await vi.waitFor(() => expect(h.runtime.health.github).toMatchObject({ state: 'error', detail: expect.stringContaining('secondary rate limit') }))
    const worker = await execute(await dispatch())
    await expect(h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'PR', pr_number: 12 })).rejects.toThrow('secondary rate limit')
    expect(run).toHaveBeenCalledWith(['api', 'repos/acme/widgets/pulls/12'])
    await expect(h.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'Local logs checked' })).resolves.toMatchObject({ reported: true })
  } finally {
    controller.abort()
    await watching
  }
})

it.each([
  ['user', 'gh: Bad credentials (HTTP 401)', 'agentCliSignedOut'],
  ['user', 'gh: Forbidden (HTTP 403)', 'agentCliSignedOut'],
  ['repos/acme/widgets', 'gh: Resource not accessible by integration (HTTP 403)', 'repositoryUnreadable'],
  ['repos/acme/widgets', '{"name":"acme/widgets","push":false}', 'repositoryReadOnly'],
] as const)('keeps startup closed when api %s returns %s', async (endpoint, answer, code) => {
  h = await startRuntime(undefined, { run(args) {
    if (args[1] !== endpoint) return '{"login":"agent-bot","id":7}'
    if (answer.startsWith('gh:')) throw new Error(answer)
    return answer
  } })
  expect(h.runtime.configured()).toBe(false)
  expect(h.runtime.setupProblem?.code).toBe(code)
  expect(() => h.runtime.setup.workerEnvironment).toThrow('unavailable')
})
