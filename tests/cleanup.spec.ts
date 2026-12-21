import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Cleanup, type CleanupRequest, type Row } from '../src/app/cleanup.ts'
import type { Ticket, TicketOutcome } from '../src/core/model.ts'

const defaults = { enabled: false, cacheHours: 24, completedHours: 72, stoppedHours: 168, archiveHours: 168, intervalHours: 6 }
const enabled = { ...defaults, enabled: true }
const hour = 3_600_000
let directory: string, now: number, tickets: Ticket[], cleanup: Cleanup
function ticket(id: string, outcome: TicketOutcome, hours: number): Ticket {
  return { id, ended: { at: new Date(now - hours * hour).toISOString(), outcome, by: 'executor' },
    execution: { name: id, assignment: '', directory: `/work/${id}` } } as Ticket
}
const process = vi.fn(async ({ row, preview }: CleanupRequest): Promise<Row> => ({ ...row, result: preview ? 'planned' : 'done' }))
function create(available = () => true) {
  return new Cleanup({ directory, tickets: () => tickets, now: () => now, process, available })
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cleanup-'))
  now = Date.parse('2026-12-15T18:00:00+08:00')
  tickets = []
  process.mockReset()
  cleanup = create()
})
afterEach(async () => {
  await cleanup.stop()
  vi.useRealTimers()
  rmSync(directory, { recursive: true, force: true })
})

it('lists ended workspaces by their creation day and never by the end date', async () => {
  const closed = ticket('old', 'closed', 1), flat = ticket('flat', 'merged', 2), active = ticket('active', 'merged', 2)
  closed.execution!.directory = '/work/20261201/old'
  flat.createdAt = new Date(2026, 11, 2, 0, 1).toISOString()
  delete active.ended
  tickets = [closed, flat, active]
  expect((await cleanup.manualItems()).items).toMatchObject([
    { ticket: 'flat', day: '2026-12-02', directory: '/work/flat' }, { ticket: 'old', day: '2026-12-01' },
  ])
  expect(process).not.toHaveBeenCalled()
  expect(readdirSync(directory)).toEqual([])
})

it('binds manual removal to selected ended tickets only, independently of ordinary cleanup', async () => {
  tickets = ['selected', 'other', 'busy', 'changed', 'reopened'].map(id => ticket(id, 'closed', 1))
  const selected = ['selected', 'busy', 'changed', 'reopened']
  const executed: string[] = []
  process.mockImplementation(async ({ manual, row, preview, expected }) => {
    if (!manual || !row.manual) throw Error('expected manual request')
    if (preview) return row.ticket === 'busy' ? { ...row, action: 'skip', result: 'protected' } : { ...row, fingerprint: 'verified' }
    if (expected?.fingerprint !== 'verified') throw Error('missing scope')
    executed.push(row.ticket)
    return { ...row, action: 'archive', result: 'done' }
  })
  const normal = await cleanup.preview(defaults)
  expect(normal.rows.every(row => row.action === 'skip')).toBe(true)
  await expect(cleanup.manualRun(normal.token)).rejects.toThrow()
  await expect(cleanup.manualPreview([])).rejects.toThrow()
  await expect(cleanup.manualPreview(['selected', 'selected'])).rejects.toThrow()
  await expect(cleanup.manualPreview(['unknown'])).rejects.toThrow()
  const plan = await cleanup.manualPreview(selected)
  expect(plan.rows.map(r => r.ticket)).toEqual(selected)
  expect(plan.rows[0]).toMatchObject({ action: 'remove+archive', manual: true })
  expect(readdirSync(directory)).toEqual([])
  await expect(cleanup.run(plan.token)).rejects.toThrow()
  expect(() => cleanup.save(enabled, plan.token)).toThrow()
  tickets[3]!.execution!.directory = '/work/different'
  delete tickets[4]!.ended
  tickets.push(ticket('new', 'merged', 200))
  const { rows } = await cleanup.manualRun(plan.token)
  expect(executed).toEqual(['selected'])
  expect(rows.map(r => [r.ticket, r.result])).toEqual([['selected', 'done'], ['busy', 'protected'], ['changed', 'protected'], ['reopened', 'protected']])
  expect(cleanup.status().settings.enabled).toBe(false)
  expect(cleanup.status().history.every(row => row.manual)).toBe(true)
  expect((await cleanup.manualItems()).items.map(item => item.ticket)).not.toContain('selected')
  await expect(cleanup.manualRun(plan.token)).rejects.toThrow()
  const stale = await cleanup.manualPreview(['other'])
  now += 15 * 60_000
  await expect(cleanup.manualRun(stale.token)).rejects.toThrow()
})

