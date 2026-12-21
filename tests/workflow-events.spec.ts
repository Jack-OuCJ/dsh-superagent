import { Context } from '@deepseek-ai/cordis'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { installWorkflowEvents } from '../src/app/workflow-events.ts'

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-events-'))
  const info = { directory, ticket: 'ticket1', segment: 'development1' }
  const dir = join(directory, 'observability')
  const file = join(dir, 'runtime.jsonl')
  const gate = join(dir, 'active-v2.json')
  const ctx = new Context()
  const lookup = vi.fn((session: string) => session === 'worker' ? info : undefined)
  const install = () => installWorkflowEvents(ctx, lookup)
  const observer = install()
  const enable = (ticket = info.ticket) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(gate, JSON.stringify({ ticket }))
  }
  const rows = () => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  let seq = 0
  const event = (type: string, data: object, id = 'worker', sequence = ++seq) =>
    ctx.emit('session/event', { id } as never, { type, seq: sequence, time: Date.now(), data } as never)
  onTestFinished(() => { observer.dispose(); rmSync(directory, { recursive: true, force: true }); vi.useRealTimers(); vi.restoreAllMocks() })
  const dispatch = (callId: string, next: () => Promise<object>, name = 'read', args = {}) =>
    ctx.waterfall('tools/execute', { agent: { id: 'worker' }, name, callId, arguments: args } as never, next as never)
  const agent = { id: SessionId('worker') }
  const frame = (data: object) => ctx.emit('agent/assistant-stream', { agent, frame: { attemptId: 'local-id', ...data } } as never)
  const chunk = (chunk: object) => frame({ type: 'chunk', time: Date.now(), chunk })
  const stream = (purpose?: 'session-title') => {
    const request = { sessionId: agent.id, provider: 'mock', model: 'test-model', messages: [], purpose }
    const stream = (async function* () {})()
    const actual = ctx.waterfall('llm/stream', purpose ? request : markAgentLoopRequest(request), () => stream)
    expect(actual).toBe(stream)
    if (!purpose) frame({ type: 'start', ...step })
  }
  return { info, dir, gate, file, ctx, observer, install, enable, rows, event, dispatch, frame, chunk, stream, lookup }
}

it('requires this ticket’s live grant on each write; keeps historical facts and measures only recording', () => {
  const { observer, info, dir, gate, file, enable, rows } = fixture()
  const at = '2026-11-17T08:00:00.000Z'
  const record = () => observer.record(info, 'ticket.started', { at, id: 'event1', level: 'L2', command: 'secret', message: 'secret' })
  record()
  expect(existsSync(dir)).toBe(false)
  enable('another-ticket')
  record()
  expect(existsSync(file)).toBe(false)
  enable()
  record()
  const data = rows()
  const fact = data.find(row => row.kind === 'ticket.started')
  expect(fact).toMatchObject({ v: 2, id: 'event1', at, timeSource: 'event', source: 'superagent', ticket: info.ticket, segment: info.segment, level: 'L2' })
  expect(fact).not.toHaveProperty('monoMs')
  expect(JSON.stringify(data)).not.toContain('secret')
  const [start, end] = data.filter(row => row.kind.startsWith('record.'))
  expect(start.kind).toBe('record.start')
  expect(end).toMatchObject({ kind: 'record.end', runId: start.runId, clock: start.clock })
  expect(end.monoMs).toBeGreaterThanOrEqual(start.monoMs)
  rmSync(gate)
  record()
  expect(rows()).toEqual(data)
  enable()
  record()
  expect(rows().some(row => row.kind === 'gap')).toBe(true)
  observer.dispose()
  const count = rows().length
  record()
  expect(rows()).toHaveLength(count)
})

