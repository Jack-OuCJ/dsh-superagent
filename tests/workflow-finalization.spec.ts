import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'

// The companion collector is not a package dependency. Opt into the cross-repo suite
// with an explicit trusted checkout, never a helper found in the accepted Workspace.
const source = process.env.WORKFLOW_HOME_FIXTURE
const integration = it.runIf(source)
const delivery = '.agents/skills/pr-description/scripts/delivery.py'

async function fixture(debug = false) {
  const h = await startRuntime()
  onTestFinished(async () => { vi.unstubAllEnvs(); await h.stop() })
  const base = realpathSync(h.directory)
  vi.stubEnv('HOME', base)
  const home = join(base, 'Projects/home-repo')
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, workflowDebug: debug, directory: join(home, 'work') } })
  await h.restart()
  const skill = '.agents/skills/engineering-observability/scripts'
  const scripts = join(home, skill)
  if (source) {
    cpSync(join(source, skill), scripts, { recursive: true })
    const workflow = '.agents/skills/engineering-workflow/SKILL.md'
    cpSync(join(source, workflow), join(home, workflow))
    cpSync(join(source, delivery), join(home, delivery))
  }
  return workspace(h, '1')
}

async function workspace(h: Host, id: string) {
  const scripts = join(realpathSync(h.directory), 'Projects/home-repo/.agents/skills/engineering-observability/scripts')
  const { ticket, sessionId } = await h.acceptedTicket(feishu(id, 'private request'))
  const cwd = ticket.execution!.directory, dir = join(cwd, 'observability')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(cwd, 'TICKET.md'), `Ticket \`${ticket.id}\`，分支 \`fix/test\`\n`)
  writeFileSync(join(cwd, '.repos.tsv'), '')
  const gate = join(dir, 'active-v2.json')
  writeFileSync(gate, JSON.stringify({ ticket: ticket.id }))
  const agent = { id: sessionId }
  let seq = 0
  function emit(type: string, data: object) {
    h.ctx.emit('session/event', agent as never, { type, time: Date.now(), seq: ++seq, data } as never)
  }
  async function report(state: string, tail = true) {
    const call = { turn: 1, step: seq + 1, name: 'orchestrator_report', callId: `call-${seq}` }
    emit('tool/call', call)
    await h.ctx.waterfall('tools/execute', { agent, ...call, arguments: {} } as never,
      (() => h.runTool(sessionId, call.name, { state, summary: 'private summary' })) as never)
    if (tail) emit('tool/result', { ...call, message: { toolCallId: call.callId } })
  }
  const read = (file: string) => readFileSync(join(dir, file), 'utf8')
  const current = () => h.runtime.store.tickets.get(ticket.id)!
  const replay = () => JSON.parse(execFileSync('python3', ['-EBs', join(scripts, 'aggregate.py')], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH } }))
  const metrics = async (segment = ticket.assignments[0]!.id) => {
    await vi.waitFor(() => {
      expect(existsSync(join(dir, 'retrospective.md'))).toBe(true)
      expect(JSON.parse(read('metrics.json')).segment).toBe(segment)
    }, { timeout: 3500 })
    return JSON.parse(read('metrics.json'))
  }
  const obs = (...args: string[]) => execFileSync('python3', ['-EBs', join(scripts, 'observe.py'), ...args],
    { cwd, encoding: 'utf8', env: { PATH: process.env.PATH } })
  return { h, ticket, current, sessionId, emit, report, cwd, dir, gate, read, replay, metrics, obs }
}

