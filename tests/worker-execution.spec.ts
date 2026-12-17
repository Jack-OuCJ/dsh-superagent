import type { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WORKER_PRESET } from '../src/app/sessions.ts'
import { workerGitConfig } from '../src/infra/environment.ts'
import { delegationSessionId } from '../src/delegation-id.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let host: Host
beforeEach(async () => { host = await startRuntime() })
afterEach(async () => { await host.stop() })

async function create(id: string, header: { parentSession?: string; origin?: string; cwd?: string } = {}) {
  await host.controller.create({ sessionId: id, agentPreset: WORKER_PRESET })
  const agent = host.ctx.agents.get(id as SessionId)!
  Object.assign(agent.session.header, header)
  await host.ctx.serial('agent/created', { agent, source: 'resume' })
  return agent
}

it('isolates the registered Worker, not its preset, workspace, dispatcher or orchestrator', async () => {
  const { ticket, sessionId } = await host.acceptedTicket(feishu('1', '@bot 修复回归'))
  const worker = host.agents.get(sessionId)!
  const dispatcher = await create('worker-unregistered', { cwd: ticket.execution!.directory })
  const ordinaryChild = await create('personal', { parentSession: dispatcher.id, origin: 'subagent', cwd: ticket.execution!.directory })
  const { executionEnv } = host.shellEnv
  for (const ordinary of [undefined, host.agents.get(host.runtime.masterId), dispatcher, ordinaryChild]) {
    expect(executionEnv(ordinary, 'local')).toBeUndefined()
    expect(executionEnv(ordinary, 'remote')).toBeUndefined()
  }
  expect(executionEnv(worker, 'local')?.GIT_CONFIG_GLOBAL).toBe(workerGitConfig(host.directory))
  expect(() => executionEnv(worker, 'remote')).toThrow()
  host.runtime.engine.stopTicket(ticket.id)
  expect(() => executionEnv(worker, 'local')).toThrow()
})

it('carries the Worker policy through its delegation side Agent and nested local children, not unrelated side chats', async () => {
  const { ticket, sessionId } = await host.acceptedTicket(feishu('1', '@bot 修复回归'))
  const cwd = ticket.execution!.directory
  const side = await create(delegationSessionId(sessionId), { origin: 'side', parentSession: sessionId, cwd })
  const legacy = await create('legacy', { origin: 'subagent', parentSession: sessionId, cwd })
  const child = await create('child', { origin: 'subagent', parentSession: side.id, cwd })
  const nested = await create('nested', { origin: 'subagent', parentSession: child.id, cwd })
  const chat = await create('chat', { origin: 'side', parentSession: sessionId, cwd })
  const other = await create('other', { origin: 'subagent', parentSession: chat.id, cwd })
  const { executionEnv } = host.shellEnv
  for (const agent of [side, legacy, child, nested]) {
    expect(executionEnv(agent, 'subagent')?.GIT_CONFIG_GLOBAL).toBe(workerGitConfig(host.directory))
    expect(executionEnv(agent, 'local')?.GIT_CONFIG_GLOBAL).toBe(workerGitConfig(host.directory))
    expect(() => executionEnv(agent, 'remote')).toThrow()
  }
  expect(executionEnv(chat, 'local')).toBeUndefined()
  expect(executionEnv(other, 'local')).toBeUndefined()
})

it('protects the Worker and delegation ids of an accepted Ticket before its first Agent starts', async () => {
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
  await host.acceptedTicket(feishu('1', '@bot 修复回归'))
  const { sessionId } = await host.acceptedTicket(feishu('2', '@bot 修复第二项'))
  expect(host.agents.has(sessionId)).toBe(false)
  await host.runtime.stop()
  for (const id of [sessionId, delegationSessionId(sessionId)]) {
    expect(() => host.shellEnv.executionEnv({ id }, 'local')).toThrow()
  }
})

it('never falls back while stopping, disabled, waiting for setup or reattaching live trees', async () => {
  const { ticket, sessionId } = await host.acceptedTicket(feishu('1', '@bot 修复回归'))
  const cwd = ticket.execution!.directory
  const worker = host.agents.get(sessionId)!
  const side = await create(delegationSessionId(sessionId), { origin: 'side', parentSession: sessionId, cwd })
  const child = await create('child', { origin: 'subagent', parentSession: side.id, cwd })
  const nested = await create('nested', { origin: 'subagent', parentSession: child.id, cwd })
  const personal = await create('personal', { cwd })
  const ordinary = await create('ordinary', { origin: 'subagent', parentSession: personal.id, cwd })
  Object.assign(host.agents, { list: () => [...host.agents.values()] })
  const { executionEnv } = host.shellEnv
  function check(ready: boolean) {
    expect(executionEnv(personal, 'local')).toBeUndefined()
    expect(executionEnv(ordinary, 'local')).toBeUndefined()
    for (const agent of [worker, side, child, nested]) {
      if (ready) expect(executionEnv(agent, 'subagent')?.GIT_CONFIG_GLOBAL).toBe(workerGitConfig(host.directory))
      else expect(() => executionEnv(agent, 'subagent')).toThrow()
    }
  }
  check(true)
  const stopping = host.runtime.stop()
  check(false)
  await stopping
  check(false)
  host.subprocess.supportsLocalExecutionEnv = false
  const failed = host.openRuntime()
  check(false)
  await failed.ready
  expect(failed.configured()).toBe(false)
  check(false)
  await failed.stop()
  host.subprocess.supportsLocalExecutionEnv = true
  const restored = host.openRuntime()
  check(false)
  await restored.ready
  check(true)
})