it('never follows log links or blocks work; reports gaps and recovers dispatch and actual start once', () => {
  const { enable, observer, info, rows, file, gate, install } = fixture()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const dispatchedAt = '2026-12-01T00:00:00.000Z'
  const startedAt = '2026-12-01T00:00:10.000Z'
  Object.assign(info, { dispatchedAt, startedAt })
  enable()
  symlinkSync(gate, file)
  observer.record(info, 'ticket.paused')
  expect(warn).toHaveBeenCalled()
  expect(JSON.parse(readFileSync(gate, 'utf8'))).toEqual({ ticket: info.ticket })
  rmSync(file)
  observer.record(info, 'ticket.resumed')
  observer.record(info, 'ticket.ready')
  const data = rows()
  expect(data.find(row => row.kind === 'gap')).toMatchObject({ reason: 'write_failed' })
  expect(data.filter(row => row.kind === 'ticket.dispatched').map(row => row.at)).toEqual([dispatchedAt])
  expect(data.filter(row => row.kind === 'ticket.started').map(row => row.at)).toEqual([startedAt])
  observer.dispose()
  const reloaded = install()
  reloaded.record(info, 'ticket.ended')
  reloaded.dispose()
  expect(rows().some(row => row.kind === 'gap' && row.reason === 'restart')).toBe(true)
  expect(new Set(rows().filter(row => row.kind === 'ticket.started').map(row => row.id)).size).toBe(1)
})

const step = { turn: 3, step: 1 }

it('marks mid-segment activation, rechecks consent at settlement and does no lookup per delta', async () => {
  const { dir, gate, event, stream, chunk, lookup, info, enable, rows, dispatch } = fixture()
  const startedAt = new Date(Date.now() - 5000).toISOString()
  Object.assign(info, { startedAt })
  event('step/start', step)
  stream()
  const before = lookup.mock.calls.length
  for (let i = 0; i < 30; i++) chunk({ type: 'text-delta', text: 'secret' })
  expect(lookup).toHaveBeenCalledTimes(before)
  expect(existsSync(dir)).toBe(false)
  const failure = new Error('the original failure')
  await expect(dispatch('x', async () => { throw failure })).rejects.toBe(failure)
  enable()
  event('step/start', step)
  stream()
  expect(rows().find(row => row.kind === 'gap')).toMatchObject({ reason: 'late_start', fromAt: startedAt })
  chunk({ type: 'text-delta', text: 'secret' })
  const first = lookup.mock.calls.length
  const snapshot = rows()
  rmSync(gate)
  for (let i = 0; i < 30; i++) chunk({ type: 'reasoning-delta', text: 'secret' })
  expect(lookup).toHaveBeenCalledTimes(first)
  event('assistant/message', step)
  expect(rows()).toEqual(snapshot)
})

it('keeps ordered commits distinct from overlapping dispatches and never dispatches a rejected call', async () => {
  const { event, dispatch, enable, rows } = fixture()
  enable()
  const call = (callId: string, seq: number) => event('tool/call', { ...step, callId, name: 'read', arguments: 'secret' }, 'worker', seq)
  const commit = (callId: string, isError = false) => event('tool/result', {
    ...step, message: { toolCallId: callId, isError, content: 'secret' }, error: isError ? { code: 'APPROVAL_REJECTED' } : undefined,
  })
  call('slow', 10); call('fast', 11)
  const slow = Promise.withResolvers<object>()
  const pending = dispatch('slow', () => slow.promise)
  const value = { isError: false, content: 'secret' }
  expect(await dispatch('fast', async () => value)).toBe(value)
  slow.resolve(value)
  expect(await pending).toBe(value)
  commit('slow'); commit('fast')
  call('denied', 12); commit('denied', true)
  const events = rows().filter(row => row.kind.startsWith('tool.'))
  expect(events.map(row => `${row.kind}:${row.callId}`)).toEqual([
    'tool.call:slow', 'tool.call:fast', 'tool.start:slow', 'tool.start:fast', 'tool.end:fast', 'tool.end:slow',
    'tool.result:slow', 'tool.result:fast', 'tool.call:denied', 'tool.result:denied',
  ])
  expect(events.at(-1)).toMatchObject({ ...step, rejected: true, session: 'worker', tool: 'read' })
  call('fast', 11)
  expect(rows().findLast(row => row.kind === 'tool.call').id).toBe(events[1].id)
  expect(JSON.stringify(rows())).not.toContain('secret')
})

