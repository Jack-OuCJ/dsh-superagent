/** Automatic inputs and restart recovery must respect the worker's handoff to a person. */
import { afterEach, expect, it, vi } from 'vitest'
import { ciTrigger, primaryGithubScope } from '../src/sources/github-trigger.ts'
import { observePull } from '../src/sources/github-pull.ts'
import { githubKind } from '../src/sources/github.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
afterEach(async () => { vi.useRealTimers(); await h.stop() })

const scope = primaryGithubScope('acme/widgets')
const pull = { number: 7, state: 'open', html_url: 'https://github.com/acme/widgets/pull/7', user: { login: 'agent-bot' },
  head: { sha: 'a'.repeat(40), ref: 'fix/regression', repo: { full_name: scope.repository } } }
let observedAssignment: string
const ci = (revision: number) => ({ ...ciTrigger(pull, revision, 'CI failed', scope), assignmentIds: [observedAssignment] })
const reply = () => feishu('2', '继续修复', { root_id: 'om_1', mentions: [] })
async function setup() {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  observedAssignment = ticket.assignments[0]!.id
  await observePull(h.runtime.context(githubKind), pull)
  h.deliveries.mockClear()
  return { id: ticket.id, sessionId, assignmentId: ticket.assignments[0]!.id,
    delivered: () => h.deliveries.mock.calls.filter(([call]) => call.sessionId === sessionId),
    detail: async () => (await h.api('GET', `tickets/${ticket.id}`)).body }
}

it('records CI without waking a worker awaiting a decision, then delivers a human reply and new CI', async () => {
  const { sessionId, delivered, detail } = await setup()
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Needs approval', human_action: 'Continue?' })
  h.runtime.receive(ci(1)); await h.runtime.idle()
  expect(delivered()).toEqual([])
  expect(await detail()).toMatchObject({ inputs: [{ triggerId: ci(1).id }], assignments: [{ questionHandoff: true }] })
  h.runtime.receive(reply()); await h.runtime.idle()
  h.runtime.receive(ci(2)); await h.runtime.idle()
  expect(h.relays(sessionId).map(input => input.trigger_id)).toEqual([reply().id, ci(2).id])
})

it('keeps a progress question on the same assignment across restart and still accepts an answer', async () => {
  const { sessionId, delivered, detail } = await setup()
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Needs approval', human_action: 'Continue?' })
  await h.restart(); await h.runtime.idle()
  expect(delivered()).toEqual([])
  expect(await detail()).toMatchObject({ assignments: [{ state: 'running', questionHandoff: true }] })
  h.runtime.receive(reply()); await h.runtime.idle()
  expect(h.relays(sessionId)).toEqual([expect.objectContaining({ trigger_id: reply().id })])
})

it('retains an actual reply queued during a pause, delivering it exactly once after restart and resume', async () => {
  const { id, sessionId, delivered, detail } = await setup()
  h.runtime.engine.report(id, { state: 'progress', summary: 'Decision', question: 'Continue?' })
  await h.runtime.settings.pause(true, 'panel')
  h.runtime.receive(ci(1)); h.runtime.receive(reply())
  await h.restart(); await h.runtime.idle()
  expect(delivered()).toEqual([])
  expect(await detail()).toMatchObject({ paused: true, assignments: [{ questionHandoff: true }], undelivered: 1 })
  await h.runtime.settings.pause(false, 'panel'); await h.runtime.pump(); await h.runtime.idle()
  expect(h.relays(sessionId)).toEqual([expect.objectContaining({ trigger_id: reply().id })])
})

it('retires a queued CI delivery and its late failure when a question supersedes it', async () => {
  const { id, assignmentId, delivered, detail } = await setup()
  await h.runtime.settings.pause(true, 'panel')
  h.runtime.receive(ci(1))
  h.runtime.engine.deliveryFailed(id, assignmentId, 'Session unavailable')
  h.runtime.engine.report(id, { state: 'waiting', summary: 'Needs approval', question: 'Continue?' })
  h.runtime.engine.deliveryFailed(id, assignmentId, 'Late failure')
  await h.runtime.settings.pause(false, 'panel'); await h.runtime.pump(); await h.runtime.idle()
  expect(delivered()).toEqual([])
  expect(await detail()).toMatchObject({ stage: 'person', action: 'answer', inputs: [{ triggerId: ci(1).id }] })
})

