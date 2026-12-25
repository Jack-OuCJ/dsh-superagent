import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { startRuntime } from './fixtures/host.ts'

let host: Awaited<ReturnType<typeof startRuntime>>
beforeEach(async () => { host = await startRuntime() })
afterEach(async () => { await host.stop() })

function save(number: number, suffix?: string) {
  const id = number.toString(16).padEnd(32, 'a'), at = '2026-12-12T00:00:00Z'
  const name = `sync-upstream-rc5-${suffix ?? id.slice(0, 12)}`, directory = join(host.directory, 'work', name)
  const ticket: Ticket = { id, title: '同步正式版', decisionId: 'decision', createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', actor: { source: 'local', id: 'owner' }, scope: 'local', policyVersion: '1',
      basis: { via: 'addressed', addressed: 'direct' } },
    origin: { triggerId: 'request', triggerIds: ['request'] }, inputs: [],
    execution: { directory, name, branch: 'feat/sync', assignment: 'Test' },
    channels: [], undelivered: [], assignments: [], ended: { at, outcome: 'completed', by: 'executor' } }
  host.runtime.store.tickets.save(ticket)
  return { id, directory, name, session: `worker-${id}` }
}

it('registers the numbered short name or original title without touching the Worker title', async () => {
  const create = vi.spyOn(host.ctx.workspaceRegistry, 'create')
  const first = save(1), other = save(2, 'ffffffffffff')
  for (const { session, directory } of [first, other]) {
    await host.runtime.sessions.ensure(session, directory, '排查同步', 'worker')
    expect(host.controller.rename).toHaveBeenCalledWith({ sessionId: session, title: '排查同步' })
  }
  expect(create).toHaveBeenCalledWith(first.directory, '[Agent] #1 sync-upstream-rc5')
  expect(create).toHaveBeenCalledWith(other.directory, '[Agent] #2 同步正式版')
})

function registered(number: number) {
  const { session, directory, name } = save(number)
  const header = { id: session, cwd: directory, agentPreset: 'dsh-superagent-worker' }
  return { id: `workspace-${number}`, path: directory, title: `[Agent] ${name}`, sessionIds: [session], header,
    storedIds: undefined as string[] | undefined,
    async setTitle(title: string) {
      // DSH prunes unindexed members on every mutation, including a title change.
      this.storedIds = this.storedIds?.filter(id => this.sessionIds.includes(id))
      this.title = title
    } }
}

function attach(...items: ReturnType<typeof registered>[]) {
  const registry = { list: () => items, archivedSessionIds: items.map(item => item.header.id), pinnedSessionIds: ['personal'] }
  Object.assign(host.ctx.workspaceRegistry, registry)
  host.hooks.workspaceRecord = id => {
    const item = items.find(entry => entry.id === id)
    return item && { title: item.title, sessionIds: [...item.storedIds ?? item.sessionIds] }
  }
  const stat = async (id: string) => {
    const item = items.find(entry => entry.header.id === id)
    return item && { header: item.header }
  }
  Object.assign(host.ctx.sessionPersistence, { stat })
  return registry
}