integration('A16/A22/A24: only complete offline deliveries reach ready; self-checks never inflate first reviews', async () => {
  const first = await fixture(), { h } = first
  const workers = [first, await workspace(h, '2'), await workspace(h, '3')]
  const env = { PATH: process.env.PATH }
  // Same three simulated samples used by the companion pilot denominator and deduplication tests.
  const examples = JSON.parse(execFileSync('python3', ['-B', join(source!, 'scripts/test-observability-goal.py'),
    '--fixtures', ...workers.map(w => w.ticket.id)], { encoding: 'utf8', env }))
  for (const [i, w] of workers.entries()) {
    const { ticket, cwd } = w, { plan, check } = examples[i]
    const header = `# Local\n\nTicket \`${ticket.id}\`，分支 \`fix/test\`。本文件是说明书，状态以 superagent 为准。\n\ndeliveryPolicyVersion: 2\n\n## 仓库\n`
    writeFileSync(join(cwd, 'TICKET.md'), header)
    writeFileSync(join(cwd, '.repos.tsv'), 'app\t本地分支\tapp\tfix/test\tmain\n')
    mkdirSync(join(cwd, 'development'))
    const manifest = join(cwd, 'development/delivery.json')
    w.obs('start', 'docs')
    w.obs('level', 'L1', 'copy')
    const attempt = async (input: object) => {
      writeFileSync(manifest, JSON.stringify(input))
      const result = spawnSync('python3', ['-IBS', join(source!, delivery), manifest, '--summary'], { cwd, env, encoding: 'utf8' })
      const receipt = JSON.parse(result.stdout)
      // This is a Worker decision, not an extra report-tool permission or a host shell hook.
      if (result.status === 0 && receipt.complete) await w.report('ready')
      return { status: result.status, receipt }
    }
    if (!i) {
      expect(await attempt({ ...plan, selfCheck: undefined })).toMatchObject({ status: 1, receipt: { complete: false } })
      expect(w.current().assignments[0]?.report).toBeUndefined()
      expect(h.relays(h.runtime.masterId).some(r => r.state === 'ready')).toBe(false)
    }
    expect(await attempt(plan)).toEqual({ status: 0, receipt: check })
    expect(w.current().ended?.outcome).toBe('completed')
    const message = { ticket_id: ticket.id, purpose: 'result', text: `Local result ${i}` }
    for (let n = 0; n < 2; n++) await h.runTool(h.runtime.masterId, 'orchestrator_reply', message)
    const sent = vi.mocked(Commands.prototype.lark).mock.calls.filter(([args]) => args.includes(message.text))
    expect(sent).toEqual([[expect.arrayContaining([`om_${i + 1}`, message.text])]])
    const { episode } = await w.metrics()
    expect(episode).toMatchObject({ deliveryPolicyVersion: 2, reviewMode: check.reviewMode,
      review: { first: [null, 'pass', 'fail'][i], rounds: i }, reviewFinal: i ? 'pass' : null })
  }
  expect((await h.api('GET', 'retrospective')).body).toMatchObject({ failed: 0, missing: 0,
    selfChecks: { passed: 1, missing: 0 }, review: { pass: 1, fail: 1, blocked: 0 } })
}, 20_000)

it('stops collection after the committed report tail, not after a further worker step', async () => {
  const { report, emit, read } = await fixture()
  await report('ready')
  const log = read('runtime.jsonl')
  expect(log).not.toContain('private')
  expect(log).toContain('tool.result')
  emit('tool/call', { name: 'read', step: 2, turn: 1, callId: 'after' })
  expect(read('runtime.jsonl') === log).toBe(true)
})

const pull = { source: 'github', id: '7' }

integration('B01/B06: pre-enabled, no notes: ready is enough even with the PR open', async () => {
  const { h, ticket, current, read, report, replay, metrics } = await fixture()
  h.runtime.engine.bindThread(ticket.id, pull, true)
  await report('ready')
  expect(current().ended).toBeUndefined()
  const readyAt = current().assignments[0]!.report!.at
  const result = await metrics()
  expect(result).toMatchObject({ status: 'completed', readyAt, partial: true, issues: expect.arrayContaining(['missing_manual']),
    stage_seconds: null, checks: null, workflow: null })
  expect(read('retrospective.md')).toContain(readyAt)
  expect(read('retrospective.md')).not.toContain('private')
  const first = replay().segments[0]
  expect(first).toMatchObject({ readyAt, tools: [{ status: 'success', committedMs: expect.any(Number) }] })
  expect(first.issues).not.toContain('tool_pair')
  expect(first.issues).not.toContain('missing_tail')
  const summary = async () => (await h.api('GET', 'retrospective')).body
  expect(await summary()).toMatchObject({ complete: 0, partial: 0, failed: 0 })
  await report('ready')
  h.runtime.engine.threadClosed(pull, 'merged', new Date().toISOString())
  expect(current().ended?.outcome).toBe('merged')
  expect(replay().segments).toEqual([first])
  const log = read('runtime.jsonl')
  const merged = await summary()
  const elapsed = Date.parse(readyAt) - Date.parse(current().assignments[0]!.startedAt!)
  expect(result.episode.confidence.delivery.state).toBe('verified')
  expect(merged).toMatchObject({ complete: 0, partial: 1, failed: 0,
    delivery: { count: 1, p50Ms: elapsed, p90Ms: elapsed }, review: { pass: 0, fail: 0, blocked: 0 } })
  expect(await summary()).toEqual(merged)
  expect(read('runtime.jsonl')).toBe(log)
})

