import { Context } from '@deepseek-ai/cordis'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { installWorkflowEvents } from '../src/app/workflow-events.ts'

// The optional session-title-llm plugin owns this entry on newer hosts. Reproduce its declaration
// alongside the auxiliary request in this fixture, without making it a production dependency.
declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap { 'session-title': true }
}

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
  const event = (type: string, data: object, id = 'worker', sequence = ++seq, envelope = {}) =>
    ctx.emit('session/event', { id } as never, { type, seq: sequence, time: Date.now(), data, ...envelope } as never)
  const receipt = (data: object, sequence: number, source: number, replace = false) =>
    event('tool/result', data, 'worker', sequence, {
      surfaceOp: replace ? { op: 'replace', startSeq: source, endSeq: source } : 'append', sourceEventSeqs: [source],
    })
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
  return { info, dir, gate, file, ctx, observer, install, enable, rows, event, receipt, dispatch, frame, chunk, stream, lookup }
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

it('marks only a reopened ticket start and does not accept a caller-supplied closure flag', () => {
  const { info, observer, enable, rows } = fixture()
  enable()
  const at = new Date().toISOString()
  observer.record({ ...info, startedAt: at }, 'ticket.paused', { afterClosure: true })
  observer.record({ ...info, segment: 'second', afterClosure: true, startedAt: at, dispatchedAt: at }, 'ticket.resumed')
  expect(rows().filter(row => 'afterClosure' in row)).toMatchObject([
    { kind: 'ticket.started', segment: 'second', afterClosure: true },
  ])
})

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

it('keeps both failed executions when pruning and replay overlap a reused call id in the same step', async () => {
  const { dispatch, enable, event, receipt, rows, ctx } = fixture()
  enable()
  const callId = 'same'
  const call = { ...step, callId, name: 'bash', arguments: 'secret' }
  const data = { ...step, message: { toolCallId: callId, isError: false, content: 'secret' }, meta: 'secret' }
  const run = async (seq: number, exitCode: number) => {
    const result = { isError: false, value: { kind: 'foreground', exitCode } }
    event('tool/call', call, 'worker', seq)
    await dispatch(callId, async () => result, 'bash', { command: 'pnpm test' })
    ctx.emit('tools/result', { agent: { id: 'worker' }, name: 'bash', callId } as never, result as never)
  }
  await run(1, 9)
  receipt(data, 2, 1)
  await run(3, 7)
  receipt(data, 4, 2, true)
  event('tool/call', call, 'worker', 1)
  receipt(data, 2, 1)
  receipt(data, 5, 1)
  receipt(data, 6, 3)
  const facts = rows().filter(row => row.kind === 'tool.result')
  expect(facts.at(-1)).toMatchObject({ status: 'failed', exitCode: 7, check: 'test' })
  expect(facts.map(row => row.resultOrigin)).toEqual(['execution', 'replacement', 'replay', 'replay', 'execution'])
  expect(facts[0]).toMatchObject({ status: 'failed', exitCode: 9, check: 'test' })
  expect(new Set(facts.map(row => row.id)).size).toBe(5)
  for (const ignored of facts.slice(1, 4)) {
    expect(ignored.sourceResultId).toBe(facts[0].id)
    expect(ignored).not.toHaveProperty('check')
  }
  for (const seq of [1, 3]) {
    const id = `worker:${seq}:tool.call`
    expect(rows().filter(row => row.callEventId === id && (!row.resultOrigin || row.resultOrigin === 'execution'))
      .map(row => row.kind)).toEqual(expect.arrayContaining(['tool.call', 'tool.start', 'tool.end', 'tool.result']))
  }
  expect(JSON.stringify(rows())).not.toContain('secret')
})