it('does not wrap unobserved calls or treat a nonzero foreground exit as a passed check', async () => {
  const { dispatch, enable, event, ctx, rows } = fixture()
  const response = Promise.resolve({ isError: false })
  expect(dispatch('normal', () => response)).toBe(response)
  enable()
  const callId = 'test'
  event('tool/call', { ...step, callId, name: 'bash' })
  const result = { isError: false, value: { kind: 'foreground', exitCode: 9 } }
  const job = { jobId: 'fg', startedAt: Date.now(), owner: 'worker', toolCall: { callId } }
  await dispatch(callId, async () => {
    event('job/registered', job)
    event('job/settled', { ...job, finishedAt: Date.now(), cause: 'producer', status: 'completed', detail: 'exit code: 9' })
    return result
  }, 'bash', { command: 'pnpm test' })
  ctx.emit('tools/result', { agent: { id: 'worker' }, name: 'bash', callId } as never, result as never)
  event('tool/result', { ...step, message: { toolCallId: callId, isError: false } })
  expect(rows().find(row => row.kind === 'job.mode')).toMatchObject({ mode: 'foreground', jobId: 'fg' })
  expect(rows().find(row => row.kind === 'tool.result')).toMatchObject({ status: 'failed', exitCode: 9, check: 'test' })
})

it('links nested activations to the worker by run, never by a dispatch return', () => {
  const { ctx, event, enable, rows } = fixture()
  enable()
  const from = (id: string, parentSessionId: string, runId: string) => ({ id, parentSessionId, runId, local: true })
  const first = from('child', 'worker', 'run1')
  const second = from('nested', 'child', 'run2')
  const send = (kind: string, payload: object) => (ctx as unknown as { emit(kind: string, payload: object): void }).emit(kind, payload)
  send('subagent/start', first)
  send('subagent/start', second)
  event('tool/call', { ...step, name: 'read', callId: 'a' }, second.id)
  send('subagent/end', { ...first, stopReason: 'completed', lastAssistantMessage: 'secret' })
  send('subagent/end', { ...second, stopReason: 'aborted' })
  const activations = rows().filter(row => row.kind.startsWith('agent.'))
  expect(activations.map(row => row.runId)).toEqual(['run1', 'run2', 'run1', 'run2'])
  expect(activations[3]).toMatchObject({ session: 'nested', parent: 'child', status: 'aborted' })
  expect(rows().find(row => row.kind === 'tool.call')).toMatchObject({ session: 'nested', role: 'child', main: false })
  expect(JSON.stringify(rows())).not.toContain('secret')
})