it('numbers only uniquely owned archived defaults and reports the safe skips on startup', async () => {
  const archived = registered(1), correct = registered(2), manual = registered(3), conflict = registered(4)
  const shared = registered(5), other = registered(6), ordinary = registered(7), ambiguous = registered(8)
  save(9)
  const missing = save(10)
  host.runtime.store.tickets.save({ ...host.runtime.store.tickets.get(missing.id)!, execution: undefined })
  correct.title = '[Agent] #2 sync-upstream-rc5'
  manual.title = '我自己的项目'
  conflict.title = '[Agent] #61 sync-upstream-rc5'
  shared.sessionIds.push('personal')
  other.path = join(host.directory, 'somewhere-else')
  ordinary.header.agentPreset = 'standard'
  const duplicate = { ...ambiguous, id: 'another', sessionIds: ['another'] }
  const registry = attach(archived, correct, manual, conflict, shared, other, ordinary, ambiguous, duplicate)
  const before = structuredClone(registry.list().map(({ setTitle, ...item }) => item))
  const tickets = host.runtime.store.tickets.list()
  await host.restart()
  before[0]!.title = '[Agent] #1 sync-upstream-rc5'
  expect(registry.list().map(({ setTitle, ...item }) => item)).toEqual(before)
  expect(registry.archivedSessionIds).toContain(archived.header.id)
  expect(registry.pinnedSessionIds).toEqual(['personal'])
  expect(host.runtime.store.tickets.list()).toEqual(tickets)
  expect(host.agents.has(archived.header.id)).toBe(false)
  expect(existsSync(archived.path)).toBe(false)
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, compliant: 1, protected: 6, unavailable: 2, failed: 0, pending: 0 })
})

it('does not prune a hidden member even when only the Worker is indexed', async () => {
  const shared = registered(1), sole = registered(2), original = shared.title
  shared.storedIds = [shared.header.id, 'personal-without-header']
  Object.assign(shared, { getSessionHeaders: () => [shared.header] })
  attach(shared, sole)
  await host.restart()
  expect(shared.storedIds).toEqual([shared.header.id, 'personal-without-header'])
  expect(shared.title).toBe(original)
  expect(sole.title).toBe('[Agent] #2 sync-upstream-rc5')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ protected: 1, renamed: 1, pending: 0 })
})

it('waits for the open domain, then isolates unreadable or stale records and keeps the original identities', async () => {
  const retry = registered(1), failed = registered(2), stale = registered(3), replaced = registered(4)
  const items = [retry, failed, stale, replaced], before = items.map(item => item.title)
  attach(...items)
  const read = host.hooks.workspaceRecord!
  delete host.hooks.workspaceRecord
  await host.restart()
  expect(items.map(item => item.title)).toEqual(before)
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, failed: 4, pending: 4 })
  replaced.id = 'new-project'
  host.hooks.workspaceRecord = id => {
    if (id === failed.id) throw new Error('record unavailable')
    if (id === stale.id) return { title: '手动改名', sessionIds: stale.sessionIds }
    return read(id)
  }
  await host.restart()
  expect(items.map(item => item.title)).toEqual(['[Agent] #1 sync-upstream-rc5', ...before.slice(1)])
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, protected: 1, failed: 2, pending: 2 })
  host.hooks.workspaceRecord = id => id === retry.id ? { title: '另一个名字', sessionIds: retry.sessionIds } : read(id)
  stale.title = '手动改名'
  await host.restart()
  expect(failed.title).toBe('[Agent] #2 sync-upstream-rc5')
  expect(stale.title).toBe('手动改名')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, compliant: 0, protected: 2, failed: 1, pending: 0 })
})

it('isolates a missing environment and an unreadable projection without losing their durable identities', async () => {
  const healthy = registered(1), detached = registered(2), offline = registered(3)
  const path = detached.path, original = detached.title
  attach(healthy, detached, offline)
  Object.defineProperty(detached, 'path', { configurable: true, get() { throw new Error('environment missing') } })
  Object.defineProperty(offline, 'sessionIds', { configurable: true, get() { throw new Error('index offline') } })
  await host.restart()
  expect(healthy.title).toBe('[Agent] #1 sync-upstream-rc5')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, failed: 2, pending: 2 })
  Object.defineProperty(detached, 'path', { value: path })
  Object.defineProperty(offline, 'sessionIds', { value: [offline.header.id] })
  detached.id = 'replacement'
  await host.restart()
  expect(detached.title).toBe(original)
  expect(offline.title).toBe('[Agent] #3 sync-upstream-rc5')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, protected: 1, pending: 0 })
})

