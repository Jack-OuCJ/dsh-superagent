/** A failed request can retry in its open step; a terminal turn can only resume via its Session. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { latestAssignment } from '../src/core/index.ts'
import { transient } from '../src/executor/dsh.ts'
import { deferred } from './fixtures/async.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { vi.useRealTimers(); await h.stop() })

it('only accepts explicit temporary socket closures and respects terminal provider facts', () => {
  for (const code of [1001, 1006, 1011, 1012, 1013, 1014]) {
    expect(transient(new Error(`WebSocket closed ${code}`))).toBe(true)
  }
  for (const code of [1000, 1002, 1008, 1009, 1010, 10120, 4001]) {
    expect(transient(new Error(`WebSocket closed ${code}: rate limit`))).toBe(false)
  }
  for (const code of ['AUTH', 'ABORTED', 'INVALID_CREDENTIAL', 'QUOTA']) {
    expect(transient(new LlmError('WebSocket closed 1012', code))).toBe(false)
  }
  expect(transient(new LlmError('WebSocket closed 1012', 'UNKNOWN', { status: 401 }))).toBe(false)
  expect(transient(new DOMException('WebSocket closed 1012', 'AbortError'))).toBe(false)
})

const failure = { code: 'PI_AI_ERROR', message: 'WebSocket closed 1012: private detail' }
async function worker() {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一'))
  const agent = h.agents.get(sessionId)!
  const current = () => h.runtime.store.tickets.get(ticket.id)!
  const deliveries = () => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
  const event = (type: string, data: object) => h.ctx.emit('session/event', h.ctx.agents.get(SessionId(sessionId))!.session, { type, data } as never)
  const request = (signal = new AbortController().signal) => h.ctx.waterfall('agent/request-error',
    { agent, turn: 1, step: 2, provider: 'test', failure, signal } as never, async () => undefined)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const fail = (turn: number) => {
    h.ctx.emit('agent/error', { agent, turn, step: 2, error: new LlmError(failure.message, failure.code) } as never)
    agent.status = 'idle'
    h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  }
  return { agent, current, deliveries, event, request, fail }
}

it('retries a disconnected model request in the same step without delivering the tool or assignment again', async () => {
  const { current, deliveries, event, request } = await worker()
  event('tool/result', { turn: 1, step: 1 })
  const done = vi.fn()
  const decision = request().then(done)
  await vi.advanceTimersByTimeAsync(14_999)
  expect(done).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(done).toHaveBeenCalledWith({ kind: 'retry' })
  await decision
  expect(deliveries()).toHaveLength(1)
  expect(latestAssignment(current())?.report).toBeUndefined()
})

it('defers to host recovery and leaves other agents, classified failures and auth errors alone', async () => {
  const { agent, request, deliveries } = await worker()
  const handled = vi.fn(async () => ({ kind: 'retry' as const }))
  const remove = h.ctx.on('agent/request-error', handled)
  expect(await request()).toEqual({ kind: 'retry' })
  expect(handled).toHaveBeenCalledOnce()
  remove()
  for (const override of [{ agent: h.agents.get(h.runtime.masterId) }, { failure: { ...failure, code: 'TRANSPORT' } },
    { failure: { ...failure, status: 403 } }, { failure: { ...failure, message: 'WebSocket closed 1008 rate limit' } }]) {
    const result = h.ctx.waterfall('agent/request-error',
      { agent, turn: 1, step: 1, provider: 'test', failure, signal: new AbortController().signal, ...override } as never, async () => undefined)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await result).toBeUndefined()
  }
  expect(deliveries()).toHaveLength(1)
})

it('holds a step retry while processing is paused', async () => {
  const { request } = await worker()
  const result = vi.fn()
  void request().then(result)
  await h.runtime.settings.pause(true, 'panel')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(result).not.toHaveBeenCalled()
  await h.runtime.settings.pause(false, 'panel')
  await vi.advanceTimersByTimeAsync(5000)
  expect(result).toHaveBeenCalledWith({ kind: 'retry' })
})

it('cancels an in-step wait promptly when the turn aborts or the assignment stops', async () => {
  const { request, current, deliveries } = await worker()
  const cancel = new AbortController()
  const result = vi.fn()
  void request(cancel.signal).then(result)
  await vi.advanceTimersByTimeAsync(100)
  cancel.abort()
  await vi.advanceTimersByTimeAsync(0)
  expect(result).toHaveBeenCalledWith(undefined)
  result.mockClear()
  void request().then(result)
  await vi.advanceTimersByTimeAsync(100)
  h.runtime.engine.stopTicket(current().id)
  await vi.advanceTimersByTimeAsync(0)
  expect(result).toHaveBeenCalledWith(undefined)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(deliveries()).toHaveLength(1)
})

it('deduplicates terminal errors even after a wake without swallowing the next turn failure', async () => {
  const { fail, deliveries, event, agent } = await worker()
  const duplicate = () => h.ctx.emit('agent/error', { agent, turn: 1, step: 2, error: new Error(failure.message) } as never)
  fail(1); duplicate()
  await vi.advanceTimersByTimeAsync(15_000)
  duplicate()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(deliveries()).toHaveLength(2)
  event('turn/start', { turn: 2 })
  fail(2)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(deliveries()).toHaveLength(3)
})

it.each(['handoff', 'stop', 'another input'] as const)('does not wake a worker after %s during Session resolution', async change => {
  const { current, deliveries, fail, agent } = await worker()
  const gate = deferred()
  h.controller.resolveAgent.mockImplementationOnce(async (id: string) => { await gate.promise; return h.resolveDefault(id) })
  fail(1)
  await vi.advanceTimersByTimeAsync(15_000)
  if (change === 'handoff') h.runtime.engine.report(current().id, { state: 'blocked', summary: 'Need approval', question: 'OK?' })
  if (change === 'stop') h.runtime.engine.stopTicket(current().id)
  if (change === 'another input') {
    agent.status = 'running'
    h.ctx.emit('agent/status', { agent, status: 'running' } as never)
  }
  gate.resolve()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(deliveries()).toHaveLength(1)
  if (change === 'handoff') expect(current().attention?.question).toBe('OK?')
})

it.each(['blocked', 'delivery failure'])('hands off idle background work after %s during backoff', async change => {
  const { agent, current, fail } = await worker()
  const child = h.subagents.spawn(agent.id)
  const job = h.jobs.run(agent.id, 'preview')
  fail(1)
  await vi.advanceTimersByTimeAsync(100)
  if (change === 'blocked') h.runtime.engine.report(current().id, { state: 'blocked', summary: 'Need approval' })
  else h.controller.resolveAgent.mockRejectedValueOnce(new Error('Session unavailable'))
  await vi.advanceTimersByTimeAsync(15_000)
  expect(latestAssignment(current())?.report?.state).toBe(change === 'blocked' ? 'blocked' : 'failed')
  expect(h.subagents.live(child)).toBe(false)
  expect(h.jobs.service.kill).not.toHaveBeenCalled()
  expect(h.jobs.service.wait).toHaveBeenCalledWith(job, expect.any(Number), agent.id, expect.anything())
  h.jobs.end(job)
})

it('drops a wake when queued input starts another turn without an idle transition', async () => {
  const { fail, event, deliveries } = await worker()
  fail(1)
  event('turn/start', { turn: 2 })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(deliveries()).toHaveLength(1)
})

it('starts a fresh budget and a distinct wake after a model response, not after delivery or interrupted output', async () => {
  const { fail, deliveries, event } = await worker()
  fail(1)
  await vi.advanceTimersByTimeAsync(15_000)
  const response = { turn: 2, step: 1, message: { source: { kind: 'model', provider: 'test' } } }
  event('assistant/message', { ...response, interrupted: true })
  fail(2)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(deliveries()).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(deliveries()).toHaveLength(3)
  event('assistant/message', { ...response, turn: 3 })
  fail(3)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(deliveries()).toHaveLength(4)
  expect(deliveries()[3]!.id).not.toEqual(deliveries()[1]!.id)
})

it('recovers the first step of a manually retried assignment with an older open question', async () => {
  const { current, request } = await worker()
  vi.useRealTimers()
  h.runtime.engine.report(current().id, { state: 'blocked', summary: 'Need approval', question: 'OK?' })
  h.runtime.engine.retryTicket(current().id)
  await h.runtime.idle()
  expect(current().attention?.question).toBe('OK?')
  h.runtime.engine.report(current().id, { state: 'progress', summary: 'Continuing' })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const decision = request()
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await decision).toEqual({ kind: 'retry' })
})

it('asks for a retry after new input, then restores the earlier question and its route', async () => {
  const { current, fail } = await worker()
  vi.useRealTimers()
  const id = current().id
  const previous = h.runtime.engine.report(id, { state: 'blocked', summary: 'Decision', question: 'OK?', askedBy: current().origin.triggerId }).attention
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 })
  h.runtime.receive(feishu('2', 'new input', { root_id: 'om_1', mentions: [] }))
  await h.runtime.idle()
  vi.useRealTimers()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() + 2000 })
  h.runtime.engine.report(id, { state: 'progress', summary: 'Received new input' })
  for (const [turn, delay] of [15_000, 30_000, 60_000, 0].entries()) {
    fail(turn + 1)
    await vi.advanceTimersByTimeAsync(delay)
  }
  vi.useRealTimers()
  await h.runtime.idle()
  expect(h.relays(h.runtime.masterId).at(-1)).toMatchObject({ kind: 'worker_attention', ticket: { attention: { question: expect.stringMatching(/连接.*重试/) } } })
  expect(h.runtime.engine.retryTicket(id).attention).toEqual(previous)
})

it('does not replace an attention question that arrived before exhaustion was reported', async () => {
  const { request, fail, current, deliveries } = await worker()
  for (const ms of [15_000, 30_000, 60_000]) {
    const retry = request()
    await vi.advanceTimersByTimeAsync(ms)
    expect(await retry).toEqual({ kind: 'retry' })
  }
  expect(await request()).toBeUndefined()
  fail(1)
  h.runtime.engine.report(current().id, { state: 'blocked', summary: 'Need approval', question: 'OK?' })
  await vi.advanceTimersByTimeAsync(120_000)
  expect(deliveries()).toHaveLength(1)
  expect(current().attention?.question).toBe('OK?')
  expect(latestAssignment(current())?.report?.state).toBe('blocked')
})

it('shares three delays across request retries and turn recovery, then asks for help only once', async () => {
  const { current, deliveries, request, fail } = await worker()
  const decision = request()
  await vi.advanceTimersByTimeAsync(15_000)
  expect(await decision).toEqual({ kind: 'retry' })
  fail(1)
  await vi.advanceTimersByTimeAsync(29_999)
  expect(deliveries()).toHaveLength(1)
  expect(latestAssignment(current())?.report).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1)
  expect(deliveries()).toHaveLength(2)
  expect(deliveries()[1]!.text).not.toContain('private detail')
  fail(2)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(deliveries()).toHaveLength(3)
  fail(3)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(deliveries()).toHaveLength(3)
  expect(latestAssignment(current())?.report).toMatchObject({ state: 'failed' })
  expect(current().attention?.question).toMatch(/连接.*重试/)
  expect(JSON.stringify(current())).not.toContain('private detail')
  vi.useRealTimers()
  await h.runtime.idle()
  expect(h.relays(h.runtime.masterId).filter(item => item.kind === 'worker_attention')).toHaveLength(1)
  expect(h.runtime.engine.retryTicket(current().id).attention).toBeUndefined()
})