it('skips a missing ticket without losing its siblings or accepting new ones in the batch', async () => {
  tickets = [ticket('gone', 'closed', 1), ticket('keep', 'completed', 2)]
  const { token } = await cleanup.manualPreview(['gone', 'keep'])
  tickets[0] = ticket('replacement', 'merged', 1)
  process.mockClear()
  const { rows } = await cleanup.manualRun(token)
  expect(rows).toMatchObject([{ ticket: 'gone', result: 'protected', action: 'skip' }, { ticket: 'keep', result: 'done' }])
  expect(process.mock.calls.map(([request]) => request.ticket.id)).toEqual(['keep'])
  expect(cleanup.status().history.map(row => row.ticket)).toEqual(['keep', 'gone'])
})

it('shows successful manual removals even when archiving fails, without double counting history', async () => {
  tickets = [ticket('chosen', 'stopped', 1)]
  process.mockImplementation(async ({ row, preview, audit }) => {
    if (preview) return { ...row, bytes: 56, totalBytes: 56 }
    audit({ action: 'remove', target: `${row.directory}/repo`, bytes: 50, result: 'done' })
    audit({ action: 'remove', target: row.directory, bytes: 6, result: 'done' })
    return { ...row, action: 'archive', result: 'failed', reason: 'offline' }
  })
  const { token } = await cleanup.manualPreview(['chosen'])
  const { rows } = await cleanup.manualRun(token)
  expect(rows).toMatchObject([{ action: 'remove', bytes: 56, result: 'done' }, { action: 'archive', bytes: 0, result: 'failed' }])
  expect(cleanup.status().history.map(item => item.bytes)).toEqual([0, 6, 50])
})

it('previews from the actual end time, oldest first, without updating files or tickets', async () => {
  expect(cleanup.status()).toEqual({ settings: defaults, history: [] })
  tickets = [ticket('cache', 'merged', 24), ticket('remove', 'completed', 72), ticket('stop', 'stopped', 168), ticket('drop', 'dropped', 72)]
  tickets[0]!.ended!.at = '2026-12-14T11:00:00+01:00'
  const before = structuredClone(tickets)
  now -= 1000
  const actions = async () => (await cleanup.preview(defaults)).rows.map(row => [row.ticket, row.action])
  expect(await actions()).toEqual([['stop', 'cache'], ['remove', 'cache'], ['drop', 'cache'], ['cache', 'skip']])
  now += 1000
  expect(await actions()).toEqual([['stop', 'remove+archive'], ['remove', 'remove'], ['drop', 'cache'], ['cache', 'cache']])
  expect(tickets).toEqual(before)
  expect(readdirSync(directory)).toEqual([])
})

it('persists only validated and previewed automatic settings, allowing disable when checks are unavailable', async () => {
  for (const edits of [{ cacheHours: 0 }, { stoppedHours: 169 }, { intervalHours: 597 }, { completedHours: 0.5 }, { enabled: 'false' }]) {
    await expect(cleanup.preview({ ...defaults, ...edits })).rejects.toThrow()
  }
  expect(() => cleanup.save(enabled)).toThrow()
  const { token } = await cleanup.preview(enabled)
  expect(() => cleanup.save({ ...enabled, cacheHours: 1 }, token)).toThrow()
  cleanup.save(enabled, (await cleanup.preview(enabled)).token)
  await cleanup.stop()
  cleanup = create(() => false)
  expect(cleanup.status().settings).toEqual(enabled)
  expect(() => cleanup.save(enabled, token)).toThrow()
  const preview = await cleanup.preview(enabled)
  expect(() => cleanup.save(enabled, preview.token)).toThrow()
  expect(cleanup.save(defaults).settings).toEqual(defaults)
})

it('requires a fresh one-use preview and never expands to new, reopened, rebound, protected or newly due tickets', async () => {
  tickets = ['safe', 'restored', 'reopened', 'moved', 'blocked'].map(id => ticket(id, 'merged', 80))
  tickets.push(ticket('aging', 'merged', 72 - 1 / 60))
  const expired = await cleanup.preview(defaults)
  now += 15 * 60_000
  await expect(cleanup.run(expired.token)).rejects.toThrow()
  const executed: string[] = []
  process.mockImplementation(async ({ preview, row, expected }) => {
    if (preview) return row.ticket === 'blocked' ? { ...row, result: 'protected', reason: 'dirty' } : { ...row, fingerprint: 'verified' }
    if (expected?.fingerprint !== 'verified') throw Error('missing scope')
    executed.push(row.ticket)
    return { ...row, result: 'done' }
  })
  tickets[5] = ticket('aging', 'merged', 72 - 1 / 60)
  const { token } = await cleanup.preview(defaults)
  tickets[1] = ticket('restored', 'merged', 75)
  delete tickets[2]!.ended
  tickets[3]!.execution!.root = '/other'
  tickets.push(ticket('new', 'merged', 75))
  now += 60_000
  const { rows } = await cleanup.run(token)
  expect(executed).toEqual(['safe'])
  expect(rows.filter(row => row.result === 'done').map(row => row.ticket)).toEqual(['safe'])
  expect(cleanup.status().history).toContainEqual(expect.objectContaining({ ticket: 'reopened', result: 'protected' }))
  await expect(cleanup.run(token)).rejects.toThrow()
})

