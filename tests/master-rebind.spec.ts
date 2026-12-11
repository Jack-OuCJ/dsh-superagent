/** Live master handoff without touching worker execution or Feishu state. */
import { agentEvents, type Agent, type PreStepDecision } from '@deepseek-ai/dsh-agent'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { isMasterCommand } from '../src/app/master-command.ts'
import { KV } from '../src/kv.ts'
import { runningAssignment } from '../src/core/index.ts'
import { deferred, waitUntil } from './fixtures/async.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const phrase = '我要把当前 session 作为主 session。'
const input = (text = phrase, source = { kind: 'user', rpcId: 'owner-submit' } as UserMessage['source']): UserMessage => ({
  id: MessageId('master-command'), role: 'user', content: [{ type: 'text', text }], source,
})

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

function emptyOldInbox() {
  const old = h.agents.get(h.runtime.masterId)!
  old.inbox.nextTurn.length = 0
  old.inbox.nextStep.length = 0
  old.status = 'idle'
  return old
}

it('matches only a stand-alone, owner-authored command', () => {
  expect(isMasterCommand(input())).toBe(true)
  expect(isMasterCommand(input('请把当前会话设为 SuperAgent 主 Session'))).toBe(true)
  expect(isMasterCommand(input('/superagent-master'))).toBe(true)
  expect(isMasterCommand(input(`“${phrase}”`))).toBe(false)
  expect(isMasterCommand(input(`${phrase}\n这是引用`))).toBe(false)
  expect(isMasterCommand(input(phrase, { kind: 'user' }))).toBe(false)
  expect(isMasterCommand(input(phrase, { kind: 'dsh-superagent', form: 'relay' }))).toBe(false)
  expect(isMasterCommand(input(phrase, { kind: 'user', rpcId: 'guest', principal: { kind: 'guest' } } as UserMessage['source']))).toBe(false)
})

it('makes the authoring Session the new master without restarting or canceling an active Feishu worker', async () => {
  const accepted = await h.acceptedTicket(feishu('1', '@bot 修一个回归'))
  const original = h.runtime.masterId
  const originalAgent = emptyOldInbox()
  const oldNotice = input('an informational notice', { kind: 'dsh-superagent', form: 'notice', summary: 'old' })
  originalAgent.inbox.nextStep.push(oldNotice)
  const retiredTool = h.tools.get(original)!.get('orchestrator_route')!
  const worker = h.agents.get(accepted.sessionId)!
  const assignment = runningAssignment(h.runtime.store.tickets.get(accepted.ticket.id)!)
  expect(assignment).toBeDefined()
  const settings = h.runtime.store.settings()
  const feishuSource = h.runtime.sources.instance('feishu')
  await h.controller.create({ sessionId: 'personal', agentPreset: 'standard' })
  const target = h.agents.get('personal')!
  target.status = 'running' // DSH has claimed this command in the target's own turn.
  const next = async (): Promise<PreStepDecision> => { throw new Error('The owner command must not reach the model') }
  const dispatch = agentEvents(h.ctx, target as unknown as Agent)
  const signal = new AbortController().signal
  const message = input()
  const payload = { messages: [message], turn: 1, step: 1, signal, modelSelection: {} } as never
  expect(await dispatch.waterfall('agent/pre-step', payload, next)).toEqual({ kind: 'reject' })
  expect((target as unknown as Agent).session.append).toHaveBeenCalledWith('user/message',
    expect.objectContaining({ source: expect.objectContaining({ summary: expect.stringContaining('已将当前会话设为') }) }), { surfaceOp: 'append' })
  h.runtime.sessions.relay('queued-for-control', '{"held":true}')
  await h.runtime.effects.idle('relay')
  expect(h.relays('personal')).toEqual([])
  target.status = 'idle'
  await Promise.resolve()
  await h.runtime.effects.idle('relay')
  expect(h.relays('personal')).toEqual([{ held: true }])
  expect(h.runtime.masterId).toBe('personal')
  expect(h.runtime.store.get(KV.runtime.masterId)).toBe('personal')
  expect(h.runtime.store.get(KV.runtime.masterAdopted)).toBe(true)
  expect(await h.api('GET', 'state')).toMatchObject({ status: 200, body: { masterId: 'personal' } })
  expect(h.runtime.store.settings()).toEqual(settings)
  expect(h.runtime.sources.instance('feishu')).toEqual(feishuSource)
  expect(h.tools.get('personal')!.has('orchestrator_route')).toBe(true)
  expect(h.tools.get(original)!.has('orchestrator_route')).toBe(false)
  await expect(async () => retiredTool.execute({}, { signal })).rejects.toThrow('not the active SuperAgent main Session')
  expect(h.controller.rename.mock.calls.some(([request]) => request.sessionId === 'personal')).toBe(false)
  expect(worker.cancel).not.toHaveBeenCalled()
  expect(originalAgent.cancel).not.toHaveBeenCalled()
  expect(originalAgent.inbox.nextStep).toEqual([oldNotice])
  expect(runningAssignment(h.runtime.store.tickets.get(accepted.ticket.id)!)).toEqual(assignment)

  h.deliveries.mockClear()
  const followup = feishu('2', '补充说明', { root_id: 'om_1', mentions: [] })
  const fresh = feishu('3', '@bot 看另一个问题')
  h.runtime.receive(followup); h.runtime.receive(fresh)
  h.runtime.sessions.notify('rebind-test', { active: true }, 'rebind test')
  await h.runtime.idle()
  expect(h.candidates()).toContain(fresh.id)
  expect(h.relays(accepted.sessionId)).toEqual(expect.arrayContaining([expect.objectContaining({ trigger_id: followup.id })]))
  expect(h.relays(original)).toEqual([])
  expect(target.inject).toHaveBeenCalledWith(expect.objectContaining({ source: expect.objectContaining({ summary: 'rebind test' }) }))
  expect(worker.cancel).not.toHaveBeenCalled()
})

