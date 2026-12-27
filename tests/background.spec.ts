/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { stopSubagents, untilQuiet } from '../src/executor/background.ts'
import { WorkerDelegation, workerErrorDetail } from '../src/executor/delegation.ts'
import { delegationSessionId } from '../src/delegation-id.ts'
import { jobRegistry } from './fixtures/host.ts'
import { toolNames, workerPermissions } from '../src/app/worker-permissions.ts'

it('reads a definitions-only tool catalogue without exposing prefixed aliases', () => {
  const scope = {}
  const native = { name: 'read' }
  const getAll = (target?: object) => target === scope ? [native, { name: 'host_read', origin: native }] : []
  expect(toolNames({ getAll }, scope)).toEqual(['read'])
})

it('reads legacy schemas and keeps the inherited mask closed if a local delegation proxy conflicts', () => {
  const definitions = [{ name: 'subagent' }, { name: 'list_agents' }, { name: 'read' }]
  const restrict = vi.fn(() => vi.fn()), dispose = vi.fn()
  const tools = { schemas: () => definitions, get: (name: string) => definitions.find(tool => tool.name === name),
    restrict, guard: () => () => {} }
  const agent = { ctx: { tools } } as unknown as Agent
  const delegation = { supported: () => true, install: vi.fn().mockReturnValueOnce(dispose).mockImplementation(() => {
    throw new Error('Local name conflict')
  }) } as unknown as WorkerDelegation
  const binding = workerPermissions(agent, () => true, [], delegation)
  const names = toolNames(agent.ctx.tools)
  expect(names).toEqual(['subagent', 'list_agents', 'read'])
  for (let attempt = 0; attempt < 2; attempt++) expect(() => binding.refresh(names)).toThrow('Local name conflict')
  expect(binding.permits('subagent')).toBe(true)
  expect(binding.permits('list_agents')).toBe(false)
  expect(restrict).toHaveBeenCalledExactlyOnceWith({ allow: ['read'] })
  binding.refresh(['read'])
  expect(dispose).toHaveBeenCalledOnce()
  binding.dispose()
})

/** A context with DSH's job registry and subagents, and an idle worker agent with one live subagent, `child-1`. */
function setup(waitForChildren: (agent: Agent) => Promise<boolean>, drainChildren: () => Promise<void> = async () => {}) {
  const jobs = jobRegistry()
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const subagents = { waitForChildren: vi.fn(waitForChildren), listChildren: async () => [{ id: 'child-1' }], drainChildren: vi.fn(drainChildren) }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const ctx = { get: (name: string) => services[name], agents: { get: () => agent } } as unknown as Context
  return { ctx, agent, jobs, subagents }
}

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, jobs } = setup(async () => {
    // The job settles meanwhile, and its end wakes the worker.
    jobs.end(id); (agent as { status: string }).status = 'running'
    return false
  })
  const id = jobs.run('worker-t1')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false)
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  let joining!: () => void
  const joined = new Promise<void>(resolve => { joining = resolve })
  const { ctx, agent } = setup(() => { joining(); return new Promise(() => {}) })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  // The host stops while the wait for its subagents runs.
  await joined
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks at the jobs only when one ends, not at each output of a noisy one', async () => {
  const { ctx, agent, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = jobs.service.list.mock.calls.length
  for (let line = 0; line < 100; line++) jobs.output(id)
  expect(jobs.service.list.mock.calls.length).toBe(looked)
  jobs.end(id)
  expect(await quiet).toBe(true)
})

it('joins a worker\'s subagents once for the looks that wait on them, as DSH cannot cancel the join', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForChildren).toHaveBeenCalledTimes(1)
})