it('B02: rejected, rolled back and resumable reports keep collecting', async () => {
  const { h, ticket, sessionId, current, report, read, dir } = await fixture()
  await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'no', human_action: 'no' })).rejects.toThrow()
  expect(() => h.runtime.store.atomic(() => {
    h.runtime.engine.report(ticket.id, { state: 'ready', summary: 'rolled back' })
    throw new Error('rollback')
  })).toThrow('rollback')
  for (const state of ['waiting', 'handoff'] as const) h.runtime.engine.report(ticket.id, { state, summary: 'wait' })
  for (const state of ['blocked', 'failed', 'progress']) await report(state)
  expect(current().ended).toBeUndefined()
  expect(read('runtime.jsonl')).not.toMatch(/ticket\.(ready|ended)/)
  expect(read('runtime.jsonl')).toContain('call-4')
  expect(existsSync(join(dir, 'metrics.json'))).toBe(false)
})

integration.each(['stopped', 'dropped', 'merged', 'closed', 'completed'] as const)('B03: keeps the actual %s outcome', async outcome => {
  const { h, ticket, current, report, replay, metrics } = await fixture()
  if (outcome === 'stopped') h.runtime.engine.stopTicket(ticket.id, 'private reason')
  else if (outcome === 'closed' || outcome === 'merged') {
    h.runtime.engine.bindThread(ticket.id, pull, true)
    h.runtime.engine.threadClosed(pull, outcome, new Date().toISOString())
  } else await report(outcome === 'completed' ? 'ready' : 'dropped')
  const ended = current().ended!
  expect(ended.outcome).toBe(outcome)
  const result = await metrics()
  expect(result).toMatchObject({ status: ['completed', 'merged'].includes(outcome) ? 'completed' : 'stopped',
    readyAt: outcome === 'completed' ? current().assignments[0]!.report!.at : null, endedAt: ended.at, outcome })
  if (outcome !== 'completed') expect(result.deliveryMs).toBeNull()
  expect(replay().segments).toHaveLength(1)
})

integration('B04: manual finish and host race; a real reopen preserves the first review and delivery', async () => {
  const { h, current, report, obs, metrics, replay, read } = await fixture()
  obs('start', 'feature', '--partial')
  obs('check', 'review', 'fail', 'R1')
  await report('ready')
  obs('finish', 'completed')
  const first = await metrics()
  expect(first).toMatchObject({ status: 'completed', firstReview: 'fail', partial: true })
  await h.runtime.idle()
  const message = feishu('2', 'follow-up', { mentions: [], root_id: 'om_1' })
  h.runtime.receive(message)
  await h.runtime.idle()
  expect(current().assignments).toHaveLength(2)
  h.runtime.receive(message)
  await report('ready')
  const next = await metrics(current().assignments[1]!.id)
  expect(next.readyAt).not.toEqual(first.readyAt)
  const history = replay()
  expect(history.sample.readyAt).toBe(first.readyAt)
  expect(history.segments).toMatchObject([{ readyAt: first.readyAt, firstReview: 'fail' }, { readyAt: next.readyAt }])
  expect(read('retrospective.md')).toContain(first.readyAt)
})

integration('summarizes the latest authorized segment once, only after the reopened Ticket finishes', async () => {
  const { h, report, obs, metrics, current } = await fixture()
  const summary = async () => (await h.api('GET', 'retrospective')).body
  obs('start', 'feature', '--partial')
  await report('ready')
  await metrics()
  await h.runtime.idle()
  h.runtime.receive(feishu('2', 'follow-up', { mentions: [], root_id: 'om_1' }))
  await h.runtime.idle()
  expect(current().ended).toBeUndefined()
  expect(await summary()).toMatchObject({ complete: 0, partial: 0, failed: 0 })
  await report('progress')
  obs('resume')
  obs('level', 'L2', 'module')
  obs('check', 'review', 'fail', 'R1')
  obs('check', 'review', 'pass', 'R2')
  await report('ready')
  const latest = await metrics(current().assignments[1]!.id)
  expect(latest).toMatchObject({ partial: false, firstReview: 'fail', deliveryMs: expect.any(Number) })
  expect(await summary()).toEqual({ complete: 1, partial: 0, missing: 0, failed: 0,
    activity: { tickets: 1, stages: 0, decisions: 0, self: 0, delegated: 0, runs: 0, sessions: 0,
      unknownRoleRuns: 0, comparableAttempts: 0, differingAttempts: 0, roles: {} },
    delivery: { count: 1, p50Ms: latest.deliveryMs, p90Ms: latest.deliveryMs }, review: { pass: 0, fail: 1, blocked: 0 } })
})

