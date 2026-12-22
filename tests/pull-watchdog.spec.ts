import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { observePull } from '../src/sources/github-pull.ts'
import { githubKind } from '../src/sources/github.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const repository = 'acme/widgets', branch = 'fix/regression', sha = 'a'.repeat(40)
const progress = { state: 'progress', summary: 'Creating the PR', pending_pull: sha }
const pull = (number: number) => ({ number, user: { login: 'agent-bot' }, state: 'open',
  html_url: `https://github.com/${repository}/pull/${number}`, head: { ref: branch, sha, repo: { full_name: repository } } })
let h: Host
let session: string, id: string
const report = (args: object) => h.runTool(session, 'orchestrator_report', args)
const current = () => h.runtime.store.tickets.get(id)!

const list = `repos/${repository}/pulls?state=open&head=acme%3Afix%2Fregression&per_page=100`
let lookup: () => string | Promise<string>
let requests: string[][]
beforeEach(async () => {
  requests = []
  lookup = () => JSON.stringify([[pull(42)]])
  h = await startRuntime(undefined, { run: args => {
    if (args[0] === 'api' && args[1] === 'user') return '{"login":"agent-bot","id":7}'
    if (args[0] === 'api' && args[1] === `repos/${repository}` && args.includes('--jq')) return JSON.stringify({ name: repository, push: true })
    requests.push([...args])
    if (args[0] === 'api' && args[1] === list) return lookup()
    if (args[0] === 'api' && args[1] === `repos/${repository}/pulls/42`) return JSON.stringify(pull(42))
    if (args[0] === 'api' && args[1] === `repos/${repository}/pulls/43`) return JSON.stringify({ ...pull(43), head: { ...pull(43).head, sha: 'b'.repeat(40) } })
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  } })
  const accepted = await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  session = accepted.sessionId
  id = accepted.ticket.id
})
afterEach(async () => { vi.useRealTimers(); await h.stop() })

it('records one PR intent before creation and refuses manual replay or replacement while uncertain', async () => {
  const pending = { repository, branch, sha, assignment: current().assignments.at(-1)!.id, revision: 0 }
  expect(await report(progress)).toMatchObject({ reported: true, pending_pull: pending })
  await expect(report(progress)).rejects.toMatchObject({ code: 'notAdmissible', message: expect.stringMatching(/pending/i) })
  await expect(report({ ...progress, pending_pull: 'b'.repeat(40) })).rejects.toThrow(/pending|unverified/i)
  await expect(report({ state: 'ready', summary: 'Done' })).rejects.toThrow(/pending/i)
  expect(current().pendingPull).toMatchObject(pending)
})

const confirm = (pr_number: number) => report({ state: 'progress', summary: 'PR created', pr_number })
it('requires the registered commit even after manual retry, and refuses to re-register a verified creation', async () => {
  await report(progress)
  const read = () => h.runTool(session, 'orchestrator_read', { resource: `ticket/${id}` })
  expect((await read()).pending_pull).toEqual({ repository, branch, sha })
  const assignment = current().pendingPull!.assignment
  await report({ state: 'failed', summary: 'No response' })
  h.runtime.engine.retryTicket(id)
  await h.runtime.idle()
  expect(current().assignments.at(-1)!.id).not.toBe(assignment)
  await expect(confirm(43)).rejects.toThrow(/pending/i)
  expect(current().follows).toBeUndefined()
  await confirm(42)
  await confirm(42)
  expect(await read()).not.toHaveProperty('pending_pull')
  expect(current().pendingPull).toBeUndefined()
  expect(current().pullReceipts).toMatchObject([{ number: 42, assignment, sha }])
  await expect(report(progress)).rejects.toThrow(/already verified/i)
})

it('does not let a concurrent poll pick one of two matching PRs before the full lookup', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  await report(progress)
  lookup = () => JSON.stringify([[pull(42)], [pull(43)]])
  await observePull(h.runtime.context(githubKind), pull(42))
  await restart()
  expect(requests).toEqual([['api', list, '--paginate', '--slurp']])
  expect(current().follows).toBeUndefined()
  expect(current().pullReceipts).toBeUndefined()
  expect(current().pendingPull).toMatchObject({ sha })
  expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === session)).toHaveLength(0)
})

it('rechecks the mandate after a remote lookup races with revocation', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  await report(progress)
  lookup = async () => {
    const { policy } = h.runtime.store.settings()
    await h.runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, feishu: { ...policy.sources.feishu!, allowed: [] } } },
      h.runtime.store.blockRevision('policy'), 'panel')
    return JSON.stringify([[pull(42)]])
  }
  await restart()
  expect(requests).toEqual([['api', list, '--paginate', '--slurp']])
  expect(current().inputs.some(input => input.kind === 'policy-changed')).toBe(true)
  expect(current().follows).toBeUndefined()
  expect(current().pendingPull).toMatchObject({ sha })
})

it.each([
  ['empty', [[]]], ['malformed second page', [[pull(42)], [{}]]],
  ['foreign identity', [[{ ...pull(42), user: { login: 'alice' } },
    { ...pull(43), head: { ...pull(43).head, repo: { full_name: 'alice/fork' } } }]]],
  ['transport error', null],
] as const)('keeps an uncertain create read-only on %s', async (_reason, pages) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  await report(progress)
  lookup = () => { if (!pages) throw new Error('network disconnected'); return JSON.stringify(pages) }
  await restart()
  expect(requests).toEqual([['api', list, '--paginate', '--slurp']])
  expect(current().pendingPull).toMatchObject({ sha })
  expect(current().pullReceipts).toBeUndefined()
  expect(h.agents.has(session)).toBe(false)
})

async function restart() {
  await h.restart()
  await h.runtime.idle()
  vi.setSystemTime(Date.now() + 6_000)
  await h.runtime.pump()
  await h.runtime.idle()
}

it('still recognizes the same creation after an unrelated progress checkpoint', async () => {
  await report(progress)
  await report({ state: 'progress', summary: 'checking result', acceptance: {
    checkpoint: { summary: 'checks passed', verifiedAt: new Date().toISOString() } } })
  await confirm(42)
  expect(current().pullReceipts).toMatchObject([{ number: 42, sha }])
})

it('after losing a successful create response, reopens SQLite and binds exactly once across repeated restarts', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  await report(progress)
  await restart()
  expect(current().pullReceipts).toMatchObject([{ repository, branch, sha, number: 42, thread: 'github:42' }])
  expect(current().pendingPull).toBeUndefined()
  // A recovered receipt supplies a fresh read, not an explicit Worker development report.
  const meta = h.runtime.store.threads.get('github:42')!.meta
  expect(meta).toMatchObject({ headSha: sha, verifiedPull: { head_sha: sha, state: 'open' } })
  expect(meta.developmentHead).toBeUndefined()
  await restart()
  expect(current().pullReceipts).toHaveLength(1)
  expect(requests).toEqual([['api', list, '--paginate', '--slurp']])
  expect((await h.api('GET', `tickets/${id}`)).body.threads).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'github:42' })]))
})
