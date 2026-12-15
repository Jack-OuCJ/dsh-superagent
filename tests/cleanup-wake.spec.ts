import { existsSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { Commands } from '../src/infra/commands.ts'
import { deferred, waitUntil } from './fixtures/async.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

const followup = () => feishu('2', '还需调整', { root_id: 'om_1' })
async function endedTicket() {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'not reproduced' })
  h.agents.get(sessionId)!.status = 'idle'
  await h.runtime.idle()
  h.deliveries.mockClear()
  return { ticket: h.runtime.store.tickets.get(ticket.id)!, sessionId }
}

it('holds follow-ups during cleanup, then resumes an intact workspace once', async () => {
  const { ticket, sessionId } = await endedTicket()
  const { executor, store } = h.runtime
  const release = executor.tryCleanup(ticket.id)!
  expect(executor.isCleaning(ticket.id)).toBe(true)
  expect(executor.cleanupBusy(ticket.id)).toBe(false)
  expect(executor.tryCleanup(ticket.id)).toBeUndefined()
  h.runtime.receive(followup())
  await h.runtime.pump()
  expect(store.tickets.get(ticket.id)).toMatchObject({ ended: ticket.ended, undelivered: [expect.any(String)] })
  expect(h.relays(sessionId)).toEqual([])
  release(); release()
  await h.runtime.idle()
  expect(executor.isCleaning(ticket.id)).toBe(false)
  expect(store.tickets.get(ticket.id)!.ended).toBeUndefined()
  expect(store.tickets.get(ticket.id)!.assignments).toHaveLength(2)
  expect(h.deliveries.mock.calls.filter(([call]) => call.sessionId === sessionId && call.text.includes('还需调整'))).toHaveLength(1)
  expect(executor.tryCleanup(ticket.id)).toBeUndefined()
})

it('retains the message and directs the person to a new ticket once after partial removal', async () => {
  const { ticket, sessionId } = await endedTicket()
  const { executor, store } = h.runtime
  const release = executor.tryCleanup(ticket.id)!
  h.runtime.receive(followup())
  store.set(KV.cleanup.removed(ticket.id), ticket.ended!.at)
  release()
  await h.runtime.pump()
  h.runtime.receive(followup())
  await h.runtime.idle()
  expect(store.tickets.get(ticket.id)).toMatchObject({ ended: ticket.ended, undelivered: [], assignments: ticket.assignments,
    inputs: [expect.objectContaining({ triggerId: followup().id })] })
  expect(h.relays(sessionId)).toEqual([])
  expect(vi.mocked(Commands.prototype.lark).mock.calls.filter(args => JSON.stringify(args).includes('另开工单'))).toHaveLength(1)
})

it('does not prepare a missing legacy workspace when a human follows up after restart', async () => {
  const { ticket, sessionId } = await endedTicket()
  const missing = `${h.directory}/20261211/legacy`
  h.runtime.store.tickets.save({ ...ticket, execution: { ...ticket.execution!, directory: missing } })
  await h.restart()
  h.runtime.receive(followup())
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)).toMatchObject({ ended: ticket.ended, assignments: ticket.assignments })
  expect(h.agents.has(sessionId)).toBe(false)
  expect(existsSync(missing)).toBe(false)
})

it('refuses cleanup while a launch is still preparing a ticket that just ended', async () => {
  const { store, executor, engine } = h.runtime
  const settings = store.settings()
  store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'make worktree' } })
  const gate = deferred()
  h.hooks.prepare = gate.promise
  const request = feishu('1', '@bot 修复回归')
  h.runtime.receive(request)
  await h.runtime.idle()
  await h.route({ kind: 'accept', trigger_id: request.id, title: 'fix', session_title: 'fix', branch: 'fix/regression',
    worktree_name: 'fix-one', acknowledgement: '收到。' })
  await waitUntil(() => h.subprocess.spawn.mock.calls.some(([spec]) => spec.argv[0] === 'sh'))
  const { id } = store.tickets.list()[0]!
  try {
    engine.stopTicket(id)
    await new Promise(resolve => setImmediate(resolve))
    expect(executor.tryCleanup(id)).toBeUndefined()
  } finally { gate.resolve(); await h.runtime.idle() }
  expect(executor.cleanupBusy(id)).toBe(false)
})

it('preserves pending input through an interrupted removal and notifies the main Session without a reply channel', async () => {
  const { ticket, sessionId } = await endedTicket()
  const { channel: _channel, ...request } = followup()
  expect(h.runtime.executor.tryCleanup(ticket.id)).toBeDefined()
  h.runtime.store.set(KV.cleanup.removed(ticket.id), ticket.ended!.at)
  h.runtime.receive(request)
  await h.restart()
  await h.runtime.pump()
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)).toMatchObject({ ended: ticket.ended, assignments: ticket.assignments,
    undelivered: [], inputs: [expect.objectContaining({ triggerId: request.id })] })
  expect(h.agents.has(sessionId)).toBe(false)
  expect(h.relays(h.runtime.masterId)).toContainEqual(expect.objectContaining({ trigger_id: request.id, text: expect.stringContaining('另开工单') }))
})