it('reports pre-enabled Debug only while this ticket still has a valid grant', async () => {
  const { h, sessionId, gate } = await fixture(true)
  const context = () => h.runTool(sessionId, 'repository_context', {})
  expect(await context()).toEqual({ repositories: [], workflowDebug: 'active' })
  unlinkSync(gate)
  expect(await context()).toEqual({ repositories: [] })
  writeFileSync(gate, JSON.stringify({ ticket: 'other' }))
  expect(await context()).toEqual({ repositories: [] })
})

integration('projects Worker choices separately from guide requests and actual subagent runs', async () => {
  const { h, sessionId, emit, report, metrics, read } = await fixture(true)
  let step = 0
  async function dispatched(name: string, args: object, run = async () => ({})) {
    const call = { name, step: ++step, turn: 1, callId: `example-${step}` }
    emit('tool/call', call)
    await h.ctx.waterfall('tools/execute', { agent: { id: sessionId }, ...call, arguments: args } as never, run as never)
    emit('tool/result', { ...call, message: { toolCallId: call.callId } })
  }
  await dispatched('read', { file_path: '/private/engineering-workflow/references/to-tickets.md' })
  const progress = { state: 'progress', summary: 'private', workflow: {
    stage: 'implement-spec', decision: 'delegate', reason: 'parallel', task: 2, level: 'L3' } }
  await dispatched('orchestrator_report', progress, async () => {
    await h.runTool(sessionId, 'orchestrator_report', progress)
    return {}
  })
  await dispatched('orchestrator_report', { workflow: { stage: 'private', task: 'private' } })
  await dispatched('subagent', { role: 'implementer', prompt: 'private' }, async () => {
    const child = { parentSessionId: `dsh-superagent-delegation-${sessionId}`, id: 'child', runId: 'run-a' }
    const signals = h.ctx as unknown as { emit(kind: string, activation: object): void }
    signals.emit('subagent/start', child)
    signals.emit('subagent/end', { ...child, stopReason: 'completed' })
    return {}
  })
  await report('ready')
  const summary = await metrics()
  expect(summary.episode.confidence.stages.state).toBe('unknown')
  const file = read('insights.json')
  expect(file + read('runtime.jsonl')).not.toContain('private')
  expect(JSON.parse(file)).toMatchObject({ progress: { guides: ['to-tickets'], stages: ['implement-spec'], decisions: { delegate: 1 } },
    delegation: { sessions: 1, runs: 1, byRole: { implementer: { completed: 1 } } } })
  expect((await h.api('GET', 'retrospective')).body).toMatchObject({ partial: 1, activity: {
    tickets: 1, stages: 1, decisions: 1, delegated: 1, roles: { implementer: 1 } } })
})

integration('keeps distinct cited calls separate even when neither dispatch is identifiable', async () => {
  const { h, sessionId, emit, replay } = await fixture()
  const call = { turn: 1, step: 1, name: 'bash', callId: 'same' }
  emit('tool/call', call)
  emit('tool/call', call)
  for (let i = 0; i < 2; i++) {
    await h.ctx.waterfall('tools/execute', { agent: { id: sessionId }, ...call, arguments: {} } as never,
      (async () => ({})) as never)
  }
  for (const seq of [1, 2]) {
    h.ctx.emit('session/event', { id: sessionId } as never, { type: 'tool/result', time: Date.now(), seq: seq + 2,
      surfaceOp: 'append', sourceEventSeqs: [seq], data: { ...call, message: { toolCallId: call.callId, isError: seq === 2 } } } as never)
  }
  const data = replay()
  expect(data.segments[0].tools).toHaveLength(2)
  expect(data.receipts).toHaveLength(2)
  for (const item of data.receipts) expect(item).toMatchObject({ ambiguous: true, duplicate: false, conflict: false })
})