it('declines a status wake during a question and saves policy changes for the human follow-up', async () => {
  const { id, assignmentId, delivered, detail } = await setup()
  h.runtime.engine.report(id, { state: 'waiting', summary: 'Idle' })
  expect(h.runtime.engine.requestStatus(id)).toBe(true)
  h.runtime.engine.report(id, { state: 'waiting', summary: 'Decision', question: 'Continue?' })
  expect(h.runtime.engine.requestStatus(id)).toBe(false)
  const { policy } = h.runtime.store.settings()
  await h.runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, feishu: { ...policy.sources.feishu!, allowed: [] } } },
    h.runtime.store.blockRevision('policy'), 'panel')
  await h.runtime.idle()
  expect(delivered()).toEqual([])
  h.runtime.engine.deliveryFailed(id, assignmentId, 'Superseded status request')
  expect(await detail()).toMatchObject({ stage: 'person', action: 'answer', inputs: [{ kind: 'policy-changed' }, { kind: 'text' }], undelivered: 1 })
  h.runtime.receive(reply()); await h.runtime.idle()
  expect(delivered()).toHaveLength(2)
  expect(delivered().map(([call]) => call.text)).toEqual(expect.arrayContaining([
    expect.stringContaining(reply().id), expect.stringContaining('may no longer start work')]))
})

it('withdraws CI during Session resolution without delaying the next human follow-up', async () => {
  const { id, sessionId, delivered, detail } = await setup()
  const resolving = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  h.controller.resolveAgent.mockImplementation(async target => {
    if (target === sessionId) { resolving.resolve(); await resume.promise }
    return h.resolveDefault(target)
  })
  h.runtime.receive(ci(1))
  await resolving.promise
  h.runtime.engine.report(id, { state: 'progress', summary: 'Decision', question: 'Continue?' })
  resume.resolve(); await h.runtime.idle()
  expect(delivered()).toEqual([])
  expect(await detail()).toMatchObject({ stage: 'person', action: 'answer' })
  h.runtime.receive(reply()); await h.runtime.idle()
  expect(h.relays(sessionId)).toEqual([expect.objectContaining({ trigger_id: reply().id })])
})

it('does not let a late CI receipt clear a newer question', async () => {
  const { id, sessionId, detail } = await setup()
  h.deliveries.mockImplementation(({ sessionId: target }) => {
    if (target === sessionId) h.runtime.engine.report(id, { state: 'progress', summary: 'Decision', question: 'Continue?' })
  })
  h.runtime.receive(ci(1)); await h.runtime.idle()
  h.runtime.receive(ci(2)); await h.runtime.idle()
  expect(h.relays(sessionId).map(input => input.trigger_id)).toEqual([ci(1).id])
  expect(await detail()).toMatchObject({ assignments: [{ questionHandoff: true }] })
})

it('never reopens a withdrawn mandate on CI, a host restart or a later reply', async () => {
  const { id, delivered, detail } = await setup()
  h.runtime.engine.stopTicket(id)
  h.runtime.receive(ci(1)); await h.runtime.idle()
  expect(delivered()).toEqual([])
  await h.restart()
  h.runtime.receive(reply()); await h.runtime.idle()
  expect(delivered()).toEqual([])
  expect(await detail()).toMatchObject({ ended: { by: 'human', outcome: 'stopped' }, assignments: [{ state: 'ended' }], inputs: [] })
})

it.each(['handoff', 'blocked', 'failed'] as const)('keeps %s despite context, notes, CI and a restart, until a person replies', async state => {
  const { id, sessionId, delivered, detail } = await setup()
  h.runtime.engine.followForContext(id, { source: 'feishu', id: 'oc_team:om_9' })
  // A delivery just before the report may share its timestamp; it is not evidence of a follow-up.
  vi.useFakeTimers({ toFake: ['Date'] })
  h.runtime.receive(ci(1)); await h.runtime.idle()
  expect(h.relays(sessionId)).toHaveLength(1)
  h.deliveries.mockClear()
  h.runtime.engine.report(id, { state, summary: 'Waiting for a decision' })
  vi.setSystemTime(Date.now() + 100)
  h.runtime.receive(feishu('10', '另一个问题', { root_id: 'om_9', mentions: [] }))
  h.runtime.engine.note(id, 'Review bot left a note')
  h.runtime.receive(ci(2)); await h.runtime.idle()
  expect(delivered()).toEqual([])
  await h.restart(); await h.runtime.idle()
  expect(delivered()).toEqual([])
  expect(await detail()).toMatchObject({ stage: 'person', action: state, assignments: [{ state: 'running' }] })
  h.runtime.receive(reply()); await h.runtime.idle()
  expect(h.relays(sessionId)).toEqual([expect.objectContaining({ trigger_id: reply().id })])
})