it('leaves the old master and the pending candidate intact when they are not safe to detach', async () => {
  const trigger = feishu('1', '@bot 等待研判')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  const previous = h.runtime.masterId
  emptyOldInbox()
  await h.controller.create({ sessionId: 'personal' })
  const body = { sessionId: 'personal', expectedMasterId: previous }
  expect(await h.api('PUT', 'main-session', body)).toMatchObject({ status: 409, body: { error: expect.stringContaining('研判') } })
  expect(h.runtime.masterId).toBe(previous)
  expect(h.candidates()).toContain(trigger.id)
  expect(h.tools.get('personal')!.size).toBe(0)
  await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'test' })
  expect(await h.api('PUT', 'main-session', body)).toMatchObject({ status: 200, body: { masterId: 'personal' } })
  expect(await h.api('PUT', 'main-session', body)).toMatchObject({ status: 409 })
})

it('serializes competing switches and releases a queued relay to the winning Session', async () => {
  const previous = h.runtime.masterId
  await h.controller.create({ sessionId: 'personal' })
  const gate = deferred()
  let held = false
  h.controller.resolveAgent.mockImplementation(async id => {
    if (id === 'personal' && !held) { held = true; await gate.promise }
    return h.resolveDefault(id)
  })
  const switching = h.runtime.rebindMaster('personal', previous)
  await waitUntil(() => held)
  h.runtime.sessions.relay('during-switch', '{"queued":"during switch"}')
  await h.runtime.effects.idle('relay')
  expect(h.relays(previous)).toEqual([])
  await expect(h.runtime.rebindMaster('competing', previous)).rejects.toMatchObject({ status: 409 })
  gate.resolve()
  await expect(switching).resolves.toEqual({ masterId: 'personal', previousMasterId: previous, changed: true })
  await h.runtime.effects.idle('relay')
  expect(h.relays('personal')).toEqual([{ queued: 'during switch' }])
  expect(h.relays(previous)).toEqual([])
})

it('refuses an unknown Session and an Executor Session', async () => {
  const previous = h.runtime.masterId
  expect(await h.api('PUT', 'main-session', { sessionId: 'missing', expectedMasterId: previous })).toMatchObject({ status: 404 })
  const accepted = await h.acceptedTicket(feishu('1', '@bot 修一个回归'))
  expect(await h.api('PUT', 'main-session', { sessionId: accepted.sessionId, expectedMasterId: previous })).toMatchObject({ status: 400 })
  expect(h.runtime.masterId).toBe(previous)
})