it('rechecks the unfiltered account and title synchronously after the header lookup', async () => {
  const shared = registered(1), edited = registered(2), offline = registered(3), unique = registered(4)
  const items = [shared, edited, offline, unique], original = items.map(item => item.title)
  attach(...items)
  const read = host.hooks.workspaceRecord!, lookedUp = new Set<string>()
  host.hooks.workspaceRecord = id => {
    if (lookedUp.has(id) && id === offline.id) throw new Error('record offline')
    if (lookedUp.has(id) && id === edited.id) return { sessionIds: edited.sessionIds, title: '手动改名' }
    return read(id)
  }
  Object.assign(host.ctx.sessionPersistence, { stat: async (id: string) => {
    const item = items.find(entry => entry.header.id === id)
    if (!item) return
    lookedUp.add(item.id)
    if (item === shared) item.storedIds = [id, 'unindexed']
    return { header: item.header }
  } })
  await host.restart()
  expect(shared.storedIds).toEqual([shared.header.id, 'unindexed'])
  expect(items.map(item => item.title)).toEqual([...original.slice(0, 3), '[Agent] #4 sync-upstream-rc5'])
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, protected: 1, pending: 2 })
})

it('rechecks registration, title, and exclusive ownership after an asynchronous identity lookup', async () => {
  const shared = registered(1), replaced = registered(2), manual = registered(3), duplicate = registered(4)
  const other = save(5)
  const ticket = host.runtime.store.tickets.get(other.id)!
  host.runtime.store.tickets.save({ ...ticket, execution: { ...ticket.execution!, directory: duplicate.path } })
  const registry = attach(shared, replaced, manual, duplicate)
  const before = registry.list().map(item => item.title)
  Object.assign(host.ctx.sessionPersistence, { stat: async (id: string) => {
    const item = registry.list().find(entry => entry.header.id === id)
    if (item === shared) item.sessionIds.push('personal')
    if (item === replaced) registry.list()[1] = { ...item, id: 'replacement' }
    if (item === manual) item.title = '手动改名'
    return item && { header: item.header }
  } })
  await host.restart()
  expect([shared.title, replaced.title, manual.title, duplicate.title]).toEqual([before[0], before[1], '手动改名', before[3]])
  expect(registry.list()[1]?.title).toBe(before[1])
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, protected: 5 })
})

it('retries partial failures only for the original entity and does not reclaim a manually restored legacy title', async () => {
  const done = registered(1), changed = registered(2), moved = registered(3), retry = registered(4), interrupted = registered(5)
  const registry = attach(done, changed, moved, retry, interrupted)
  const legacy = done.title, replacementTitle = moved.title
  for (const item of [changed, moved, retry]) vi.spyOn(item, 'setTitle').mockRejectedValueOnce(new Error('host unavailable'))
  vi.spyOn(interrupted, 'setTitle').mockImplementationOnce(async title => {
    interrupted.title = title
    throw new Error('connection lost after durable write')
  })
  await host.restart()
  expect(done.title).toBe('[Agent] #1 sync-upstream-rc5')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, failed: 4, pending: 4 })
  done.title = legacy
  changed.title = '自定义名称'
  registry.list()[2] = { ...moved, id: 'replacement', async setTitle(title: string) { this.title = title } }
  await host.restart()
  expect(registry.list().map(item => item.title)).toEqual([legacy, '自定义名称', replacementTitle, '[Agent] #4 sync-upstream-rc5', '[Agent] #5 sync-upstream-rc5'])
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, compliant: 1, protected: 3, failed: 0, pending: 0 })
  await host.restart()
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, compliant: 2, protected: 3, failed: 0, pending: 0 })
})

