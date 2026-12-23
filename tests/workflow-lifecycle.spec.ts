import { execFileSync } from 'node:child_process'
import { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { workflowPrepare } from '../src/workflow-debug.ts'
import { feishu, startRuntime } from './fixtures/host.ts'

it.each([
  ['# workspace\nDSH_WORKFLOW_DEBUG=1 ', true, ''],
  ['set -e\nDSH_WORKFLOW_DEBUG=1 ', true, ''],
  ['export DSH_WORKFLOW_DEBUG=1&& ', true, ''],
  ['NOTE=${NOTE:-use DSH_WORKFLOW_DEBUG=1 here} ', false, 'use DSH_WORKFLOW_DEBUG=1 here'],
  ['env NOTE="$HOME" DSH_WORKFLOW_DEBUG=1 ', true, '/isolated'],
  ['NOTE="$HOME/bin:$PATH" DSH_WORKFLOW_DEBUG=1 ', true, '/isolated/bin:/usr/bin:/bin'],
  ['NOTE=${HOME}/bin DSH_WORKFLOW_DEBUG=1 ', true, '/isolated/bin'],
] as const)('resolves legacy Debug assignments without changing shell data: %s', (prefix, enabled, note) => {
  const prepare = prefix + `sh -c 'printf "%s:%s" "$DSH_WORKFLOW_DEBUG" "$NOTE"'`
  expect(workflowPrepare(prepare).enabled).toBe(enabled)
  const { command } = workflowPrepare(prepare, false)
  const env = { DSH_WORKFLOW_DEBUG: '0', HOME: '/isolated', PATH: '/usr/bin:/bin' }
  expect(execFileSync('sh', ['-c', command], { env, encoding: 'utf8' })).toBe(`0:${note}`)
})

it('applies the saved Debug default to new workspaces only, overriding the old shell prefix', async () => {
  const h = await startRuntime()
  try {
    const { store } = h.runtime
    const script = join(h.directory, 'prepare.sh')
    writeFileSync(script, `set -eu
      mkdir -p "$DSH_SUPERAGENT_DIR"
      cd "$DSH_SUPERAGENT_DIR"
      printf '%s' "$1" > argument
      if [ "$DSH_WORKFLOW_DEBUG" = 1 ]; then
        mkdir observability
        printf '{"ticket":"%s"}' "$DSH_SUPERAGENT_TICKET" > observability/active-v2.json
      fi`)
    h.hooks.stdout = ([command, ...args], { cwd, env }) => {
      if (command === 'sh') return execFileSync(command, args, { cwd, env, encoding: 'utf8' })
    }
    const save = async (workflowDebug: boolean, prefix = '') => {
      const prepare = `${prefix}sh "${script}" 'DSH_WORKFLOW_DEBUG=1'`
      const response = await h.api('PUT', 'settings/executor', { revision: store.blockRevision('executor'),
        value: { ...store.settings().executor, workflowDebug, prepare } })
      expect(response.status).toBe(200)
      expect(store.settings().executor).toMatchObject({ workflowDebug, prepare })
    }
    // The prepare script can finish before the launch effect has started the Worker.
    const launch = async (id: string) => {
      const { ticket } = await h.acceptedTicket(feishu(id, 'new workspace'))
      await vi.waitFor(() => expect(store.tickets.get(ticket.id)?.assignments.at(-1)?.state).toBe('running'))
      return ticket
    }
    const legacy = 'DSH_WORKFLOW_DEBUG=1 '
    await save(false, legacy)
    const first = await launch('1')
    const root = first.execution!.directory
    expect(readFileSync(join(root, 'argument'), 'utf8')).toBe('DSH_WORKFLOW_DEBUG=1')
    expect(existsSync(join(root, 'observability'))).toBe(false)
    await save(true)
    const second = await launch('2')
    const dir = join(second.execution!.directory, 'observability')
    const marker = join(dir, 'active-v2.json')
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ ticket: second.id })
    expect(readFileSync(join(dir, 'runtime.jsonl'), 'utf8')).toContain('ticket.started')
    await save(false, 'env COUNT=12 NOTE="keep this" ' + legacy)
    const third = await launch('3')
    expect(existsSync(join(third.execution!.directory, 'observability'))).toBe(false)
    expect(existsSync(marker)).toBe(true)
    expect(existsSync(join(root, 'observability'))).toBe(false)
  } finally { await h.stop() }
})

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