it('tracks foreground promotion, query progress and terminal collection without serializing text or commands', async () => {
  const { ctx, dispatch, event, enable, rows } = fixture()
  enable()
  const run = async (name: string, callId: string, args: object, value: object, work?: () => void) => {
    const result = { isError: false, value }
    event('tool/call', { ...step, name, callId })
    await dispatch(callId, async () => { work?.(); return result }, name, args)
    ctx.emit('tools/result', { agent: { id: 'worker' }, name, callId, arguments: args } as never, result as never)
    event('tool/result', { ...step, message: { toolCallId: callId, isError: false } })
  }
  const registered = { owner: 'worker', jobId: 'job1', toolCall: { callId: 'build' }, startedAt: Date.now(), label: 'secret' }
  await run('bash', 'build', { command: 'pnpm build && python observe.py secret' }, { kind: 'promoted', jobId: 'job1' }, () => {
    event('job/registered', registered)
  })
  const read = (callId: string, text: string, status = 'running') =>
    run('job_output', callId, { job_id: 'job1', wait: false }, { text, job: { id: 'job1', status, detail: 'secret' } })
  await read('q1', 'secret'); await read('q2', '')
  event('job/settled', { ...registered, status: 'completed', cause: 'done', finishedAt: Date.now(), detail: 'exit code: 9' })
  event('user/message', { source: { kind: 'tool-jobs', form: 'notice' }, content: [{ type: 'text', text: 'background job job1 (bash: secret)' }] })
  await read('q3', '', 'completed')
  await run('bash', 'record', { command: 'uv run --no-project --offline --no-config /a/observe.py log secret' }, { kind: 'foreground', exitCode: 0 })
  const all = rows()
  expect(all.find(row => row.kind === 'job.start')).toMatchObject({ jobId: 'job1', callId: 'build', session: 'worker' })
  expect(all.find(row => row.kind === 'job.mode')).toMatchObject({ mode: 'background', jobId: 'job1' })
  expect(all.find(row => row.kind === 'job.end')).toMatchObject({ mode: 'background', status: 'completed', exitCode: 9 })
  expect(all.filter(row => row.kind === 'job.query')).toMatchObject([
    { progress: true, wait: false, trigger: 'unknown' }, { progress: false, terminal: false }, { trigger: 'notification', terminal: true },
  ])
  expect(all.filter(row => row.kind === 'tool.start' && row.recordOnly).map(row => row.callId)).toEqual(['record'])
  expect(JSON.stringify(all)).not.toContain('secret')
})

it('records wait budgets and outcomes separately from reads, only for observed jobs under a live grant', () => {
  const { ctx, event, enable, rows, gate } = fixture()
  const send = (fields: object) => (ctx as unknown as { emit(kind: string, payload: object): void }).emit('tool-jobs/wait', {
    sessionId: 'worker', jobId: 'job1', budgetMs: 5000, elapsedMs: 12.5, detail: 'secret', ...fields,
  })
  enable()
  event('job/registered', { owner: 'worker', jobId: 'job1', startedAt: Date.now() })
  send({ callId: 'short', requestedMs: 10, budgetMs: 10, reason: 'timeout' })
  send({ callId: 'long', requestedMs: 400_000, budgetMs: 300_000, reason: 'terminal' })
  send({ callId: 'relay', reason: 'interrupted' })
  send({ callId: 'abort', reason: 'cancelled' })
  send({ callId: 'bad', reason: 'secret' })
  send({ callId: 'unknown', jobId: 'secret', reason: 'error' })
  send({ callId: 'other', sessionId: 'other', reason: 'cancelled' })
  rmSync(gate)
  send({ callId: 'off', reason: 'timeout' })
  const data = rows().filter(row => row.kind === 'job.wait' || row.kind === 'job.query')
  expect(data).toMatchObject([
    { kind: 'job.wait', session: 'worker', jobId: 'job1', callId: 'short', requestedMs: 10, budgetMs: 10, elapsedMs: 12.5, reason: 'timeout' },
    { callId: 'long', requestedMs: 400_000, budgetMs: 300_000, reason: 'terminal' },
    { callId: 'relay', budgetMs: 5000, reason: 'interrupted' },
    { callId: 'abort', reason: 'cancelled' },
  ])
  expect(data[2]).not.toHaveProperty('requestedMs')
  expect(JSON.stringify(rows())).not.toContain('secret')
})