it('waits for an in-flight lineage lookup before releasing execution protection on stop', async () => {
  const { sessionId } = await host.acceptedTicket(feishu('1', '@bot 修复回归'))
  const started = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  Object.assign(host.ctx.sessionPersistence, { stat: async (id: string) => {
    started.resolve()
    await proceed.promise
    return { header: { id, parentSession: sessionId, origin: 'subagent' } }
  } })
  const pending = create('child', { parentSession: 'middle', origin: 'subagent' }).catch(() => undefined)
  await started.promise
  const flushed = Promise.withResolvers<void>()
  vi.spyOn(host.ctx.sessionPersistence, 'flush').mockImplementation(async () => flushed.resolve())
  const stopping = host.runtime.stop()
  await flushed.promise
  try {
    expect(() => host.shellEnv.executionEnv(host.agents.get('child'), 'local')).toThrow()
  } finally {
    proceed.resolve()
    await Promise.all([pending, stopping])
  }
  expect(() => host.shellEnv.executionEnv(host.agents.get('child'), 'local')).toThrow()
})

it('resolves a resumed child before its Worker and closes the gap while an intermediate Session is loading', async () => {
  const { ticket, sessionId } = await host.acceptedTicket(feishu('1', '@bot 修复回归'))
  const cwd = ticket.execution!.directory
  const side = delegationSessionId(sessionId)
  const started = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  Object.assign(host.ctx.sessionPersistence, { stat: async (id: string) => {
    if (id === side) return { header: { id, parentSession: sessionId, origin: 'side' } }
    if (id !== 'middle') return undefined
    started.resolve()
    await proceed.promise
    return { header: { id, parentSession: side, origin: 'subagent' } }
  } })
  const worker = host.agents.get(sessionId)!
  host.agents.delete(sessionId)
  host.ctx.emit('agent/disposed', { agent: worker } as never)
  const pending = create('resumed', { origin: 'subagent', parentSession: 'middle', cwd })
  await started.promise
  const { executionEnv } = host.shellEnv
  expect(() => executionEnv(host.agents.get('resumed'), 'local')).toThrow()
  proceed.resolve()
  const child = await pending
  expect(executionEnv(child, 'local')?.GIT_CONFIG_GLOBAL).toBe(workerGitConfig(host.directory))
  const resumed = await create(sessionId, { cwd })
  expect(executionEnv(resumed, 'local')?.GIT_CONFIG_GLOBAL).toBe(workerGitConfig(host.directory))
  expect(() => executionEnv(worker, 'local')).toThrow()
})

it('releases provisional protection on a verified ordinary recovery, including across stop', async () => {
  Object.assign(host.ctx.sessionPersistence, { stat: async (id: string) => ({ header: { id } }) })
  const ordinary = await create('ordinary', { origin: 'subagent', parentSession: 'personal' })
  expect(host.shellEnv.executionEnv(ordinary, 'local')).toBeUndefined()
  await host.runtime.stop()
  expect(host.shellEnv.executionEnv(ordinary, 'local')).toBeUndefined()
})

it('fails activation closed on unreadable, missing, cyclic or cross-Worker ancestry without leaking a storage error', async () => {
  const { sessionId } = await host.acceptedTicket(feishu('1', '@bot 修复回归'))
  const side = delegationSessionId(sessionId)
  Object.assign(host.ctx.sessionPersistence, { stat: (id: string) => {
    if (id === 'invalid') throw new Error('private storage details')
    if (id === 'unreadable') return Promise.reject(new Error('private storage details'))
    if (id === 'cycle') return Promise.resolve({ header: { id, parentSession: 'cycle', origin: 'subagent' } })
    if (id === side) return Promise.resolve({ header: { id, parentSession: 'worker-another', origin: 'side' } })
    return Promise.resolve(undefined)
  } })
  for (const parentSession of ['invalid', 'unreadable', 'missing', 'cycle', side]) {
    const id = `child-${parentSession}`
    await expect(create(id, { origin: 'subagent', parentSession })).rejects.toThrow(/^Cannot verify Worker execution environment$/)
    expect(() => host.shellEnv.executionEnv(host.agents.get(id), 'local')).toThrow(/^Cannot verify Worker execution environment$/)
  }
})
