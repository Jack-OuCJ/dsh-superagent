import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { agentEvents, installModelSelection, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import * as sessions from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })

// The RC SDK exports the Session interface only. This fixture needs just a local event log
// and the latest request header; no live SessionStore or provider is involved.
function memorySession() {
  const events: { type: string; data: unknown }[] = []
  let header: { config: ModelSelection } | undefined
  return {
    requestHeader: () => header,
    snapshotEvents: () => events.slice(),
    append(type: string, data: { header?: { config: ModelSelection } }) {
      if (type === 'request/header') header = data.header
      const event = { type, data }
      events.push(event)
      return event
    },
  }
}

async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  const sdk: { SessionId: typeof sessions.SessionId; Session?: { create(id: sessions.SessionId): sessions.Session } } = sessions
  if (!sdk.Session) ctx.reflect.provide('sessionProjections', { register: async () => ({}) })
  await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const agent = { ctx, session: sdk.Session?.create(sessions.SessionId('role-model')) ?? memorySession() } as Agent
  const { session } = agent
  const host: { current: ModelSelection; assembled: ModelSelection | undefined } = {
    get current() { return session.requestHeader()?.config ?? { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') } },
    assembled: undefined,
  }
  if (sdk.Session) {
    const install: (ctx: Context, ref: typeof host) => void = installModelSelection
    install(ctx, host)
  } else {
    // Reproduce the legacy driver's selection snapshot for the legacy branch below. In RC
    // installModelSelection manages switch notices instead, and the real driver has Agent.model.
    ctx.on('system-prompt/assemble', (_assembly, _context, next) => { host.assembled = host.current; return next() })
  }
  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal },
    async () => !sdk.Session && host.assembled ? host.assembled : { provider: 'seed', model: 'seed' })
  const record = (selection: ModelSelection) => { const event = session.append('request/header', { header: { config: selection }, reason: 'initial' }); ctx.emit('session/event', session, event) }
  return { ctx, agent, host, resolve, flush, request, record }
}
it.each([undefined, 'low'])('selects the role before preparation on current drivers, effort=%s', async reasoningEffort => {
  const { ctx, agent, resolve, flush } = await fixture()
  const select = vi.fn((value: ModelSelection) => { agent.session.append('model/selection', value) })
  Object.assign(agent, { model: { select } })
  const role = { provider: 'worker', model: 'one', ...reasoningEffort ? { reasoningEffort } : {} }
  resolve.mockResolvedValueOnce({ ...role, reasoningEffort: reasoningEffort ?? 'adapter-default' })
  const listen = vi.spyOn(ctx, 'on')
  await initializeRoleModel(ctx, agent, role)
  await initializeRoleModel(ctx, agent, { provider: 'other', model: 'another' })
  expect(select).toHaveBeenCalledExactlyOnceWith(role)
  expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(1)
  expect(listen.mock.calls.map(([name]) => name)).not.toContain('agent/request')
  expect(flush).toHaveBeenCalledOnce()
})
it('does not replace a selection made while the role provider resolves', async () => {
  const { ctx, agent, resolve, flush } = await fixture()
  const select = vi.fn()
  Object.assign(agent, { model: { select } })
  resolve.mockImplementationOnce(async value => {
    agent.session.append('model/selection', { provider: 'manual', model: 'keep' })
    return value
  })
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  expect(select).not.toHaveBeenCalled()
  expect(flush).not.toHaveBeenCalled()
})
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, host, request } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  Object.defineProperty(host, 'current', { value: manual, configurable: true })
  const event = agent.session.append('model/selection', manual); ctx.emit('session/event', agent.session, event)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
