import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ReleaseLedger } from '../src/app/release-ledger.ts'

const repository = 'Jack-OuCJ/widgets', at = '2026-12-15T01:00:00.000Z'
const grant = { ticketId: 'review', triggerId: 'original', receipt: 'receipt', repository, number: 42, sha: 'a'.repeat(40),
  source: 'local', actor: 'owner', at, target: '' }
let directory: string, ledger: ReleaseLedger, executable: string
const target = { repository, source: 'local', actors: ['owner'], target: '测试环境' }
function configure(...targets: (typeof target & { executable?: string })[]) {
  writeFileSync(join(directory, 'releases.json'), JSON.stringify({ targets: targets.map(entry => ({ executable, ...entry })) }))
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'release-ledger-'))
  ledger = new ReleaseLedger(directory)
  executable = join(directory, 'mock executor')
  writeFileSync(executable, `#!${process.execPath}\n`, { mode: 0o700 })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(directory, { recursive: true }) })

it('persists only the resolved grant and references, independent of the review and debug state', () => {
  expect(ledger.pending()).toEqual([])
  expect(readdirSync(directory)).toEqual(['mock executor'])
  configure(target)
  const receivedAt = '2026-12-15T01:00:02.000Z', checkedAt = '2026-12-15T01:00:07.000Z'
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(checkedAt)
  const input = { ...grant, receivedAt, text: 'sensitive message', meta: { password: 'secret' } }
  const result = ledger.grant(input)
  expect(result).toMatchObject({ ok: true, id: expect.any(String) })
  if (!result.ok) throw new Error(result.reason)
  const restarted = new ReleaseLedger(directory)
  expect(restarted.grant(grant)).toEqual(result)
  expect(restarted.pending()).toEqual([{ ...grant, id: result.id, target: '测试环境', status: 'waiting', receivedAt, checkedAt, persistedAt: checkedAt }])
  restarted.cancel(result.id, 'closed')
  const reportedAt = '2026-12-15T01:00:20.000Z'
  vi.setSystemTime('2026-12-15T01:00:40.000Z')
  expect(ledger.get(result.id)?.reportedAt).toBeUndefined()
  restarted.ack(result.id, { status: 'sent', sentAt: reportedAt })
  expect(ledger.get(result.id)).toMatchObject({ reportStatus: 'sent', reportedAt })
})

it('requires one authorized target, and never elevates a rejected or previously resolved reply on replay', () => {
  const deny = (triggerId: string, reason: string, changes = {}) => {
    expect(ledger.grant({ ...grant, triggerId, ...changes })).toEqual({ ok: false, reason })
  }
  deny('unset', 'unconfigured')
  configure({ ...target, executable: './untrusted' })
  deny('relative', 'invalid')
  configure(target, { ...target, target: 'production', actors: ['other'] })
  deny('unset', 'unconfigured')
  deny('actor', 'forbidden', { actor: 'not-listed' })
  deny('source', 'forbidden', { source: 'feishu' })
  deny('repository', 'unconfigured', { repository: 'other/widgets' })
  deny('production', 'forbidden', { target: 'production' })
  expect(ledger.grant(grant).ok).toBe(true)
  configure(target, { ...target, target: 'production' })
  deny('ambiguous', 'ambiguous')
  deny('original', 'replay', { target: 'production' })
  expect(ledger.pending().map(item => item.target)).toEqual(['测试环境'])
})

it('refuses mutable or redirected authority files and propagates persistence failures to the host', () => {
  configure(target)
  const config = join(directory, 'releases.json')
  chmodSync(config, 0o666)
  expect(ledger.grant(grant)).toEqual({ ok: false, reason: 'invalid' })
  chmodSync(config, 0o600)
  chmodSync(executable, 0o777)
  expect(ledger.grant({ ...grant, triggerId: 'program' })).toEqual({ ok: false, reason: 'invalid' })
  chmodSync(executable, 0o700)
  const redirected = mkdtempSync(join(directory, 'other-'))
  symlinkSync(config, join(redirected, 'releases.json'))
  const other = new ReleaseLedger(redirected)
  expect(other.grant(grant)).toEqual({ ok: false, reason: 'invalid' })
  chmodSync(redirected, 0o777)
  expect(() => other.grant({ ...grant, triggerId: 'unsafe' })).toThrow()
  expect(() => new ReleaseLedger(executable).grant(grant)).toThrow()
})

function authorize(overrides = {}) {
  const result = ledger.grant({ ...grant, ...overrides })
  if (!result.ok) throw new Error(result.reason)
  return result.id
}

