import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { KV } from '../src/kv.ts'
import { deferred, waitUntil } from './fixtures/async.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
const guards = new Set<(id: SessionId) => boolean>()
const protectedSession = (id: string) => [...guards].some(guard => guard(SessionId(id)))

beforeEach(async () => {
  h = await startRuntime() // Old hosts have no permanent deletion API.
  Object.assign(h.ctx.workspaceRegistry, {
    registerSessionDeletionGuard(guard: (id: SessionId) => boolean) {
      guards.add(guard)
      return () => { guards.delete(guard) }
    },
  })
  await h.restart()
})
afterEach(async () => { await h.stop(); guards.clear() })

it('protects only the bound main Session and follows adoption, cold restart and shutdown', async () => {
  const previous = h.runtime.masterId
  expect(protectedSession(previous)).toBe(true)
  expect(protectedSession('orchestrator-unrelated')).toBe(false)
  await h.controller.create({ sessionId: 'personal' })
  expect(protectedSession('personal')).toBe(false)
  await h.runtime.rebindMaster('personal', previous)
  expect(protectedSession(previous)).toBe(false)
  expect(protectedSession('personal')).toBe(true)
  await h.restart()
  expect(h.agents.has('personal')).toBe(false)
  expect(protectedSession('personal')).toBe(true)
  expect(protectedSession(previous)).toBe(false)
  await h.runtime.stop()
  expect(guards.size).toBe(0)
})

it('hands recoverable bindings to the registry before shutdown and reclaims them on restart', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  const root = `dsh-superagent-delegation-${sessionId}`
  const offline = new Map<string, readonly string[]>()
  Object.assign(h.ctx.workspaceRegistry, {
    async setSessionDeletionProtection(owner: string, ids: readonly string[]) { offline.set(owner, ids) },
  })
  await h.restart()
  const master = h.runtime.masterId
  const stopped = h.runtime.stop()
  expect([...offline.values()].flat()).toContain(master)
  await stopped
  expect(guards.size).toBe(0)
  expect([...offline.values()].flat().sort()).toEqual([master, sessionId, root].sort())
  await h.restart()
  expect([...offline.values()].flat()).toEqual([])
  expect(protectedSession(sessionId)).toBe(true)
})

it('refuses cold recovery when the previous binding is already admitted for deletion', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  Object.assign(h.ctx.workspaceRegistry, { isSessionDeleting: (id: string) => id === `dsh-superagent-delegation-${sessionId}` })
  await expect(h.restart()).rejects.toThrow(/deletion/)
  expect(h.agents.size).toBe(0)
  Object.assign(h.ctx.workspaceRegistry, { isSessionDeleting: () => false })
  await h.restart()
  expect(protectedSession(sessionId)).toBe(true)
})

it('excludes deletion and adoption in either order and releases the target on failed adoption', async () => {
  const previous = h.runtime.masterId
  await h.controller.create({ sessionId: 'personal' })
  const gate = deferred()
  h.controller.resolveAgent.mockImplementationOnce(async id => { await gate.promise; return h.resolveDefault(id) })
  const attempt = h.runtime.rebindMaster('personal', previous)
  try {
    expect(protectedSession(previous)).toBe(true)
    expect(protectedSession('personal')).toBe(true)
  } finally {
    h.agents.get('personal')!.status = 'running'
    gate.resolve()
    await expect(attempt).rejects.toMatchObject({ status: 409 })
  }
  expect(protectedSession('personal')).toBe(false)
  h.agents.get('personal')!.status = 'idle'
  Object.assign(h.ctx.workspaceRegistry, { isSessionDeleting: (id: string) => id === 'personal' })
  h.controller.resolveAgent.mockClear()
  await expect(h.runtime.rebindMaster('personal', previous)).rejects.toMatchObject({ status: 409 })
  expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  expect(protectedSession(previous)).toBe(true)
  expect(protectedSession('personal')).toBe(false)
})

it('keeps a resumable Worker and delegation root protected across handoff and cold recovery', async () => {
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  const root = `dsh-superagent-delegation-${sessionId}`
  expect(protectedSession('worker-other')).toBe(false)
  expect(protectedSession('dsh-superagent-delegation-worker-other')).toBe(false)
  expect(protectedSession(`${sessionId}-side`)).toBe(false)
  expect(protectedSession(sessionId)).toBe(true)
  expect(protectedSession(root)).toBe(true)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done locally' })
  await h.restart()
  expect(h.agents.has(sessionId)).toBe(false)
  h.controller.resolveAgent.mockClear()
  expect(protectedSession(sessionId)).toBe(true)
  expect(protectedSession(root)).toBe(true)
  expect(h.controller.resolveAgent).not.toHaveBeenCalled()
  h.runtime.receive(feishu('2', '补充说明', { root_id: 'om_1', mentions: [] }))
  await h.runtime.idle()
  expect(h.deliveries).toHaveBeenCalledWith(expect.objectContaining({ sessionId, mode: 'queue' }))
})

it('releases a permanently stopped ticket only after its pending work drains', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  h.runtime.engine.stopTicket(ticket.id)
  expect(protectedSession(sessionId)).toBe(true)
  await waitUntil(() => !h.runtime.executor.cleanupBusy(ticket.id))
  expect(protectedSession(sessionId)).toBe(false)
  expect(protectedSession(`dsh-superagent-delegation-${sessionId}`)).toBe(false)
  await h.restart()
  h.runtime.receive(feishu('2', '补充说明', { root_id: 'om_1', mentions: [] }))
  await h.runtime.idle()
  expect(h.agents.has(sessionId)).toBe(false)
  expect(protectedSession(sessionId)).toBe(false)
})

it('protects a queued Worker before its first launch, not host-only or unbound ticket records', async () => {
  const { store } = h.runtime
  const settings = store.settings()
  store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
  await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  const { ticket, sessionId } = await h.acceptedTicket(feishu('2', '@bot 修复另一项'))
  expect(h.agents.has(sessionId)).toBe(false)
  expect(protectedSession(sessionId)).toBe(true)
  expect(protectedSession(`dsh-superagent-delegation-${sessionId}`)).toBe(true)
  store.tickets.save({ ...ticket, releaseId: 'host-only', execution: undefined })
  expect(protectedSession(sessionId)).toBe(false)
  store.tickets.save({ ...ticket, execution: undefined })
  expect(protectedSession(`dsh-superagent-delegation-${sessionId}`)).toBe(false)
})

it('does not mistake archival, stale markers or unfinished cleanup for durable removal', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修复回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'done locally' })
  h.agents.get(sessionId)!.status = 'idle'
  await h.runtime.idle()
  const { store, executor } = h.runtime
  const ended = store.tickets.get(ticket.id)!.ended!.at
  store.set(KV.cleanup.archived(ticket.id), ended)
  store.set(KV.cleanup.removed(ticket.id), 'previous')
  store.set(KV.cleanup.cleared(ticket.id), 'previous')
  expect(protectedSession(sessionId)).toBe(true)
  store.set(KV.cleanup.removed(ticket.id), ended)
  expect(protectedSession(sessionId)).toBe(true)
  const release = executor.tryCleanup(ticket.id)!
  store.set(KV.cleanup.cleared(ticket.id), ended)
  expect(protectedSession(sessionId)).toBe(true)
  release()
  expect(protectedSession(sessionId)).toBe(false)
  await h.restart()
  h.runtime.receive(feishu('2', '补充说明', { root_id: 'om_1', mentions: [] }))
  await h.runtime.idle()
  expect(h.agents.has(sessionId)).toBe(false)
  expect(protectedSession(sessionId)).toBe(false)
})