it('remembers a numbered title observed after a failed write even if another read-back fails', async () => {
  const observed = registered(1), unreadable = registered(2), legacy = observed.title
  attach(observed, unreadable)
  vi.spyOn(observed, 'setTitle').mockImplementationOnce(async title => {
    observed.title = title
    throw new Error('lost reply after commit')
  })
  vi.spyOn(unreadable, 'setTitle').mockImplementationOnce(async () => {
    Object.defineProperty(unreadable, 'title', { configurable: true, get() { throw new Error('offline') } })
    throw new Error('write unavailable')
  })
  await host.restart()
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, compliant: 0, failed: 2, pending: 2 })
  expect(observed.title).toBe('[Agent] #1 sync-upstream-rc5')
  observed.title = legacy
  Object.defineProperty(unreadable, 'title', { value: '[Agent] sync-upstream-rc5-2aaaaaaaaaaa', writable: true })
  await host.restart()
  expect(observed.title).toBe(legacy)
  expect(unreadable.title).toBe('[Agent] #2 sync-upstream-rc5')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, protected: 1, failed: 0, pending: 0 })
})

it('persists the full pending identity set before the first write and stops scheduling writes at shutdown', async () => {
  const items = [registered(1), registered(2), registered(3)]
  attach(...items)
  const writing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let first: typeof items[number] | undefined
  for (const item of items) item.setTitle = async title => {
    if (!first) { first = item; writing.resolve(); await release.promise }
    item.title = title
  }
  await host.runtime.stop()
  host.agents.clear()
  const runtime = host.openRuntime()
  await writing.promise
  const stopping = runtime.stop()
  release.resolve()
  await Promise.all([runtime.ready, stopping])
  expect(await runtime.workspaceNumbering).toMatchObject({ renamed: 1, pending: 2, failed: 0 })
  const remaining = items.filter(item => item !== first)
  expect(remaining.every(item => !item.title.includes('#'))).toBe(true)
  remaining[0]!.id = 'another-workspace'
  await host.restart()
  expect(remaining[0]!.title).not.toContain('#')
  expect(remaining[1]!.title).toContain('#')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ compliant: 1, renamed: 1, protected: 1, pending: 0 })
})

it('does not reclaim a new registration when the user chooses the old default before first restart', async () => {
  const item = registered(1), original = item.title
  attach(item)
  Object.assign(host.ctx.workspaceRegistry, { create: async (path: string, title: string) => {
    if (path !== item.path) return { id: path }
    item.title = title
    return item
  } })
  await host.runtime.sessions.ensure(item.header.id, item.path, '排查同步', 'worker')
  expect(item.title).toBe('[Agent] #1 sync-upstream-rc5')
  item.title = original
  await host.restart()
  expect(item.title).toBe(original)
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, protected: 1 })
})

it('defers an unavailable registry or a queued host edit; indexed headers suffice without loading Session history', async () => {
  const first = registered(1), second = registered(2)
  const registry = attach(first, second)
  for (const item of [first, second]) Object.assign(item, { getSessionHeaders: () => [item.header] })
  Object.assign(host.ctx.sessionPersistence, { stat: () => { throw new Error('unexpected persistence access') } })
  Object.assign(host.ctx.workspaceRegistry, { list: () => { throw new Error('unavailable') } })
  await host.restart()
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, failed: 2, pending: 2 })
  Object.assign(host.ctx.workspaceRegistry, registry)
  Object.assign(second, { hasPendingWrites: true })
  await host.restart()
  expect(first.title).toBe('[Agent] #1 sync-upstream-rc5')
  expect(second.title).not.toContain('#')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, failed: 0, pending: 1 })
  Object.assign(second, { hasPendingWrites: false, title: '个人工作区' })
  await host.restart()
  expect(second.title).toBe('个人工作区')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ compliant: 1, protected: 1, pending: 0 })
})

it('reports a failed verification without reopening a completed rename when the registry or title becomes unreadable', async () => {
  const item = registered(1), registry = attach(item)
  await host.restart()
  const numbered = item.title
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, pending: 0 })
  Object.assign(host.ctx.workspaceRegistry, { list: () => { throw new Error('offline') } })
  await host.restart()
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, compliant: 0, failed: 1, pending: 0 })
  Object.assign(host.ctx.workspaceRegistry, registry)
  Object.defineProperty(item, 'title', { configurable: true, get() { throw new Error('title unavailable') } })
  await host.restart()
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, compliant: 0, failed: 1, pending: 0 })
  Object.defineProperty(item, 'title', { value: numbered, writable: true })
  await host.restart()
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, compliant: 1, failed: 0, pending: 0 })
})