it('retains channel-scoped withdrawals through restart, including same-time and delayed grants', () => {
  configure(target)
  const id = authorize(), other = authorize({ ticketId: 'other', triggerId: 'second' })
  ledger.revoke(grant)
  ledger = new ReleaseLedger(directory)
  expect(ledger.get(id)).toMatchObject({ status: 'cancelled', reason: 'revoked' })
  expect(ledger.get(other)?.status).toBe('waiting')
  expect(ledger.grant({ ...grant, triggerId: 'delayed' })).toEqual({ ok: false, reason: 'revoked' })
  ledger.ack(id, { status: 'dropped', sentAt: at })
  ledger.ack(id, { status: 'sent', sentAt: at })
  expect(ledger.get(id)?.reportStatus).toBe('dropped')
  expect(ledger.get(id)?.reportedAt).toBeUndefined()
  ledger.ack(other, { status: 'sent', sentAt: at })
  expect(ledger.pending().map(item => item.id)).toEqual([other])
  expect(ledger.get(id)?.status).toBe('cancelled')
  expect(ledger.grant({ ...grant, at: '2026-12-15T01:01:00Z', triggerId: 'fresh' }).ok).toBe(true)
})

const commit = 'b'.repeat(40), mergedAt = '2026-12-15T01:00:10.000Z'
it('retains the first merge observation but cannot queue until the host verifies the commit', async () => {
  configure(target)
  const id = authorize()
  const discoveredAt = '2026-12-15T01:00:11.000Z', queuedAt = '2026-12-15T01:00:24.000Z'
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(discoveredAt)
  ledger.discover(id)
  ledger = new ReleaseLedger(directory)
  vi.setSystemTime(queuedAt)
  ledger.discover(id)
  expect(await ledger.run(id)).toMatchObject({ status: 'waiting', discoveredAt })
  expect(ledger.get(id)?.executionId).toBeUndefined()
  expect(ledger.merged(id, commit, mergedAt)).toMatchObject({ status: 'queued', discoveredAt, queuedAt })
})

it('binds duplicate merge sources to one execution and keeps the first Ticket, pause and cancellation after restart', () => {
  configure(target, { ...target, target: 'production' })
  const id = authorize({ target: '测试环境' })
  const second = authorize({ target: '测试环境', triggerId: 'other', repository: repository.toLowerCase() })
  const separate = authorize({ target: 'production', triggerId: 'production' })
  const queued = ledger.merged(id, commit, mergedAt)
  expect(queued).toMatchObject({ status: 'queued', commit, mergedAt, executionId: expect.any(String),
    discoveredAt: expect.any(String), queuedAt: expect.any(String) })
  expect(ledger.merged(id, commit, mergedAt)).toEqual(queued)
  expect(ledger.merged(separate, commit, mergedAt).executionId).not.toBe(queued.executionId)
  ledger.bind(id, 'deploy-1')
  const restarted = new ReleaseLedger(directory)
  expect(restarted.merged(second, commit, mergedAt)).toMatchObject({ executionId: queued.executionId, deploymentTicketId: 'deploy-1' })
  expect(restarted.bind(second, 'deploy-2').deploymentTicketId).toBe('deploy-1')
  restarted.hold(second, 'busy')
  expect(ledger.get(second)).toMatchObject({ status: 'queued', reason: 'busy' })
  restarted.cancel(id, 'stopped')
  expect(ledger.merged(id, commit, mergedAt)).toMatchObject({ status: 'cancelled', reason: 'stopped' })
})

const startedAt = '2026-12-15T01:00:18.500Z'
function executor(action: string, delayReady = false) {
  writeFileSync(executable, `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const [command, payload] = process.argv.slice(2)
const input = JSON.parse(payload)
const { executionId } = input
function execute() {
  appendFileSync(__filename + '.log', JSON.stringify({ command, input, secret: process.env.RELEASE_TEST_PRIVATE }) + '\\n')
  const report = status => console.log(JSON.stringify({ executionId, status, startedAt: '${startedAt}' }))
  ${action}
}
if (command === 'start') {
  let permission = ''
  process.stdin.setEncoding('utf8').on('data', data => { permission += data })
  process.stdin.on('end', () => { if (permission === 'GO\\n') execute() })
  const ready = () => process.stdout.write('READY\\n')
  if (${delayReady}) {
    const watcher = require('node:fs').watch(__dirname, (_, name) => {
      if (name === 'resume') { watcher.close(); ready() }
    })
    appendFileSync(__filename + '.preparing', '')
  } else ready()
} else execute()`)
}
function calls() {
  return readFileSync(executable + '.log', 'utf8').trim().split('\n').map(line => JSON.parse(line))
}
function queue(overrides = {}) {
  const id = authorize(overrides)
  ledger.merged(id, commit, mergedAt)
  ledger.bind(id, 'deployment')
  return id
}