it('counts only actual calls, taking the first meaningful chunk and authoritative usage per settlement', () => {
  vi.useFakeTimers()
  const { event, enable, rows, stream, chunk, file } = fixture()
  enable()
  event('step/start', step)
  expect(existsSync(file)).toBe(false)
  stream('session-title')
  stream()
  chunk({ type: 'text-delta', text: '' })
  chunk({ type: 'usage', usage: { inputTokens: 99 } })
  vi.advanceTimersByTime(25)
  chunk({ type: 'reasoning-delta', text: 'secret' })
  chunk({ type: 'text-delta', text: 'secret' })
  vi.advanceTimersByTime(100)
  chunk({ type: 'finish', reason: { kind: 'tool-calls' } })
  event('assistant/message', { ...step, message: { content: 'secret' }, usage: { inputTokens: 9, outputTokens: 4, cacheReadTokens: 2, reasoningTokens: 3 } }, 'worker', 15)
  const all = rows()
  expect(all.some(row => row.role === 'aux' && !row.main)).toBe(true)
  const actual = all.filter(row => row.kind.startsWith('attempt.') && row.main)
  expect(actual.map(row => row.kind)).toEqual(['attempt.start', 'attempt.first', 'attempt.end'])
  expect(actual[1].monoMs - actual[0].monoMs).toBe(25)
  expect(actual[2].monoMs - actual[0].monoMs).toBe(125)
  expect(actual[2]).toMatchObject({ ...step, attempt: actual[0].attempt, model: 'test-model', settlementSeq: 15, status: 'success', input: 9, output: 4, cacheRead: 2, reasoning: 3 })
  expect(actual[2]).not.toHaveProperty('cacheWrite')
  expect(JSON.stringify(all)).not.toContain('secret')
})

it.each([false, true])('separates 429 and 500 ms backoff from the next actual stream (cancel=%s)', cancel => {
  vi.useFakeTimers()
  const { event, enable, rows, stream, chunk } = fixture()
  enable()
  event('step/start', step)
  stream()
  vi.advanceTimersByTime(4)
  chunk({ type: 'text-delta', text: 'secret' })
  chunk({ type: 'usage', usage: { inputTokens: 12 } })
  chunk({ type: 'usage', usage: { inputTokens: 13 } })
  const failure = { status: 429, code: 'HTTP_429', message: 'secret' }
  chunk({ type: 'finish', reason: { kind: 'error', failure } })
  event('assistant/attempt', step)
  const retry = { ...step, retryId: 'r1', retry: 1 }
  event('llm/retry', { ...retry, delayMs: 500, failure })
  vi.advanceTimersByTime(499)
  const starts = () => rows().filter(row => row.kind === 'attempt.start')
  expect(starts()).toHaveLength(1)
  const planned = rows().find(row => row.kind === 'retry.plan')
  expect(planned).toMatchObject({ retryId: 'r1', ordinal: 1, plannedMs: 500 })
  if (cancel) {
    event('step/end', step)
    event('turn/end', { turn: step.turn, reason: { kind: 'aborted' } })
    expect(starts()).toHaveLength(1)
    expect(rows().find(row => row.kind === 'retry.end')).toMatchObject({ retryId: 'r1', status: 'cancelled' })
  } else {
    vi.advanceTimersByTime(1)
    event('llm/retry-started', retry)
    expect(starts()).toHaveLength(1)
    const elapsed = rows().find(row => row.kind === 'retry.end')
    expect(elapsed.monoMs - planned.monoMs).toBe(500)
    stream()
    expect(starts()).toHaveLength(2)
    vi.advanceTimersByTime(12)
    chunk({ type: 'tool-call-delta', name: 'secret', argumentsDelta: '' })
    event('assistant/message', step)
    const first = rows().filter(row => row.kind === 'attempt.first')
    expect(first.map(row => row.attempt)).toEqual(starts().map(row => row.attempt))
    expect(first[0].attempt).not.toBe(first[1].attempt)
    expect(first[1].monoMs - starts()[1].monoMs).toBe(12)
  }
  expect(rows().find(row => row.kind === 'attempt.end')).toMatchObject({ status: 'failed', code: '429', input: 13 })
  expect(JSON.stringify(rows())).not.toContain('secret')
})