it('retains unresolved and synthetic results without consuming the next matching request', async () => {
  const { event, receipt, rows, info, enable, dispatch } = fixture()
  enable()
  const call = { ...step, callId: 'same', name: 'read' }
  const data = { ...step, message: { toolCallId: call.callId, isError: false } }
  event('tool/call', call, 'worker', 1)
  info.segment = 'next'
  event('tool/call', call, 'worker', 2)
  await dispatch(call.callId, async () => ({}))
  receipt(data, 3, 1)
  receipt({ ...data, turn: 1 }, 4, 2)
  event('tool/result', data, 'worker', 5, { sourceEventSeqs: [1, 2], surfaceOp: 'append' })
  receipt({ ...data, error: { code: 'TOOL_OUTCOME_UNKNOWN', reason: 'secret' }, message: { ...data.message, isError: true } }, 6, 2)
  receipt(data, 7, 2)
  event('tool/call', call, 'worker', 8)
  await dispatch(call.callId, async () => ({}))
  event('tool/result', data, 'worker', 9)
  receipt(data, 10, 8)
  receipt({ ...data, turn: 1 }, 11, 8)
  const results = rows().filter(row => row.kind === 'tool.result')
  expect(results.map(row => row.resultOrigin)).toEqual([
    'unknown', 'unknown', 'unknown', 'unknown', 'execution', 'unknown', 'execution', 'unknown',
  ])
  expect(results.map(row => row.callEventId)).toEqual([
    'worker:1:tool.call', undefined, undefined, undefined, 'worker:2:tool.call', undefined, 'worker:8:tool.call', undefined,
  ])
  expect(results[3].status).toBe('failed')
  expect(JSON.stringify(results)).not.toContain('secret')
})

it('requires normal batch citations and ignores premature success while keeping legacy commit support', async () => {
  const { event, receipt, rows, enable, dispatch } = fixture()
  enable()
  const callId = 'fresh'
  const data = { ...step, message: { toolCallId: callId, isError: false } }
  event('tool/call', { ...step, name: 'read', callId }, 'worker', 1)
  receipt(data, 2, 1)
  await dispatch(callId, async () => ({}))
  event('tool/result', data, 'worker', 3, { surfaceOp: 'append' })
  event('tool/result', { ...step, message: { toolCallId: callId, isError: true } }, 'worker', 4)
  const results = rows().filter(row => row.kind === 'tool.result')
  expect(results.map(row => row.resultOrigin)).toEqual(['unknown', 'unknown', 'execution'])
  expect(results.at(-1)).toMatchObject({ rejected: false, status: 'failed', callEventId: 'worker:1:tool.call' })
})

it('ties foreground exit status to the exact dispatch when earlier tool callbacks arrive late', async () => {
  const { event, ctx, receipt, rows, enable, info } = fixture()
  enable()
  const callId = 'same'
  const run = async (seq: number) => {
    const exec = { agent: { id: 'worker' }, name: 'bash', arguments: { command: 'pnpm build' }, callId, token: Symbol() }
    event('tool/call', { ...step, name: exec.name, callId }, 'worker', seq)
    await ctx.waterfall('tools/execute', exec as never, (async () => ({})) as never)
    return (code: number) => ctx.emit('tools/result', exec as never, { isError: false, value: { kind: 'foreground', exitCode: code } } as never)
  }
  const first = await run(1)
  info.segment = 'second'
  const second = await run(2)
  const third = await run(3)
  third(12)
  second(3)
  first(0)
  const data = { ...step, message: { toolCallId: callId, isError: false } }
  receipt(data, 4, 2)
  receipt(data, 5, 3)
  expect(rows().filter(row => row.resultOrigin === 'execution').map(row => [row.status, row.exitCode]))
    .toEqual([['failed', 3], ['failed', 12]])
})

it('SP-06: does not assign either dispatch when two indistinguishable requests precede both starts', async () => {
  const { event, ctx, receipt, rows, enable, info } = fixture()
  enable()
  Object.assign(info, { afterClosure: true })
  const call = { ...step, callId: 'shared', name: 'bash' }
  const run = async (exitCode: number) => {
    const exec = { agent: { id: 'worker' }, name: call.name, callId: call.callId, token: Symbol(), arguments: { command: 'pnpm build' } }
    const result = { isError: false, value: { kind: 'foreground', exitCode } }
    await ctx.waterfall('tools/execute', exec as never, (async () => result) as never)
    ctx.emit('tools/result', exec as never, result as never)
  }
  const data = { ...step, message: { toolCallId: call.callId, isError: false } }
  event('tool/call', call, 'worker', 1)
  event('tool/call', call, 'worker', 2)
  await run(8)
  await run(0)
  receipt(data, 3, 1)
  receipt({ ...step, message: { ...data.message, isError: true } }, 4, 2)
  expect(rows().filter(row => row.kind === 'tool.start' || row.kind === 'tool.end')).toHaveLength(0)
  const results = rows().filter(row => row.kind === 'tool.result')
  expect(results.map(row => row.resultOrigin)).toEqual(['unknown', 'unknown'])
  for (const row of results) {
    for (const field of ['callEventId', 'exitCode', 'check', 'rejected']) expect(row).not.toHaveProperty(field)
  }
  event('tool/call', call, 'worker', 5)
  await run(9)
  receipt(data, 6, 5)
  expect(rows().findLast(row => row.kind === 'tool.result')).toMatchObject({
    resultOrigin: 'execution', callEventId: 'worker:5:tool.call', exitCode: 9, status: 'failed',
  })
})