integration('does not join an unfinished assignment observed before the current grant', async () => {
  const { h, current, ticket, dir, report, obs, metrics, replay } = await fixture()
  const active = current(), start = active.assignments[0]!.createdAt
  const at = (ms: number) => new Date(Date.parse(start) - ms).toISOString()
  active.assignments.unshift({ id: 'old', state: 'ended', createdAt: at(4000), startedAt: at(3000),
    endedAt: at(1000), endedReason: 'hostRestarted' })
  h.runtime.store.tickets.save(active)
  writeFileSync(join(dir, 'runtime.jsonl'), JSON.stringify({ v: 2, source: 'superagent', ticket: ticket.id,
    id: 'old-start', grant: '1:2:3', segment: 'old', kind: 'ticket.started', at: at(3000), level: 'L4' }) + '\n')
  await report('progress')
  obs('start', 'feature')
  obs('level', 'L2', 'module')
  await report('ready')
  const result = await metrics(active.assignments[1]!.id)
  expect(replay().episodes).toHaveLength(2)
  expect(result.episode).toMatchObject({ level: 'L2', segments: [active.assignments[1]!.id] })
  expect(h.runtime.store.get(KV.workflow.capture(ticket.id, active.assignments[1]!.id))).toBe(result.episode.grant)
  expect((await h.api('GET', 'retrospective')).body).toMatchObject({ failed: 0,
    delivery: { count: 1, p50Ms: result.deliveryMs } })
})

integration('B05: a restart during the pending tail recovers only the committed observation', async () => {
  const { h, current, report, metrics, replay } = await fixture()
  await report('ready', false)
  const at = current().assignments[0]!.report!.at
  await h.restart()
  expect(await metrics()).toMatchObject({ readyAt: at, issues: expect.arrayContaining(['missing_tail']) })
  expect(current().assignments).toHaveLength(1)
  expect(h.relays(h.runtime.masterId)).toEqual([])
  expect(replay().segments).toHaveLength(1)
})

integration('B05: failed summary leaves capture off; reload repairs just the projection', async () => {
  const { h, current, report, dir, metrics, read, emit, replay } = await fixture()
  const summary = join(dir, 'retrospective.md')
  mkdirSync(summary)
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await report('ready')
  const at = current().assignments[0]!.report!.at
  await vi.waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining(current().id)))
  expect(warning.mock.calls.flat().join()).not.toContain('private')
  const log = read('runtime.jsonl')
  emit('tool/call', { name: 'read', step: 2, turn: 1, callId: 'late' })
  expect(read('runtime.jsonl')).toBe(log)
  expect(realpathSync(summary)).toBe(join(dir, 'retrospective.md'))
  rmdirSync(summary)
  await h.restart()
  expect(await metrics()).toMatchObject({ readyAt: at, status: 'completed' })
  expect(read('runtime.jsonl')).toBe(log)
  expect(replay().segments).toHaveLength(1)
})

integration('B06/B08: a missing result times out without extending the delivery interval', async () => {
  const { report, current, metrics, replay } = await fixture()
  await report('ready', false)
  const { startedAt, report: accepted } = current().assignments[0]!
  const elapsed = Date.parse(accepted!.at) - Date.parse(startedAt!)
  expect(await metrics()).toMatchObject({ deliveryMs: elapsed, issues: expect.arrayContaining(['missing_tail']) })
  expect(replay().sample.deliveryMs).toBe(elapsed)
})

it.each(['normal', 'revoked', 'mismatch', 'invalid', 'overlap', 'link'])('B07: rejects %s without writes', async mode => {
  const { h, cwd, dir, gate, report, current } = await fixture()
  if (mode === 'normal' || mode === 'revoked' || mode === 'link') {
    expect(realpathSync(gate)).toBe(join(dir, 'active-v2.json'))
    unlinkSync(gate)
    if (mode === 'normal') {
      expect(realpathSync(dir)).toBe(join(cwd, 'observability'))
      rmdirSync(dir)
    } else if (mode === 'link') {
      const fake = join(cwd, 'grant')
      writeFileSync(fake, JSON.stringify({ ticket: current().id }))
      symlinkSync(fake, gate)
    }
  } else if (mode === 'mismatch') writeFileSync(gate, JSON.stringify({ ticket: 'wrong' }))
  else if (mode === 'invalid') writeFileSync(join(cwd, 'TICKET.md'), 'Ticket `other`，分支 test')
  else writeFileSync(join(cwd, '.repos.tsv'), 'repo\tPR\tobservability\tmain\tbase\n')
  await report('ready')
  await h.restart()
  expect(current().ended?.outcome).toBe('completed')
  expect(existsSync(join(dir, 'runtime.jsonl'))).toBe(false)
  expect(existsSync(join(dir, 'metrics.json'))).toBe(false)
  if (mode === 'normal') expect(existsSync(dir)).toBe(false)
})