it('gives up a release of subagents that does not end within 10 seconds, and cancels the turn their ends woke', async () => {
  const { ctx, agent } = setup(async () => false, () => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('closes the delegation tree before reusing its Session and keeps the Worker job', async () => {
  const cleanup = Promise.withResolvers<void>()
  const jobs = jobRegistry()
  const workerId = 'worker-t1', rootId = delegationSessionId(workerId)
  const agents = new Map<string, Agent>()
  const native = { name: 'subagent', execute: vi.fn(async (_args: unknown, exec: { agent: Agent }) => exec.agent) }
  let visible = true
  const route = { provider: 'role', model: 'worker' }
  let speed = 'fast'
  const select = vi.fn()
  let proxy!: typeof native & { origin: typeof native }
  const worker = { id: workerId, status: 'idle', session: { header: { cwd: '/workspace' } }, options: { reasoningEffort: 'high' },
    model: { current: () => ({ ...route, speed }) },
    ctx: { get: () => undefined, tools: { get: (name: string) => visible && name === 'subagent' ? native : undefined,
      register: (tool: typeof proxy) => { proxy = tool; return () => {} } } } } as unknown as Agent
  agents.set(workerId, worker)
  const create = async ({ agentOptions }: { agentOptions: { reasoningEffort?: string } }) => {
    expect(agentOptions).toMatchObject({ provider: 'role', model: 'worker' })
    expect(agentOptions.reasoningEffort).toBeUndefined()
    const agent = { id: rootId, ctx: { on: () => {}, get: () => undefined }, session: {}, runMaintenance: async () => {},
      model: { current: () => route, select } } as unknown as Agent
    agents.set(rootId, agent)
    return { agent, dispose: async () => { agents.delete(rootId) } }
  }
  const resume = vi.fn(create)
  const trees = { waitForTreeWork: async () => false, drainDescendants: async ([root]: Agent[]) => {
    if (root?.id === rootId) await cleanup.promise
  } }
  const ctx = new Context()
  ctx.reflect.provide('subagents', trees)
  ctx.reflect.provide('jobs', jobs.service)
  ctx.reflect.provide('agents', { get: (id: string) => agents.get(id), create, resume })
  ctx.reflect.provide('sessionPersistence', { stat: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ header: { parentSession: workerId } }) })
  ctx.reflect.provide('permissionPresets', { current: () => 'danger-full-access' })
  const lifetime = new AbortController().signal
  const delegation = new WorkerDelegation(ctx, lifetime, () => true)
  delegation.install(worker, worker.ctx.tools.get('subagent')!)
  const shell = jobs.run(workerId, 'review service')
  const args = { role: 'reviewer', cwd: '/workspace/project', prompt: 'review' }
  const run = () => proxy.execute(args, { agent: worker, signal: lifetime } as never)
  expect(proxy.origin).toBe(native)
  const original = await run()
  expect(native.execute.mock.calls[0]![0]).toBe(args)
  expect(original.id).toBe(rootId)
  expect(select).toHaveBeenCalledWith({ ...route, speed: 'fast' })
  const handoff = stopSubagents(ctx, worker, true, delegation)
  speed = 'standard'
  const next = run()
  await Promise.resolve()
  expect(resume).not.toHaveBeenCalled()
  expect(jobs.service.list(workerId)).toContainEqual(expect.objectContaining({ id: shell, status: 'running' }))
  cleanup.resolve()
  await handoff
  expect(await next).not.toBe(original)
  expect(resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: rootId }))
  expect(agents.get(workerId)).toBe(worker)
  visible = false
  await expect(run()).rejects.toThrow('delegation tool subagent changed')
  expect(native.execute).toHaveBeenCalledTimes(2)
  expect(select).toHaveBeenLastCalledWith({ ...route, speed: 'standard' })
  // Force-archive releases only handles owned by this plugin. RC sends a set, older hosts one id.
  await ctx.parallel('workspace/session-stop', { sessionIds: ['worker-other'] } as never)
  expect(agents.has(rootId)).toBe(true)
  await ctx.parallel('workspace/session-stop', { sessionIds: ['worker-other', rootId] } as never)
  expect(agents.has(rootId)).toBe(false)
  expect(agents.get(workerId)).toBe(worker)
  visible = true
  await run()
  await ctx.parallel('workspace/session-stop', { sessionId: workerId } as never)
  expect(agents.has(rootId)).toBe(false)
  expect(agents.get(workerId)).toBe(worker)
  await delegation.shutdown()
})

it('shows causes and every member of a nested cleanup failure', () => {
  const error = new AggregateError([new Error('local teardown'), new Error('external teardown', { cause: new Error('startup rollback') })], 'cleanup failed')
  expect(workerErrorDetail(error)).toBe('AggregateError: cleanup failed (Error: local teardown | Error: external teardown (Cause: Error: startup rollback))')
})