async function manual() { return (await cleanup.run((await cleanup.preview(defaults)).token)).rows }
it('persists each worktree and workspace result; retries only archive and respects unarchive across restarts', async () => {
  tickets = [ticket('done', 'completed', 168)]
  const actions: string[] = []
  process.mockImplementation(async ({ row, preview, audit }) => {
    if (preview) return row
    actions.push(row.action)
    if (row.action === 'archive') return { ...row, result: 'done', target: 'worker' }
    audit({ action: 'remove', target: `${row.directory}/repo`, result: 'done', bytes: 10 })
    audit({ action: 'remove', target: row.directory, result: 'done', bytes: 0 })
    return { ...row, action: 'archive', result: 'failed', target: 'worker', reason: 'offline' }
  })
  expect(await manual()).toMatchObject([{ result: 'failed' }])
  await cleanup.stop()
  cleanup = create()
  expect(cleanup.status().history.map(row => row.target)).toEqual(['worker', '/work/done', '/work/done/repo'])
  expect(await manual()).toMatchObject([{ action: 'archive', result: 'done' }])
  await cleanup.stop()
  cleanup = create()
  expect(await manual()).toMatchObject([{ action: 'skip', bytes: 0 }])
  tickets = [ticket('done', 'completed', 169)]
  await manual()
  expect(actions).toEqual(['remove+archive', 'archive', 'remove+archive'])
})

it('merges startup scans, skips overlapping ticks, revokes permission on disable and waits on shutdown', async () => {
  vi.useFakeTimers()
  tickets = [ticket('first', 'merged', 80), ticket('second', 'stopped', 80)]
  await cleanup.start()
  expect(cleanup.status().history).toEqual([])
  cleanup.save(enabled, (await cleanup.preview(enabled)).token)
  await cleanup.stop()
  cleanup = create()
  const paused = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
  const attempts: string[] = []
  let permission = false
  process.mockImplementation(async ({ row, allowed }) => {
    attempts.push(row.ticket)
    permission = allowed()
    entered.resolve()
    await paused.promise
    return { ...row, result: allowed() ? 'done' : 'protected' }
  })
  const startup = cleanup.start()
  await entered.promise
  expect(permission).toBe(true)
  const concurrent = cleanup.start()
  await vi.advanceTimersByTimeAsync(6 * hour)
  cleanup.save(defaults)
  const stopped = cleanup.stop()
  paused.resolve()
  await stopped
  await Promise.all([startup, concurrent])
  expect(attempts).toEqual(['first'])
  cleanup = create()
  expect(cleanup.status().history).toMatchObject([{ ticket: 'first', result: 'protected' }])
  await vi.advanceTimersByTimeAsync(12 * hour)
  expect(attempts).toEqual(['first'])
})

it('keeps an interrupted tree removal retryable and does not expose raw errors or repeat successful cache removal', async () => {
  vi.useFakeTimers()
  tickets = [ticket('broken', 'stopped', 168), ticket('other', 'completed', 66)]
  await cleanup.start()
  cleanup.save(enabled, (await cleanup.preview(enabled)).token)
  process.mockImplementationOnce(async ({ row, audit }) => {
    audit({ action: 'remove', result: 'done', target: `${row.directory}/repo`, bytes: 99 })
    throw Error('private secret')
  })
  await vi.advanceTimersByTimeAsync(6 * hour - 1)
  expect(cleanup.status().history).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(cleanup.status().history).toMatchObject([
    { ticket: 'other', action: 'cache', result: 'done' }, { ticket: 'broken', result: 'failed' }, { target: '/work/broken/repo' },
  ])
  expect(JSON.stringify(cleanup.status())).not.toContain('private secret')
  expect(await manual()).toMatchObject([{ action: 'remove+archive' }, { action: 'skip', bytes: 0 }])
  now += 6 * hour
  expect(await manual()).toMatchObject([{ action: 'skip' }, { action: 'remove' }])
})

it('counts a successful workspace receipt once when the same result is returned at the end', async () => {
  tickets = [ticket('same', 'merged', 72)]
  process.mockImplementation(async ({ row, preview, audit }) => {
    if (preview) return row
    const step = { action: 'remove', target: row.directory, bytes: 42, result: 'done' } as const
    audit(step)
    return { ...row, ...step }
  })
  await manual()
  expect(cleanup.status().history.map(row => row.bytes)).toEqual([42])
})
