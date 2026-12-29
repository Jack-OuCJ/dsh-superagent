import { Context } from '@deepseek-ai/cordis'
import { markAgentLoopRequest, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { installWorkflowEvents } from '../src/app/workflow-events.ts'
import { delegationSessionId } from '../src/delegation-id.ts'

const worker = 'worker-ticket1'
const side = delegationSessionId(worker)
const step = { turn: 1, step: 1 }

function fixture() {
  const ctx = new Context()
  const directory = mkdtempSync(join(tmpdir(), 'workflow-role-'))
  const info = { ticket: 'ticket1', segment: 'first', directory }
  const dir = join(directory, 'observability'), file = join(dir, 'runtime.jsonl'), marker = join(dir, 'active-v2.json')
  const enable = () => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(marker, JSON.stringify({ ticket: info.ticket }))
  }
  const observer = installWorkflowEvents(ctx, session => [worker, side].includes(session) ? info : undefined)
  onTestFinished(() => { observer.dispose(); rmSync(directory, { recursive: true, force: true }) })
  let seq = 0
  const event = (session: string, type: string, data: object) => ctx.emit('session/event', { id: session } as never,
    { time: Date.now(), seq: ++seq, type, data } as never)
  function dispatch(callId: string, args: unknown, body: () => unknown, name = 'subagent', id = worker, nested = false) {
    if (!nested) event(id, 'tool/call', { ...step, callId, name, arguments: 'secret raw input' })
    const exec = { agent: { id }, callId, name, arguments: args, parent: nested ? {} : undefined }
    return ctx.waterfall('tools/execute', exec as never, (async () => {
      await body()
      return { isError: false, value: 'secret result', content: [] }
    }) as never)
  }
  const signal = (id: string, runId = id, parentSessionId = side, end = false) => {
    const signals = ctx as unknown as { emit(kind: string, info: object): void }
    signals.emit(end ? 'subagent/end' : 'subagent/start', { id, parentSessionId, runId, stopReason: 'completed' })
  }
  const attempt = (id: string, provider: string, model: string, effort?: string) => {
    event(id, 'step/start', step)
    const stream = (async function* () {})()
    const request = markAgentLoopRequest({ sessionId: SessionId(id), provider, model, messages: [], system: 'secret system',
      reasoningEffort: effort ? ReasoningEffortId(effort) : undefined })
    expect(ctx.waterfall('llm/stream', request, () => stream)).toBe(stream)
    event(id, 'assistant/message', { ...step, message: { content: [{ type: 'text', text: 'secret message' }] } })
  }
  function rows(kind: string) {
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain('secret')
    return raw.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === kind)
  }
  return { ctx, enable, info, marker, dir, signal, dispatch, attempt, rows }
}

it('pairs interleaved side-session launches by dispatch, not order, and records configuration separately from actual attempts', async () => {
  const { ctx, enable, dispatch, signal, attempt, rows } = fixture()
  const role = { id: 'explorer', enabled: true, instructions: 'secret', description: 'secret',
    model: { provider: 'host-a', model: 'org/model:2', reasoningEffort: 'low' } }
  const roles = vi.fn(() => [role])
  ctx.reflect.provide('subagentModelSelection', { roles })
  enable()
  const gate = Promise.withResolvers<void>()
  const first = dispatch('same', { role: 'explorer', prompt: 'secret' }, async () => {
    await gate.promise
    signal('a')
  })
  role.model.model = 'changed'
  await dispatch('same', { role: 'verifier', name: 'secret' }, () => signal('b'), 'subagent_fork')
  gate.resolve()
  await first
  attempt('a', 'host-b', 'actual', 'high')
  expect(rows('agent.start')).toMatchObject([
    { session: 'b', requestedRole: 'verifier', callEventId: `${worker}:2:tool.call` },
    { session: 'a', role: 'child', main: false, parent: side, requestedRole: 'explorer', callEventId: `${worker}:1:tool.call`,
      roleEnabled: true, configuredProvider: 'host-a', configuredModel: 'org/model:2', configuredReasoningEffort: 'low' },
  ])
  expect(rows('attempt.start')).toMatchObject([{ runId: 'a', role: 'child', provider: 'host-b', model: 'actual', reasoningEffort: 'high' }])
  expect(rows('attempt.start')[0]).not.toHaveProperty('fallback')
  expect(roles).toHaveBeenCalledTimes(2)
})

it('retains only the original role on continuation; never claims a sibling dispatch or reuses its run', async () => {
  const { ctx, enable, dispatch, signal, attempt, rows } = fixture()
  ctx.reflect.provide('subagentModelSelection', { roles: () => [{ id: 'spec', enabled: true }] })
  enable()
  await dispatch('original', { role: 'spec' }, () => signal('c', 'r1', worker))
  signal('c', 'r1', worker, true)
  await dispatch('new', { role: 'repair' }, () => {
    signal('c', 'r2', worker)
    signal('fresh', 'new-run', worker)
    signal('unknown', 'another-run', worker)
  })
  signal('c', 'r1', worker, true)
  attempt('c', 'mock', 'second')
  const starts = rows('agent.start')
  expect(starts.map(row => row.requestedRole)).toEqual(['spec', 'spec', 'repair', undefined])
  expect(starts[1]).not.toHaveProperty('roleEnabled')
  expect(starts[1]).not.toHaveProperty('callEventId')
  expect(starts[2].callEventId).toBe(`${worker}:2:tool.call`)
  expect(rows('attempt.start')).toMatchObject([{ session: 'c', runId: 'r2' }])
})