it('SP-06: tokenless callbacks cannot transfer an exit between overlapping same-name calls', async () => {
  const { event, receipt, rows, ctx, dispatch, enable } = fixture()
  enable()
  const call = { ...step, name: 'bash', callId: 'shared' }
  for (const seq of [1, 2]) {
    event('tool/call', call, 'worker', seq)
    await dispatch(call.callId, async () => ({}), call.name, { command: 'pnpm test' })
  }
  for (const exitCode of [9, 0]) {
    const result = { isError: false, value: { kind: 'foreground', exitCode } }
    ctx.emit('tools/result', { agent: { id: 'worker' }, name: call.name, callId: call.callId } as never, result as never)
  }
  const data = { ...step, message: { toolCallId: call.callId, isError: false } }
  receipt(data, 3, 1)
  receipt(data, 4, 2)
  const results = rows().filter(row => row.kind === 'tool.result')
  expect(results.map(row => row.resultOrigin)).toEqual(['unknown', 'unknown'])
  for (const row of results) {
    expect(row).not.toHaveProperty('exitCode')
    expect(row).not.toHaveProperty('callEventId')
  }
})

it('SP-06: a tokenless callback cannot invalidate a failure already observed on the original execution', async () => {
  const { event, ctx, receipt, enable, rows } = fixture()
  enable()
  const call = { ...step, name: 'bash', callId: 'shared' }
  const start = async (seq: number) => {
    const exec = { agent: { id: 'worker' }, name: call.name, callId: call.callId, arguments: { command: 'pnpm test' } }
    event('tool/call', call, 'worker', seq)
    await ctx.waterfall('tools/execute', exec as never, (async () => ({})) as never)
    return exec
  }
  const first = await start(1)
  await start(2)
  ctx.emit('tools/result', first as never, { isError: false, value: { kind: 'foreground', exitCode: 10 } } as never)
  ctx.emit('tools/result', { ...first } as never, { isError: false, value: { kind: 'foreground', exitCode: 0 } } as never)
  const data = { ...step, message: { toolCallId: call.callId, isError: false } }
  receipt(data, 3, 1)
  receipt(data, 4, 2)
  const results = rows().filter(row => row.kind === 'tool.result')
  expect(results.map(row => [row.resultOrigin, row.exitCode])).toEqual([['execution', 10], ['unknown', undefined]])
})

it('SP-06: overlapping jobs keep their creating dispatch even when the provider reuses an id', async () => {
  const { event, ctx, receipt, rows, enable } = fixture()
  enable()
  const call = { ...step, name: 'bash', callId: 'shared' }
  const unblock = Promise.withResolvers<void>()
  const start = (seq: number, jobId: string, command: string, wait: Promise<void>) => {
    event('tool/call', call, 'worker', seq)
    const exec = { agent: { id: 'worker' }, name: call.name, callId: call.callId, token: Symbol(), arguments: { command } }
    const work = ctx.waterfall('tools/execute', exec as never, (async () => {
      await wait
      event('job/registered', { owner: 'worker', jobId, startedAt: Date.now(), toolCall: { callId: call.callId } }, 'worker', seq === 1 ? 4 : 3)
      return {}
    }) as never)
    return { work, finish: (value: object) => ctx.emit('tools/result', exec as never, { isError: false, value } as never) }
  }
  const first = start(1, 'record', 'python observe.py secret', unblock.promise)
  const second = start(2, 'check', 'pnpm test', Promise.resolve())
  await second.work
  unblock.resolve()
  await first.work
  first.finish({ kind: 'foreground', exitCode: 0 })
  second.finish({ kind: 'background', jobId: 'check' })
  const data = { ...step, message: { toolCallId: call.callId } }
  receipt(data, 5, 1)
  receipt(data, 6, 2)
  const modes = rows().filter(row => row.kind === 'job.mode')
  expect(modes.map(row => [row.jobId, row.mode, row.recordOnly])).toEqual([
    ['record', 'foreground', true], ['check', 'background', undefined],
  ])
  expect(JSON.stringify(rows())).not.toContain('secret')
})