integration('B04: delivery of new work on an open PR splits the live assignment only once', async () => {
  const { h, current, sessionId, report, replay, metrics, read } = await fixture()
  h.runtime.engine.bindThread(current().id, pull, true)
  await report('ready')
  const first = await metrics()
  const more = feishu('2', 'follow-up', { mentions: [], root_id: 'om_1' })
  h.runtime.receive(more)
  await h.runtime.idle()
  h.step(sessionId)
  await report('ready')
  const readyAt = current().assignments[0]!.report!.at
  await vi.waitFor(() => expect(JSON.parse(read('metrics.json')).readyAt).toBe(readyAt))
  expect(replay().segments).toMatchObject([{ readyAt: first.readyAt }, { readyAt }])
})

integration('B07: revocation during the bounded wait survives restart and reopening', async () => {
  const { h, current, report, dir, obs, read } = await fixture()
  await report('ready', false)
  obs('normal')
  const log = read('runtime.jsonl')
  await h.restart()
  h.runtime.receive(feishu('2', 'more', { mentions: [], root_id: 'om_1' }))
  await h.runtime.idle()
  expect(current().assignments).toHaveLength(2)
  await report('ready')
  expect(read('runtime.jsonl')).toBe(log)
  expect(existsSync(join(dir, 'metrics.json'))).toBe(false)
})

integration('B08: long silence remains in delivery; only explicit pauses count as waiting', async () => {
  const { h, ticket, sessionId, report, metrics, replay } = await fixture()
  const start = Date.parse(ticket.assignments[0]!.startedAt!)
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(start + 3_600_000)
    await report('blocked')
    vi.setSystemTime(start + 3_660_000)
    h.ctx.emit('agent/status', { agent: h.agents.get(sessionId), status: 'running' } as never)
    vi.setSystemTime(start + 7_200_000)
    await report('ready', false)
    vi.setSystemTime(start + 8_000_000)
  } finally { vi.useRealTimers() }
  expect(await metrics()).toMatchObject({ deliveryMs: 7_200_000 })
  expect(replay().sample).toMatchObject({ deliveryMs: 7_200_000, pauseMs: 60_000 })
})

integration('B04: a queued input read after delivery starts work, a late old result cannot close it', async () => {
  const { h, ticket, sessionId, report, emit, replay, read, current } = await fixture()
  h.runtime.engine.bindThread(ticket.id, pull, true)
  h.runtime.receive(feishu('2', 'new task', { root_id: 'om_1', mentions: [] }))
  await h.runtime.idle()
  await report('ready', false)
  const first = current().assignments[0]!.report!.at
  h.step(sessionId)
  await report('progress')
  emit('tool/result', { turn: 1, step: 1, message: { toolCallId: 'call-0' } })
  await report('ready')
  const second = current().assignments[0]!.report!.at
  await vi.waitFor(() => expect(read('retrospective.md')).toContain(second))
  expect(replay().segments).toMatchObject([{ readyAt: first }, { readyAt: second }])
})

integration('B07: never execute a workspace interpreter via a PATH alias or visit another workspace', async () => {
  const { h, cwd, report, metrics } = await fixture()
  const alias = join(h.directory, 'bin')
  symlinkSync(cwd, alias, 'dir')
  writeFileSync(join(cwd, 'python3'), '#!/bin/sh\ntouch executed\n', { mode: 0o755 })
  vi.stubEnv('PATH', `${alias}:${process.env.PATH}`)
  const historical = join(cwd, '../historical/observability')
  mkdirSync(historical, { recursive: true })
  writeFileSync(join(historical, 'active-v2.json'), JSON.stringify({ ticket: 'historical' }))
  writeFileSync(join(historical, 'runtime.jsonl'), 'historical')
  await report('ready')
  expect(await metrics()).toMatchObject({ status: 'completed' })
  await h.restart()
  expect(existsSync(join(cwd, 'executed'))).toBe(false)
  expect(existsSync(join(historical, 'metrics.json'))).toBe(false)
  expect(readFileSync(join(historical, 'runtime.jsonl'), 'utf8')).toBe('historical')
})

it('B07: recheck workspace ownership before writing a pending result', async () => {
  const { report, emit, read, cwd } = await fixture()
  await report('ready', false)
  const log = read('runtime.jsonl')
  writeFileSync(join(cwd, '.repos.tsv'), 'repo\tPR\tobservability\tmain\tbase\n')
  emit('tool/result', { turn: 1, step: 1, message: { toolCallId: 'call-0' } })
  expect(read('runtime.jsonl') === log).toBe(true)
})