it('accepts only approved roles, distinguishes unknown sources, and ignores failed settings reads and untrusted metadata', async () => {
  const { ctx, enable, dispatch, signal, attempt, rows } = fixture()
  const roles = vi.fn(() => [{ id: 'standards', enabled: false, model: { provider: 'secret header', model: 'secret', reasoningEffort: 'secret' } }])
  roles.mockImplementationOnce(() => { throw new Error('secret error') })
  ctx.reflect.provide('subagentModelSelection', { roles })
  enable()
  signal('unknown')
  const values = [undefined, '', 'secret', 'architect', 'standards', 'implementer', 'recheck']
  for (const [i, role] of values.entries()) {
    await dispatch(`call-${i}`, { role }, () => signal(`child-${i}`))
  }
  await dispatch('parallel', { role: 'repair' }, () => signal('nested', 'nested', 'child-3'), 'subagent', 'child-3', true)
  const starts = rows('agent.start')
  expect(starts.map(row => row.requestedRole)).toEqual([undefined, 'unassigned', 'unassigned', 'other', 'architect', 'standards', 'implementer', 'recheck', 'repair'])
  expect(roles).toHaveBeenCalledTimes(5)
  expect(starts[5].roleEnabled).toBe(false)
  expect(starts[5]).not.toHaveProperty('configuredModel')
  expect(starts.at(-1)).not.toHaveProperty('callEventId')
  attempt(worker, 'provider\nsecret', 'model secret', 'secret')
  const [start] = rows('attempt.start')
  for (const key of ['reasoningEffort', 'provider', 'model']) expect(start).not.toHaveProperty(key)
})

it('does not inspect Normal roles or carry active launches, child runs or origins across grants and reopenings', async () => {
  const { ctx, enable, info, marker, dir, dispatch, signal, attempt, rows } = fixture()
  const roles = vi.fn(() => [])
  ctx.reflect.provide('subagentModelSelection', { roles })
  await dispatch('normal', { role: 'architect' }, () => signal('normal'))
  expect(roles).not.toHaveBeenCalled()
  expect(existsSync(dir)).toBe(false)
  enable()
  await dispatch('old', { role: 'spec' }, () => signal('old'))
  await dispatch('stale', { role: 'repair' }, () => {
    rmSync(marker)
    signal('off')
    enable()
    signal('late')
  })
  attempt('old', 'mock', 'stale')
  signal('old', 'renewed')
  await dispatch('current', { role: 'standards' }, () => signal('current'))
  info.segment = 'reopened'
  attempt('current', 'mock', 'stale')
  signal('current', 'resumed')
  expect(rows('agent.start').map(row => [row.runId, row.requestedRole])).toEqual([
    ['old', 'spec'], ['renewed', undefined], ['current', 'standards'], ['resumed', undefined],
  ])
  expect(rows('attempt.start')).toEqual([])
})

it('preserves tool failure and does not let its detached work inherit a role', async () => {
  const { enable, signal, dispatch, rows } = fixture()
  enable()
  const gate = Promise.withResolvers<void>()
  let late: Promise<void> | undefined
  const error = new Error('secret')
  await expect(dispatch('fail', { role: 'repair' }, () => {
    late = gate.promise.then(() => signal('detached'))
    throw error
  })).rejects.toBe(error)
  gate.resolve()
  await late
  expect(rows('agent.start')[0]).not.toHaveProperty('requestedRole')
  expect(rows('tool.end')).toHaveLength(1)
})

it('only annotates observed main Worker dispatches and still settles calls if metadata access fails', async () => {
  const { enable, signal, dispatch, rows } = fixture()
  enable()
  signal('child')
  const guide = { file_path: '/secret/engineering-workflow/references/verify.md' }
  const run = vi.fn()
  for (const id of [worker, side, 'child']) await dispatch('guide', guide, run, 'read', id)
  await dispatch('nested', guide, run, 'read', worker, true)
  await dispatch('bad', { get role() { throw new Error('secret') } }, () => signal('bad'))
  await dispatch('report', { get workflow() { throw new Error('secret') } }, run, 'orchestrator_report')
  expect(rows('worker.guide')).toMatchObject(Array.from({ length: 2 }, () => ({ session: worker, main: true, stage: 'verify' })))
  expect(rows('agent.start').at(-1)).not.toHaveProperty('requestedRole')
  expect(rows('tool.end')).toHaveLength(5)
  expect(run).toHaveBeenCalledTimes(5)
})
