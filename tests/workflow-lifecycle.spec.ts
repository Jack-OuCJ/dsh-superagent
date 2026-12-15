import { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { feishu, startRuntime } from './fixtures/host.ts'

it('records only committed Worker lifecycle facts with matching Debug permission', async () => {
  const h = await startRuntime()
  try {
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', 'private text'))
    const dir = join(ticket.execution!.directory, 'observability'), log = join(dir, 'runtime.jsonl')
    expect(existsSync(dir)).toBe(false)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'active-v2.json'), JSON.stringify({ticket: ticket.id}))
    const activation = { parentSessionId: `dsh-superagent-delegation-${sessionId}`, id:'child',runId:'run-1' }
    const events = h.ctx as unknown as {emit(name:string, data:object):void}
    events.emit('subagent/start', activation)
    events.emit('subagent/end', { ...activation, stopReason:'completed' })
    const agent = { id: sessionId }
    const call = { turn: 1, step: 1, name: 'orchestrator_report', callId: 'report' }
    const input = (type: string, seq: number, data: object) =>
      h.ctx.emit('session/event', agent as never, { type, time: Date.now(), seq, data } as never)
    input('tool/call', 1, call)
    await h.ctx.waterfall('tools/execute', { agent, ...call, arguments: {} } as never,
      (() => h.runTool(sessionId, call.name, { state: 'ready', summary: 'private summary' })) as never)
    input('tool/result', 2, { ...call, message: { toolCallId: call.callId } })
    const raw = readFileSync(log, 'utf8')
    const kinds = raw.trim().split('\n').map(line => JSON.parse(line).kind)
    expect(kinds).toEqual(expect.arrayContaining(['agent.start', 'agent.end', 'ticket.dispatched', 'ticket.started', 'ticket.ready', 'ticket.ended']))
    expect(kinds.filter(kind => kind.startsWith('tool.'))).toEqual(['tool.call', 'tool.start', 'tool.end', 'tool.result'])
    expect(raw).not.toContain('private')
  } finally { await h.stop() }
})

it('records Worker recovery only with Debug permission and after a successful response', async () => {
  const h = await startRuntime()
  try {
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', 'private text'))
    const dir = join(ticket.execution!.directory, 'observability'), log = join(dir, 'runtime.jsonl')
    const agent = h.ctx.agents.get(SessionId(sessionId))!
    const attempt = async (step: number) => {
      const failure = { code: 'PI_AI_ERROR', message: 'WebSocket closed 1012 private reason' }
      const result = h.ctx.waterfall('agent/request-error', {
        agent, turn: 1, step, provider: 'mock', failure, retryPolicy: undefined, signal: new AbortController().signal,
      }, async () => undefined)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(await result).toEqual({ kind: 'retry' })
    }
    const success = (step: number) => h.ctx.emit('session/event', agent.session, {
      type: 'assistant/message', seq: step, time: Date.now(),
      data: { turn: 1, step, message: { role: 'assistant', source: { kind: 'model', provider: 'mock' }, content: [] } },
    } as never)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await attempt(1)
    success(1)
    expect(existsSync(dir)).toBe(false)
    mkdirSync(dir)
    writeFileSync(join(dir, 'active-v2.json'), JSON.stringify({ ticket: ticket.id }))
    await attempt(2)
    const events = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [])
      .filter(row => row.kind === 'worker.recovery')
    const common = { source: 'superagent', segment: ticket.assignments[0]!.id, reason: 'websocket_1012', ordinal: 1 }
    expect(events()).toMatchObject([{ ...common, status: 'scheduled', plannedMs: 15_000 }])
    success(2)
    expect(events()).toMatchObject([{ status: 'scheduled' }, { ...common, status: 'recovered' }])
    expect(readFileSync(log, 'utf8')).not.toContain('private')
  } finally { vi.useRealTimers(); await h.stop() }
})