it('replaces only the expected queued Ticket after fresh consent, preserving the execution key and cancelled binding', async () => {
  configure(target)
  const first = queue()
  ledger.cancel(first, 'stopped')
  const next = queue({ triggerId: 'fresh', at: '2026-12-15T01:00:30Z' })
  const { executionId } = ledger.get(first)!
  expect(ledger.rebind(first, 'deployment', 'invalid').deploymentTicketId).toBe('deployment')
  expect(ledger.rebind(next, 'deployment', grant.ticketId).deploymentTicketId).toBe('deployment')
  expect(ledger.rebind(next, 'deployment', 'fresh-deploy')).toMatchObject({ executionId, deploymentTicketId: 'fresh-deploy' })
  expect(ledger.rebind(next, 'deployment', 'stale').deploymentTicketId).toBe('fresh-deploy')
  expect(ledger.get(first)?.deploymentTicketId).toBe('deployment')
  executor(`console.log(JSON.stringify({ executionId, status:'unknown' }))`)
  await ledger.run(next)
  expect(ledger.rebind(next, 'fresh-deploy', 'unexpected')).toMatchObject({ status: 'unknown', deploymentTicketId: 'fresh-deploy' })
})

it('cannot launch without a deployment Ticket or after abort, revocation, stop, or policy changes', async () => {
  configure(target)
  executor("report('succeeded')")
  const id = authorize()
  expect((await ledger.run(id)).status).toBe('waiting')
  ledger.merged(id, commit, mergedAt)
  ledger.bind(id, grant.ticketId)
  expect((await ledger.run(id)).status).toBe('queued')
  ledger.bind(id, 'deployment')
  expect((await ledger.run(id, AbortSignal.abort())).status).toBe('queued')
  const stop = queue({ ticketId: 'second', triggerId: 'stop' })
  const denied = queue({ ticketId: 'third', triggerId: 'denied' })
  ledger.revoke(grant)
  ledger.cancel(stop, 'stopped')
  configure({ ...target, actors: ['other'] })
  expect(await ledger.run(id)).toMatchObject({ status: 'cancelled', reason: 'revoked' })
  expect(await ledger.run(stop)).toMatchObject({ status: 'cancelled', reason: 'stopped' })
  expect(await ledger.run(denied)).toMatchObject({ status: 'cancelled', reason: 'forbidden' })
  expect(readdirSync(directory)).not.toContain('mock executor.log')
})

it('withholds GO when the original requester revokes during side-effect-free preparation', async () => {
  configure(target)
  executor("report('succeeded')", true)
  const id = queue()
  const pending = ledger.run(id)
  await vi.waitFor(() => expect(readdirSync(directory)).toContain('mock executor.preparing'), { timeout: 3000 })
  new ReleaseLedger(directory).revoke(grant)
  writeFileSync(join(directory, 'resume'), '')
  const result = await pending
  expect(readdirSync(directory)).not.toContain('mock executor.log')
  expect(result).toMatchObject({ status: 'cancelled', reason: 'revoked' })
})

it.each(['denied', 'error', 'configuration'])('rechecks host admission and local authority at READY: %s', async mode => {
  configure(target)
  executor("report('succeeded')")
  const id = queue()
  const admitted = vi.fn(() => {
    if (mode === 'error') throw new Error('private error')
    if (mode === 'configuration') configure({ ...target, actors: ['other'] })
    return mode !== 'denied'
  })
  const result = await ledger.run(id, undefined, admitted)
  expect(readdirSync(directory)).not.toContain('mock executor.log')
  expect(admitted).toHaveBeenCalledOnce()
  expect(result.status).toBe(mode === 'configuration' ? 'cancelled' : 'queued')
})

it('cannot send GO after shutdown during the final permission check', async () => {
  configure(target)
  executor("report('succeeded')")
  const stop = new AbortController()
  const result = await ledger.run(queue(), stop.signal, () => { stop.abort(); return true })
  expect(result.status).toBe('unknown')
  expect(readdirSync(directory)).not.toContain('mock executor.log')
})

it('rejects a start receipt that bypassed READY and GO', async () => {
  configure(target)
  writeFileSync(executable, `#!${process.execPath}
const { executionId } = JSON.parse(process.argv[3])
console.log(JSON.stringify({ executionId, status: 'succeeded', startedAt: '${startedAt}' }))`)
  expect((await ledger.run(queue())).status).toBe('unknown')
})