integration('B04: a new grant on the same assignment cannot overwrite its earlier result', async () => {
  const { h, ticket, report, obs, metrics, replay, current, read, gate, sessionId } = await fixture()
  h.runtime.engine.bindThread(ticket.id, pull, true)
  await report('ready')
  const first = await metrics()
  obs('normal')
  writeFileSync(gate, JSON.stringify({ ticket: ticket.id }))
  await report('ready') // A second notification alone is not new work.
  expect(replay().segments).toHaveLength(1)
  h.runtime.receive(feishu('2', 'new work', { root_id: 'om_1', mentions: [] }))
  await h.runtime.idle()
  h.step(sessionId)
  await report('ready')
  const second = current().assignments[0]!.report!.at
  await vi.waitFor(() => expect(read('retrospective.md')).toContain(second))
  expect(replay().segments).toMatchObject([{ readyAt: first.readyAt }, { readyAt: second }])
})

integration('B01: retains both halves when the report result arrives before dispatch unwinds', async () => {
  const { h, sessionId, emit, metrics, replay } = await fixture()
  const call = { name: 'orchestrator_report', turn: 1, step: 1, callId: 'early' }
  emit('tool/call', call)
  await h.ctx.waterfall('tools/execute', { agent: { id: sessionId }, ...call } as never, (async () => {
    const result = await h.runTool(sessionId, call.name, { state: 'ready', summary: 'ready' })
    emit('tool/result', { ...call, message: { toolCallId: call.callId } })
    return result
  }) as never)
  await metrics()
  expect(replay().timeline.map((row: { kind: string }) => row.kind)).toEqual(expect.arrayContaining(['tool.end', 'tool.result']))
})

integration('B03: an already satisfied plan completes on thread closure without a ready report', async () => {
  const { h, ticket, current, metrics, replay } = await fixture()
  const sha = 'a'.repeat(40)
  h.runtime.engine.bindThread(ticket.id, pull, true)
  h.runtime.engine.recordAcceptance(ticket.id, { revision: 1, status: 'met', partial: false, sealed: true,
    changes: [], integrationRequired: false, items: [{ id: 'one', criterion: 'reviewable', repository: 'acme/widgets',
      endpoint: 'reviewable', revision: 1, status: 'met', pull: { repository: 'acme/widgets', number: 7, sha,
        draft: false, state: 'open', thread: 'github:7' },
      evidence: [{ kind: 'verification', receipt: 'checked', version: sha, id: 'one', revision: 1 }] }] })
  h.runtime.engine.threadClosed(pull, 'merged', new Date().toISOString())
  expect(current().ended?.outcome).toBe('completed')
  expect(await metrics()).toMatchObject({ outcome: 'completed', status: 'completed', readyAt: null, deliveryMs: null })
  expect(replay().sample.readyAt).toBeNull()
})

integration('B04/B08: permission renewal after two deliveries retains the new input clock', async () => {
  const { h, ticket, current, sessionId, gate, obs, report, metrics, read, replay } = await fixture()
  h.runtime.engine.bindThread(ticket.id, pull, true)
  await report('ready')
  const first = await metrics()
  for (const id of ['2', '3']) {
    if (id === '3') {
      obs('normal')
      writeFileSync(gate, JSON.stringify({ ticket: ticket.id }))
    }
    h.runtime.receive(feishu(id, 'new work', { root_id: 'om_1', mentions: [] }))
    await h.runtime.idle()
    h.step(sessionId)
    await vi.waitFor(() => expect(current().inputs.at(-1)).toMatchObject({ kind: 'trigger', readAt: expect.any(String) }))
    const input = current().inputs.at(-1)!
    await report('ready')
    const readyAt = current().assignments[0]!.report!.at
    await vi.waitFor(() => expect(read('retrospective.md')).toContain(readyAt))
    expect(JSON.parse(read('metrics.json'))).toMatchObject({ readyAt, startedAt: input.kind === 'trigger' && input.readAt })
  }
  expect(replay().sample.readyAt).toBe(first.readyAt)
})

