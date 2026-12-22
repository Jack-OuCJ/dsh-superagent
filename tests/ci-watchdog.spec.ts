import { afterEach, beforeEach, expect, it } from 'vitest'
import { observePull } from '../src/sources/github-pull.ts'
import { ciTrigger } from '../src/sources/github-trigger.ts'
import { githubKind, pollTicketPulls } from '../src/sources/github.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const repository = 'acme/widgets'
const pull = (sha: string) => ({ number: 7, state: 'open', user: { login: 'agent-bot' },
  html_url: `https://github.com/${repository}/pull/7`, head: { sha, ref: 'fix/regression', repo: { full_name: repository } } })
let h: Host, session: string, id: string, head: string, checks: () => Promise<void>, readingPull: () => Promise<void>
const poll = () => pollTicketPulls(h.runtime.context(githubKind))
const detail = async () => (await h.api('GET', `tickets/${id}`)).body
beforeEach(async () => {
  head = 'a'.repeat(40)
  let conclusion = 'success'
  checks = readingPull = async () => {}
  h = await startRuntime(undefined, { run: async args => {
    const path = args[1]
    if (path === 'user') return '{"login":"agent-bot","id":7}'
    if (path === `repos/${repository}` && args.includes('--jq')) return JSON.stringify({ name: repository, push: true })
    if (path === `repos/${repository}/pulls/7`) {
      const result = pull(head)
      await readingPull()
      return JSON.stringify(result)
    }
    if (path?.endsWith('/check-runs?per_page=100')) {
      await checks()
      return JSON.stringify([{ check_runs: [{ name: 'test', status: 'completed', conclusion }] }])
    }
    if (path?.endsWith('/statuses?per_page=100')) return '[[]]'
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  } })
  const accepted = await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  session = accepted.sessionId
  id = accepted.ticket.id
  h.runtime.engine.bindThread(id, { source: 'github', id: '7' }, true)
  h.deliveries.mockClear()
  await poll(); await h.runtime.idle()
  expect(h.relays(session)).toEqual([])
  conclusion = 'failure'
})
afterEach(async () => { await h.stop() })

it.each(['pull', 'checks'])('ignores a late %s read for a superseded PR head, then delivers the current transition once', async phase => {
  const advance = async () => {
    head = 'b'.repeat(40)
    await observePull(h.runtime.context(githubKind), pull(head))
  }
  if (phase === 'pull') readingPull = advance
  else checks = advance
  await poll(); await h.runtime.idle()
  expect(h.relays(session)).toEqual([])
  expect(await detail()).toMatchObject({ inputs: [], undelivered: 0 })
  checks = readingPull = async () => {}
  await poll(); await poll(); await h.runtime.idle()
  expect(h.relays(session)).toHaveLength(1)
  expect(h.relays(session)[0]).toMatchObject({ text: expect.stringContaining('bbbbbbb') })
})

it('never treats an unversioned legacy PR CI as a current event before the next poll', async () => {
  h.runtime.engine.bindThread(id, { source: 'github', id: '8' }, true)
  h.runtime.receive(ciTrigger({ number: 8, html_url: `https://github.com/${repository}/pull/8`, user: { login: 'agent-bot' } }, 1, 'CI failed'))
  await h.runtime.idle()
  expect(h.relays(session)).toEqual([])
  expect(await detail()).toMatchObject({ undelivered: 0 })
})

it('withdraws queued CI if the PR advances while the Worker Session resolves', async () => {
  const resolving = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  h.controller.resolveAgent.mockImplementation(async target => {
    if (target === session) { resolving.resolve(); await resume.promise }
    return h.resolveDefault(target)
  })
  await poll()
  await resolving.promise
  head = 'c'.repeat(40)
  await observePull(h.runtime.context(githubKind), pull(head))
  resume.resolve(); await h.runtime.idle()
  expect(h.relays(session)).toEqual([])
  const record = await detail()
  expect(record).toMatchObject({ inputs: [{ kind: 'trigger' }], undelivered: 0 })
  expect(record.inputs).not.toEqual([expect.objectContaining({ deliveredTo: expect.any(String) })])
  await poll(); await h.runtime.idle()
  expect(h.relays(session)).toEqual([expect.objectContaining({ text: expect.stringContaining('ccccccc') })])
})

it('does not retarget in-flight checks to a retried Assignment at the same SHA', async () => {
  checks = async () => {
    h.runtime.engine.report(id, { state: 'failed', summary: 'Try another assignment' })
    h.runtime.engine.retryTicket(id)
    await h.runtime.idle()
    h.deliveries.mockClear()
  }
  await poll(); await h.runtime.idle()
  expect(h.relays(session)).toEqual([])
  expect(await detail()).toMatchObject({ inputs: [], undelivered: 0, assignments: [{ state: 'ended' }, { state: 'running' }] })
})

it('does not redeliver a previous Assignment’s unread CI after retry at the same head', async () => {
  await poll(); await h.runtime.idle()
  expect(h.relays(session)).toHaveLength(1)
  const trigger = h.relays(session)[0]!.trigger_id
  expect(await detail()).toMatchObject({ inputs: [{ triggerId: trigger, readAt: null }] })
  h.runtime.engine.report(id, { state: 'failed', summary: 'Retry before the next step' })
  h.runtime.engine.retryTicket(id)
  await h.runtime.idle()
  expect(h.relays(session).filter(message => message.trigger_id === trigger)).toHaveLength(1)
  expect(await detail()).toMatchObject({ undelivered: 0, assignments: [{ state: 'ended' }, { state: 'running' }] })
})