it('isolates a host title read failure without losing the failed registration identity', async () => {
  const available = registered(1), unavailable = registered(2), original = unavailable.title
  attach(available, unavailable)
  Object.defineProperty(unavailable, 'title', { configurable: true, get() { throw new Error('offline') } })
  await host.restart()
  expect(available.title).toBe('[Agent] #1 sync-upstream-rc5')
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, failed: 1, pending: 1 })
  Object.defineProperty(unavailable, 'title', { value: original, writable: true })
  unavailable.id = 'replacement'
  await host.restart()
  expect(unavailable.title).toBe(original)
  expect(await host.runtime.workspaceNumbering).toMatchObject({ compliant: 1, protected: 1, pending: 0 })
})

it('binds an unindexed Worker by durable identity and rechecks user edits and replacements once the index returns', async () => {
  const retry = registered(1), manual = registered(2), replaced = registered(3), original = replaced.title
  const items = [retry, manual, replaced]
  for (const item of items) {
    item.storedIds = [item.header.id]
    item.sessionIds = []
    Object.assign(item, { getSessionHeaders: () => item.sessionIds.length ? [item.header] : [] })
  }
  attach(...items)
  await host.restart()
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, protected: 0, pending: 3 })
  expect(items.map(item => item.storedIds)).toEqual(items.map(item => [item.header.id]))
  manual.title = '保留我自己的名字'
  replaced.id = 'replacement'
  for (const item of items) item.sessionIds = [item.header.id]
  await host.restart()
  expect(items.map(item => item.title)).toEqual(['[Agent] #1 sync-upstream-rc5', '保留我自己的名字', original])
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 1, protected: 2, pending: 0 })
  retry.sessionIds = []
  await host.restart()
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, compliant: 0, protected: 2, pending: 0 })
})

it('retries temporarily missing indexed and persisted headers, but protects a confirmed non-Worker', async () => {
  const indexed = registered(1), persisted = registered(2), personal = registered(3)
  personal.header.agentPreset = 'standard'
  const original = personal.title
  let available = false
  Object.assign(indexed, { getSessionHeaders: () => available ? [indexed.header] : [] })
  attach(indexed, persisted, personal)
  Object.assign(host.ctx.sessionPersistence, { stat: async (id: string) => {
    if (id === personal.header.id) return { header: personal.header }
    if (available && id === persisted.header.id) return { header: persisted.header }
  } })
  await host.restart()
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 0, protected: 1, pending: 2 })
  available = true
  await host.restart()
  expect([indexed.title, persisted.title, personal.title]).toEqual(['[Agent] #1 sync-upstream-rc5', '[Agent] #2 sync-upstream-rc5', original])
  expect(await host.runtime.workspaceNumbering).toMatchObject({ renamed: 2, protected: 1, failed: 0, pending: 0 })
})

it('never treats a missing identity, child header, or a same-name project at another path as a Worker', async () => {
  const unnamed = registered(1), child = registered(2), mismatched = registered(3), other = registered(4)
  unnamed.id = ''
  Object.assign(child.header, { parentSession: 'personal' })
  mismatched.header.cwd = host.directory
  other.title = unnamed.title
  other.path = join(host.directory, 'elsewhere')
  const items = [unnamed, child, mismatched, other], before = items.map(item => item.title)
  attach(...items)
  await host.restart()
  expect(items.map(item => item.title)).toEqual(before)
  expect(await host.runtime.workspaceNumbering).toMatchObject({ protected: 4, renamed: 0, pending: 0 })
})