it('closes only the matching report tail, even if a reopened segment reports with the same id', async () => {
  const { observer, info, dispatch, event, receipt, enable, rows } = fixture()
  enable()
  const call = { ...step, name: 'orchestrator_report', callId: 'report' }
  const data = { ...step, message: { toolCallId: call.callId } }
  const begin = async (seq: number, done: () => void) => {
    event('tool/call', call, 'worker', seq)
    await dispatch(call.callId, async () => {
      expect(observer.retainReport({ ...info }, done)).toBeTypeOf('function')
      return {}
    }, call.name)
  }
  const first = vi.fn(), second = vi.fn()
  await begin(2, first)
  receipt(data, 3, 1, true)
  receipt({ ...data, step: 2 }, 4, 2)
  expect(first).not.toHaveBeenCalled()
  Object.assign(info, { segment: 'next', afterClosure: true })
  await begin(5, second)
  event('tool/result', data, 'worker', 6)
  expect(first).not.toHaveBeenCalled()
  expect(second).not.toHaveBeenCalled()
  receipt(data, 7, 5)
  expect(second).toHaveBeenCalledOnce()
  expect(first).not.toHaveBeenCalled()
  receipt(data, 8, 2)
  expect(first).toHaveBeenCalledOnce()
  expect(rows().filter(row => row.resultOrigin === 'execution').map(row => row.segment)).toEqual(['next', 'development1'])
})

it('keeps only rewrites linked to the reopened capture, not old or expired report evidence', async () => {
  const { info, event, receipt, dispatch, rows, enable } = fixture()
  enable()
  const call = { ...step, name: 'read', callId: 'same' }
  const data = { ...step, message: { toolCallId: call.callId } }
  const run = async (seq: number) => {
    event('tool/call', call, 'worker', seq)
    await dispatch(call.callId, async () => ({}))
    receipt(data, seq + 1, seq)
  }
  await run(1)
  Object.assign(info, { afterClosure: true, segment: 'next' })
  await run(3)
  receipt(data, 5, 2, true)
  receipt(data, 6, 1)
  receipt(data, 7, 4, true)
  receipt(data, 8, 3)
  expect(rows().filter(row => row.segment === 'next' && row.resultOrigin).map(row => row.resultOrigin))
    .toEqual(['execution', 'replacement', 'replay'])
})

it.each(['cited', 'legacy'])('retires an unstarted %s request before another execution with the same id', async format => {
  const { enable, event, receipt, dispatch, ctx, rows } = fixture()
  enable()
  const call = { ...step, name: 'bash', callId: 'again' }
  const message = { toolCallId: call.callId }
  event('tool/call', call, 'worker', 1)
  const recovery = { ...step, message: { ...message, isError: true }, error: { code: 'TOOL_NOT_STARTED' } }
  if (format === 'legacy') event('tool/result', recovery, 'worker', 2)
  else receipt(recovery, 2, 1)
  const next = { ...call, turn: 4 }
  event('tool/call', next, 'worker', 3)
  const result = { isError: false, value: { kind: 'foreground', exitCode: 9 } }
  await dispatch(call.callId, async () => result, call.name, { command: 'pnpm test' })
  ctx.emit('tools/result', { agent: { id: 'worker' }, ...next } as never, result as never)
  receipt({ ...next, message }, 4, 3)
  expect(rows().filter(e => e.kind === 'tool.result')).toMatchObject([
    { resultOrigin: 'unknown', recovery: true, requestRef: 'worker:1:tool.call' },
    { resultOrigin: 'execution', exitCode: 9, status: 'failed', check: 'test' },
  ])
})