integration('B04: an expired report result must not enter a later observation', async () => {
  const { h, ticket, sessionId, report, metrics, emit, read } = await fixture()
  h.runtime.engine.bindThread(ticket.id, pull, true)
  await report('ready', false)
  expect((await metrics()).issues).toContain('missing_tail')
  h.runtime.receive(feishu('2', 'new work', { root_id: 'om_1', mentions: [] }))
  await h.runtime.idle()
  h.step(sessionId)
  await report('progress')
  const before = read('runtime.jsonl')
  emit('tool/result', { turn: 1, step: 1, message: { toolCallId: 'call-0' } })
  expect(read('runtime.jsonl') === before).toBe(true)
})

it.runIf(source && process.getuid?.() !== 0)('B05: a temporarily unreadable grant does not discard recovery', async () => {
  const { h, report, dir, metrics, current } = await fixture()
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await report('ready', false)
  chmodSync(dir, 0)
  try {
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining(current().id)), { timeout: 2000 })
  } finally { chmodSync(dir, 0o700) }
  await h.restart()
  expect(await metrics()).toMatchObject({ readyAt: current().assignments[0]!.report!.at })
})

integration('B07: a delivery in Normal cannot supply the next authorized start time', async () => {
  const { h, ticket, sessionId, obs, report, gate, metrics, current, read, replay } = await fixture()
  h.runtime.engine.bindThread(ticket.id, pull, true)
  await report('ready')
  const first = await metrics()
  obs('normal')
  for (const id of ['2', '3']) {
    if (id === '3') writeFileSync(gate, JSON.stringify({ ticket: ticket.id }))
    h.runtime.receive(feishu(id, 'new work', { root_id: 'om_1', mentions: [] }))
    await h.runtime.idle()
    h.step(sessionId)
    await vi.waitFor(() => expect(current().inputs.at(-1)).toMatchObject({ readAt: expect.any(String) }))
    await report('ready')
  }
  const input = current().inputs.at(-1)!
  const readyAt = current().assignments[0]!.report!.at
  await vi.waitFor(() => expect(read('retrospective.md')).toContain(readyAt))
  expect(replay().segments).toMatchObject([{ readyAt: first.readyAt }, { readyAt, startedAt: input.kind === 'trigger' && input.readAt }])
})

it.runIf(source && process.getuid?.() !== 0)('B05: Python failing to open the entry point is not a rejected request', async () => {
  const { h, report, metrics, current } = await fixture()
  const file = join(realpathSync(h.directory), 'Projects/home-repo/.agents/skills/engineering-observability/scripts/finalize.py')
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  chmodSync(file, 0)
  try {
    await report('ready')
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining(current().id)))
  } finally { chmodSync(file, 0o600) }
  await h.restart()
  expect(await metrics()).toMatchObject({ readyAt: current().assignments[0]!.report!.at })
})

integration.each([...['episodes', 'progress', 'delegation'].map(name => `.agents/skills/engineering-observability/scripts/${name}.py`), delivery])('rejects a linked replay helper %s before Python can import it', async path => {
  const { h, report, dir, current } = await fixture()
  const helper = join(realpathSync(h.directory), 'Projects/home-repo', path)
  const copy = join(h.directory, 'copy.py')
  cpSync(helper, copy)
  expect(realpathSync(helper)).toBe(helper)
  unlinkSync(helper)
  symlinkSync(copy, helper)
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await report('ready')
  await vi.waitFor(() => expect(warning).toHaveBeenCalledWith(expect.stringContaining('workflow finalization pending')))
  expect(current().ended?.outcome).toBe('completed')
  expect(existsSync(join(dir, 'metrics.json'))).toBe(false)
})

integration('B07: a new input can itself authorize Debug for ongoing work', async () => {
  const { h, ticket, sessionId, obs, report, metrics, current, read, replay } = await fixture()
  h.runtime.engine.bindThread(ticket.id, pull, true)
  await report('ready')
  const first = await metrics()
  obs('normal')
  h.runtime.receive(feishu('2', 'work with permission', { root_id: 'om_1', mentions: [] }))
  await h.runtime.idle()
  h.step(sessionId)
  await vi.waitFor(() => expect(current().inputs.at(-1)).toMatchObject({ readAt: expect.any(String) }))
  const input = current().inputs.at(-1)!
  obs('resume', '--gap')
  await report('progress')
  await report('ready')
  const readyAt = current().assignments[0]!.report!.at
  await vi.waitFor(() => expect(read('retrospective.md')).toContain(readyAt))
  expect(replay().segments).toMatchObject([{ readyAt: first.readyAt },
    { readyAt, startedAt: input.kind === 'trigger' && input.readAt, partial: true }])
})