it('atomically starts the bound execution once, exposing only the target and native start time', async () => {
  configure(target)
  const snapshot = { at: mergedAt, healthy: true, workerFree: false, resourceFree: true }
  executor(`console.log(JSON.stringify({ executionId, status: 'succeeded', startedAt: '${startedAt}', snapshot: ${JSON.stringify(snapshot)} }))`)
  const id = queue(), other = queue({ triggerId: 'other' })
  const restarted = new ReleaseLedger(directory)
  const { executionId } = ledger.get(id)!
  vi.stubEnv('RELEASE_TEST_PRIVATE', 'credential')
  await Promise.all([ledger.run(id), restarted.run(other)])
  expect(await restarted.run(id)).toMatchObject({ status: 'succeeded', startedAt, snapshot })
  expect(calls()).toEqual([{ command: 'start', input: { executionId, repository, number: 42, commit, mergedAt, target: '测试环境' } }])
  ledger.ack(id, { status: 'sent' })
  expect(restarted.get(id)?.reportedAt).toBeUndefined()
  expect(restarted.pending().map(item => item.id)).toEqual([other])
  expect(restarted.get(other)?.status).toBe('succeeded')
})

it('does not let a cancelled source claim the operation from another independent grant', async () => {
  configure(target)
  executor("report('succeeded')")
  const id = queue(), other = queue({ triggerId: 'other', ticketId: 'other-review' })
  ledger.revoke(grant)
  const [cancelled, authorized] = await Promise.all([ledger.run(id), ledger.run(other)])
  expect(cancelled.status).toBe('cancelled')
  expect(authorized.status).toBe('succeeded')
  expect(calls().map(call => call.command)).toEqual(['start'])
})

it('does not infer capacity at merge time from a start-time snapshot', async () => {
  configure(target)
  executor(`console.log(JSON.stringify({ executionId, status:'succeeded', startedAt:'${startedAt}',
    snapshot: { at: '${startedAt}', healthy: true, workerFree: true, resourceFree: true } }))`)
  const result = await ledger.run(queue())
  expect(result.status).toBe('succeeded')
  expect(result.snapshot).toBeUndefined()
})

it('queries a lost start receipt across restart without trusting unverified output or retrying', async () => {
  configure(target)
  executor(`console.error('private diagnostic'); console.log('private payload'); process.exit(9)`)
  const id = queue()
  const unknown = await ledger.run(id)
  expect(unknown.status).toBe('unknown')
  expect(JSON.stringify(unknown)).not.toContain('private')
  ledger = new ReleaseLedger(directory)
  executor(`console.log(JSON.stringify({executionId:'other',status:'succeeded',startedAt:'${startedAt}'}))`)
  expect((await ledger.run(id)).status).toBe('unknown')
  executor("report('running')")
  expect(await ledger.run(id)).toMatchObject({ status: 'running', startedAt })
  ledger.revoke(grant)
  executor("report('failed')")
  const denied = vi.fn(() => false)
  expect(await ledger.run(id, undefined, denied)).toMatchObject({ status: 'failed', startedAt })
  expect(denied).not.toHaveBeenCalled()
  expect(calls().map(call => call.command)).toEqual(['start', 'status', 'status', 'status'])
})

it('retains the real start time through a lost result and rejects contradictory or stale status', async () => {
  configure(target)
  const id = queue()
  executor("report('running')")
  expect(await ledger.run(id)).toMatchObject({ status: 'running', startedAt })
  executor(`console.log(JSON.stringify({ executionId, status: 'unknown' }))`)
  expect(await ledger.run(id)).toMatchObject({ status: 'unknown', startedAt })
  executor(`console.log(JSON.stringify({ executionId, status: 'not_started' }))`)
  expect(await ledger.run(id)).toMatchObject({ status: 'unknown', startedAt })
  executor("report('succeeded')")
  expect(await ledger.run(id)).toMatchObject({ status: 'succeeded', startedAt })
  expect(calls().map(call => call.command)).toEqual(['start', 'status', 'status', 'status'])
})

it.each(['valid', 'revoke', 'stop', 'forbidden'])('queries authoritative non-start before rechecking a %s grant', async mode => {
  configure(target)
  executor(`console.log(JSON.stringify({ executionId, status: 'not_started' }))`)
  const id = queue()
  expect((await ledger.run(id)).status).toBe('unknown')
  if (mode === 'stop') ledger.cancel(id, 'stopped')
  if (mode === 'revoke') ledger.revoke(grant)
  if (mode === 'forbidden') configure({ ...target, actors: ['other'] })
  ledger = new ReleaseLedger(directory)
  expect(ledger.get(id)?.status).toBe('unknown')
  expect((await ledger.run(id)).status).toBe(mode === 'valid' ? 'queued' : 'cancelled')
  configure(target)
  executor("report('succeeded')")
  await ledger.run(id)
  expect(calls().map(call => call.command)).toEqual(mode === 'valid' ? ['start', 'status', 'start'] : ['start', 'status'])
})