it('SP-03: keeps cited local recovery after reopening without executing or admitting old reports', async () => {
  const { info, event, receipt, dispatch, rows, enable, gate, observer } = fixture()
  enable()
  const call = { ...step, name: 'orchestrator_report', callId: 'report' }
  const failed = { ...step, message: { toolCallId: call.callId, isError: true, content: 'secret' } }
  const recovery = (code: string) => ({ ...failed, error: { code, reason: 'secret' } })
  event('tool/call', call, 'worker', 1)
  Object.assign(info, { afterClosure: true, segment: 'next' })
  event('tool/call', call, 'worker', 2)
  const done = vi.fn()
  await dispatch(call.callId, async () => { observer.retainReport(info, done); return {} }, call.name)
  receipt(recovery('TOOL_OUTCOME_UNKNOWN'), 3, 1)
  receipt({ ...recovery('TOOL_NOT_STARTED'), turn: 1 }, 4, 2)
  receipt(recovery('TOOL_OUTCOME_UNKNOWN'), 5, 2)
  receipt(recovery('TOOL_NOT_STARTED'), 6, 2)
  expect(done).not.toHaveBeenCalled()
  const facts = rows().filter(row => row.kind === 'tool.result')
  expect(facts.map(row => [row.id, row.resultOrigin, row.status])).toEqual([
    ['worker:5:tool.result', 'unknown', 'failed'], ['worker:6:tool.result', 'unknown', 'failed'],
  ])
  for (const row of facts) expect(row).not.toHaveProperty('callEventId')
  expect(JSON.stringify(rows())).not.toContain('secret')
  rmSync(gate)
  enable()
  receipt(recovery('TOOL_OUTCOME_UNKNOWN'), 7, 2)
  expect(rows().filter(row => row.kind === 'tool.result')).toEqual(facts)
  expect(done).not.toHaveBeenCalled()
})

it('does not write an old report into a renewed grant or confuse fresh sequence numbers with replay', async () => {
  const { info, observer, event, receipt, dispatch, rows, gate, enable } = fixture()
  enable()
  const call = { ...step, name: 'orchestrator_report', callId: 'report' }
  const data = { ...step, message: { toolCallId: call.callId } }
  const done = vi.fn()
  event('tool/call', call, 'worker', 1)
  await dispatch(call.callId, async () => {
    observer.retainReport(info, done)
    return {}
  }, call.name)
  const count = rows().length
  rmSync(gate)
  enable()
  receipt(data, 2, 1)
  expect(rows()).toHaveLength(count)
  expect(done).not.toHaveBeenCalled()
  event('tool/call', { ...call, name: 'read' }, 'worker', 3)
  await dispatch(call.callId, async () => ({}))
  receipt(data, 2, 1)
  receipt(data, 4, 3)
  expect(rows().find(row => row.kind === 'tool.result')).toMatchObject({ callEventId: 'worker:3:tool.call', resultOrigin: 'execution' })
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

it('summarizes tools only on successful, classifiable messages and never saves content', () => {
  const { enable, event, stream, rows } = fixture()
  enable()
  const tool = { type: 'tool-call', name: 'bash', arguments: 'secret', id: 'a' }
  const settle = (content: unknown, interrupted = false) => {
    event('step/start', step)
    stream()
    event('assistant/message', { ...step, interrupted, message: { content } })
  }
  settle([tool, { ...tool, id: 'b' }])
  settle([tool, { type: 'reasoning', text: 'secret' }])
  settle([{ type: 'text', text: 'secret' }])
  settle([tool], true)
  settle('secret')
  settle([null])
  const ends = rows().filter(row => row.kind === 'attempt.end')
  expect(ends).toHaveLength(6)
  expect(ends.slice(0, 3)).toMatchObject([
    { onlyTools: true, toolCount: 2 }, { onlyTools: false, toolCount: 1 }, { onlyTools: false, toolCount: 0 },
  ])
  for (const row of ends.slice(3)) {
    expect(row).not.toHaveProperty('onlyTools')
    expect(row).not.toHaveProperty('toolCount')
  }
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
