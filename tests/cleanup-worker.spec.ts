import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { Ticket } from '../src/core/model.ts'
import { Commands } from '../src/infra/commands.ts'
import { writeEnvironment } from '../src/infra/environment.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { vi } from 'vitest'
import type { DshExecutor } from '../src/executor/dsh.ts'
import { Store } from '../src/app/store.ts'
import { Cleanup, type Row } from '../src/app/cleanup.ts'
import { KV } from '../src/kv.ts'
import { CleanupWorker } from '../src/app/cleanup-worker.ts'
import { mkdir, mkdtemp, writeFile, readFile, rename, rmdir, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkedPulls, invokeWorkspace } from '../src/app/cleanup-workspace.ts'

it('rejects the whole ticket when a secondary pull reopened after a squash', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cleanup-pulls-'))
  const store = new Store(join(directory, 'state.sqlite'))
  const ticket = { channels: [], follows: ['github:12', 'github:acme/second:9'].map(thread => ({
    thread, own: true, closed: { at: '2026-12-09T00:00:00Z', outcome: 'merged' },
  })) } as Partial<Ticket>
  let open = false
  const deployment = testDeployment({ repository: 'acme/first', repositories: [{ repository: 'acme/second' }] })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const gh = vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => {
    const [, owner, repo, , number] = args[1]!.split('/')
    return { number: Number(number), state: open && number === '9' ? 'open' : 'closed', merged: true,
      base: { repo: { full_name: `${owner}/${repo}` } }, head: { sha: 'a'.repeat(40) } }
  })
  try {
    const check = () => checkedPulls(ticket as Ticket, store, commands)
    expect(await check()).toEqual(['acme/first', 'acme/second'].map((repository, index) => ({ repository,
      number: index ? 9 : 12, mergedHead: 'a'.repeat(40) })))
    open = true
    await expect(check()).rejects.toThrow()
  } finally { gh.mockRestore(); store.close(); rmSync(directory, { recursive: true }) }
})

describe('cleanup helper admission', () => {
  it('uses Worker credentials and withdraws permission when a message arrives during preflight', async ({ onTestFinished }) => {
    const home = await mkdtemp(join(tmpdir(), 'cleanup-admission-'))
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true }) })
    vi.stubEnv('GIT_DIR', 'operator'); vi.stubEnv('GH_TOKEN', 'fixture'); vi.stubEnv('HOME', home)
    await writeEnvironment(testDeployment({ stateDir: home }), [])
    const script = join(home, 'probe.py')
    await writeFile(script, `import sys, json, os, shutil
request=json.loads(sys.stdin.readline())
assert os.environ.get('GIT_CONFIG_GLOBAL') == os.path.join(os.environ['HOME'], 'worker-gitconfig')
assert 'GIT_DIR' not in os.environ and 'GH_TOKEN' not in os.environ
assert shutil.which('gh') == os.path.join(os.environ['HOME'], 'worker-bin', 'gh')
print('READY', flush=True)
if sys.stdin.readline() == 'GO\\n': open('deleted','w').close()
print(json.dumps(dict(ok=False,reason='protected',bytes=0,totalBytes=0,targets=[])))`)
    const request = { ticket: 'a'.repeat(32), root: join(home, 'work'), directory: join(home, 'work', 'test'),
      branch: 'test', preview: false, action: 'remove' as const, prs: [], removed: [], fingerprint: 'test' }
    await invokeWorkspace(script, request, home, () => false)
    await expect(readFile(join(home, 'deleted'))).rejects.toMatchObject({ code: 'ENOENT' })
    await invokeWorkspace(script, request, home, () => true)
    expect(await readFile(join(home, 'deleted'), 'utf8')).toBe('')
  })
})

// Exercise the real CLI protocol and audit store without accessing a workspace or a DSH profile.
async function tierScan(hours = 168) {
  const base = realpathSync(await mkdtemp(join(tmpdir(), 'cleanup-tier-')))
  const root = join(base, 'work'), id = 'a'.repeat(32), at = '2026-12-15T00:00:00Z'
  const name = `task-${id.slice(0, 12)}`, directory = join(root, name), session = `worker-${id}`
  const store = new Store(join(base, 'state.sqlite'))
  store.saveSettings({ executor: { directory: root } })
  store.tickets.save({ id, title: 'Offline', decisionId: 'decision', createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', actor: { source: 'local', id: 'owner' }, scope: 'local', policyVersion: '1',
      basis: { via: 'addressed', addressed: 'direct' } },
    origin: { triggerId: 'request', triggerIds: ['request'] }, inputs: [],
    execution: { directory, name, branch: 'feat/task', root, assignment: 'Test' }, channels: [], undelivered: [],
    assignments: [{ id: 'assignment', state: 'ended', createdAt: at, startedAt: at }], ended: { at, outcome: 'completed', by: 'executor' } })
  const ctx = new Context(), archivedSessionIds: string[] = [], archiveSession = vi.fn(async (id: string) => { archivedSessionIds.push(id) })
  const header = { id: session, cwd: directory, agentPreset: 'dsh-superagent-worker' }
  const sessionIds = [session], workspaces = [{ path: directory, sessionIds }]
  ctx.reflect.provide('workspaceRegistry', { list: () => workspaces,
    archivedSessionIds, registerSessionGuard: () => () => {}, archiveSession })
  ctx.reflect.provide('agents', new Map())
  const jobs: { owner: string; status: string }[] = []
  ctx.reflect.provide('jobs', { list: () => jobs })
  ctx.reflect.provide('subagents', { listDescendants: async () => [] })
  ctx.reflect.provide('sessionPersistence', { stat: async (value: string) => value === session ? { header } : undefined,
    open: async () => ({ header, read: async (offset: number) => ({ events: offset ? [] : [{ type: 'turn/end' }] }), [Symbol.asyncDispose]() {} }) })
  const executor = { cleanupBusy: () => false, tryCleanup: () => () => {} } as Partial<DshExecutor>
  const deployment = testDeployment({ stateDir: base })
  await writeEnvironment(deployment, [])
  const worker = new CleanupWorker(ctx, store, executor as DshExecutor, new Commands(() => deployment, {}, new AbortController().signal), () => true, base)
  const release = worker.install()
  const cleanup = new Cleanup({ directory: base, now: () => Date.parse(at) + hours * 3600_000,
    tickets: () => store.tickets.list(), process: request => worker.process(request) })
  onTestFinished(async () => {
    release(); await cleanup.stop(); store.close()
    expect(dirname(base)).toBe(realpathSync(tmpdir()))
    expect(basename(base)).toMatch(/^cleanup-tier-/)
    rmSync(base, { recursive: true })
  })
  await mkdir(join(base, 'scripts'))
  await writeFile(join(base, 'scripts/cleanup-workspace.py'), `import json, sys
req = json.loads(sys.stdin.readline())
if req.get('tiered') is not True:
    print(json.dumps(dict(ok=False, reason='缺少分级清理能力', bytes=0, totalBytes=0, targets=[])))
    sys.exit()
with open('plans') as f: plans = json.load(f)
reply = plans[req['action']]
after = reply.pop('afterStep', None)
if not req['preview']:
    print('READY', flush=True)
    assert sys.stdin.readline().strip() == 'GO'
    with open('approved', 'a') as f: print(req['action'], req['fingerprint'], file=f)
    reply['done'] = after is None
    if after:
        reply['bytes'] -= after['bytes']
        plans[req['action']] = after
        with open('plans', 'w') as f: json.dump(plans, f)
print(json.dumps(reply))`)
  const approved = join(base, 'scripts/approved')
  const setPlans = (remove: object, cache: object) => writeFile(join(base, 'scripts/plans'), JSON.stringify({ remove, cache }))
  const blocked = { ok: false, done: false, cacheOnly: true, reason: '保留交付证据', bytes: 0, totalBytes: 900, targets: [] }
  const cache = { ok: true, bytes: 12, totalBytes: 840, targets: [join(directory, 'repo/node_modules')], fingerprint: 'cache-plan', done: false }
  await setPlans(blocked, cache)
  const preview = () => cleanup.preview(cleanup.status().settings)
  return { cleanup, preview, approved, setPlans, blocked, cache, archiveSession, store, id, at, directory,
    worker, session, sessionIds, archivedSessionIds, workspaces, jobs }
}

async function manualScan() {
  const fixture = await tierScan(0)
  const { worker, id, directory, at, store, approved } = fixture
  const helper = join(dirname(approved), 'manual-workspace.py')
  await writeFile(helper, `import json, sys
req = json.loads(sys.stdin.readline())
assert req['action'] == 'remove' and req['manual'] is True and not req['prs']
assert req['confirm'] is not req['preview']
with open('manual-plans') as f: plans = json.load(f)
reply = plans[0]
if not req['preview']:
    assert req['fingerprint'] == reply['fingerprint']
    open('ready', 'w').close()
    print('READY', flush=True)
    assert sys.stdin.readline().strip() == 'GO'
    with open('approved', 'a') as f: print('manual', req['fingerprint'], file=f)
    reply['done'] = reply['targets'][0] == req['directory']
    if not reply['done']: reply['removed'] = [reply['targets'][0].split('/')[-1]]
    reply['bytes'] -= plans[1]['bytes']
    reply.update(reply.pop('receipt', {}))
    with open('manual-plans', 'w') as f: json.dump(plans[1:], f)
print(json.dumps(reply))`)
  const setManual = (...plans: object[]) => writeFile(join(dirname(helper), 'manual-plans'), JSON.stringify(plans))
  const final = { ok: true, manual: true, done: false, bytes: 40, totalBytes: 40, fingerprint: 'final',
    targets: [directory], targetFingerprints: ['f'.repeat(64)], recovery: 'bound' }
  const missing = { ok: true, manual: true, done: true, missing: true, bytes: 0, totalBytes: 0,
    targets: [], targetFingerprints: [], fingerprint: 'gone' }
  await setManual(final, missing)
  const audit = vi.fn()
  const row: Row = { ticket: id, endedAt: at, at, status: 'completed', directory, action: 'remove+archive',
    result: 'planned', bytes: 0, totalBytes: 0, manual: true }
  const process = (expected?: Row, action: Row['action'] = row.action) => worker.process({ ticket: store.tickets.get(id)!,
    row: { ...row, action }, manual: true, preview: !expected, expected, allowed: () => !!expected, audit })
  return { ...fixture, helper, setManual, final, missing, audit, process, row }
}

it('manually removes and archives a just-ended ticket without pull credentials or a cache fallback', async () => {
  const { process, store, id, at, approved, audit, directory, session, archiveSession, preview } = await manualScan()
  store.tickets.save({ ...store.tickets.get(id)!, follows: [{ thread: 'github:12', own: true }] })
  expect((await preview()).rows).toMatchObject([{ result: 'waiting' }])
  const planned = await process()
  expect(planned).toMatchObject({ manual: true, action: 'remove+archive', bytes: 40, result: 'planned' })
  expect(existsSync(approved)).toBe(false)
  expect(await process(planned)).toMatchObject({ action: 'archive', result: 'done', target: session })
  expect(await readFile(approved, 'utf8')).toBe('manual final\n')
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'remove', result: 'done', bytes: 40, target: directory }))
  expect(archiveSession).toHaveBeenCalledWith(session)
  expect(store.get(KV.cleanup.removed(id))).toBe(at)
})

it('requires a matching manual receipt or confirmed recovery before recording completion', async () => {
  const { cleanup, id, approved, store, at, archiveSession, setManual, final, missing } = await manualScan()
  const run = async () => (await cleanup.manualRun((await cleanup.manualPreview([id])).token)).rows
  await setManual({ ...final, receipt: { targetFingerprints: ['e'.repeat(64)] } }, missing)
  expect(await run()).toMatchObject([{ action: 'remove', result: 'failed' }])
  expect(store.get(KV.cleanup.cleared(id))).toBeUndefined()
  expect(store.get(KV.cleanup.recovery(id, at))).toBe('bound')
  expect(await run()).toMatchObject([{ action: 'skip', result: 'protected' }])
  expect(archiveSession).not.toHaveBeenCalled()
  await setManual({ ...missing, recovered: true, removed: [] })
  expect(await run()).toMatchObject([{ action: 'remove', result: 'done', bytes: 0 }, { action: 'archive', result: 'done', bytes: 0 }])
  expect(store.get(KV.cleanup.cleared(id))).toBe(at)
  expect(store.get(KV.cleanup.recovery(id, at))).toBeUndefined()
  expect(await readFile(approved, 'utf8')).toBe('manual final\n')
})

it.each(['rejected', 'not archived'])('retries only manual archiving if the host is %s after removal', async scenario => {
  const { cleanup, id, approved, store, at, archiveSession } = await manualScan()
  if (scenario === 'rejected') archiveSession.mockRejectedValueOnce(new Error('offline'))
  else archiveSession.mockResolvedValueOnce(undefined)
  const run = async () => (await cleanup.manualRun((await cleanup.manualPreview([id])).token)).rows
  expect(await run()).toMatchObject([{ action: 'remove', result: 'done', bytes: 40 }, { action: 'archive', result: 'failed', bytes: 0 }])
  expect(store.get(KV.cleanup.archived(id))).toBeUndefined()
  expect(store.get(KV.cleanup.removed(id))).toBe(at)
  expect(await run()).toMatchObject([{ action: 'archive', result: 'done' }])
  expect(await readFile(approved, 'utf8')).toBe('manual final\n')
  expect(archiveSession).toHaveBeenCalledTimes(2)
  expect(store.get(KV.cleanup.archived(id))).toBe(at)
})

it.each(['archived', 'unarchived', 'changed'])('binds manual deletion to the Worker archive state: %s', async scenario => {
  const { cleanup, id, approved, session, store, at, archivedSessionIds, archiveSession } = await manualScan()
  if (scenario === 'archived') archivedSessionIds.push(session)
  if (scenario === 'unarchived') store.set(KV.cleanup.archived(id), at)
  const { token } = await cleanup.manualPreview([id])
  if (scenario === 'changed') archivedSessionIds.push(session)
  const { rows } = await cleanup.manualRun(token)
  if (scenario === 'changed') {
    expect(rows).toMatchObject([{ action: 'skip', result: 'protected' }])
    expect(existsSync(approved)).toBe(false)
    return
  }
  expect(rows).toMatchObject([{ action: 'remove', result: 'done', bytes: 40 }, { action: 'archive', result: 'done', bytes: 0 }])
  expect(archivedSessionIds).toEqual([session])
  expect(archiveSession).toHaveBeenCalledTimes(scenario === 'archived' ? 0 : 1)
  expect(cleanup.status().history).toMatchObject([{ manual: true, action: 'archive', result: 'done' },
    { manual: true, action: 'remove', result: 'done', bytes: 40 }])
  expect(store.get(KV.cleanup.removed(id))).toBe(at)
})

it('protects a manual workspace containing an active job or another Session workspace', async () => {
  const { process, directory, jobs, session, workspaces, approved } = await manualScan()
  jobs.push({ owner: session, status: 'running' })
  expect(await process()).toMatchObject({ result: 'protected' })
  jobs.pop()
  const planned = await process()
  expect(planned.result).toBe('planned')
  workspaces.push({ path: join(directory, 'repo'), sessionIds: ['other'] })
  expect(await process(planned)).toMatchObject({ result: 'protected' })
  expect(existsSync(approved)).toBe(false)
})

it.each(['workspace', 'worktree', 'missing'])('rechecks another Session’s external workspace alias: %s', async scenario => {
  const { process, directory, workspaces, approved, archiveSession } = await manualScan()
  const tree = join(directory, 'repo'), alias = join(dirname(dirname(directory)), 'external')
  await mkdir(tree, { recursive: true })
  workspaces.push({ path: alias, sessionIds: ['other'] })
  const planned = await process()
  expect(planned.result).toBe('planned')
  if (scenario === 'missing') {
    expect(await process(planned)).toMatchObject({ result: 'done', action: 'archive' })
    return
  }
  await symlink(scenario === 'workspace' ? directory : tree, alias, 'dir')
  expect(await process(planned)).toMatchObject({ result: 'protected' })
  expect(await process()).toMatchObject({ result: 'protected' })
  expect(existsSync(approved)).toBe(false)
  expect(archiveSession).not.toHaveBeenCalled()
})

it('withdraws manual GO if the workspace becomes shared during preflight', async () => {
  const { process, worker, row, audit, store, id, approved, sessionIds, archiveSession } = await manualScan()
  const expected = await process()
  const allowed = () => {
    if (existsSync(join(dirname(approved), 'ready'))) sessionIds.push('other')
    return true
  }
  const result = await worker.process({ ticket: store.tickets.get(id)!, row, manual: true, preview: false, expected, allowed, audit })
  expect(result.result).not.toBe('done')
  expect(existsSync(approved)).toBe(false)
  expect(archiveSession).not.toHaveBeenCalled()
  expect(store.get(KV.cleanup.removed(id))).toBeUndefined()
})

it.each(['preview', 'remaining', 'disappeared', 'unchanged'])('binds every manual target through each removal step: %s', async scenario => {
  const { process, approved, directory, setManual, final, missing, archiveSession, audit } = await manualScan()
  const tree = join(directory, 'repo')
  const first = { ...final, targets: [tree, directory], targetFingerprints: ['1'.repeat(64), ...final.targetFingerprints],
    fingerprint: 'first', bytes: 65, totalBytes: 65, recovery: undefined }
  await setManual(first, final, missing)
  const expected = await process()
  if (scenario === 'preview') await setManual({ ...first, targetFingerprints: ['2'.repeat(64), ...final.targetFingerprints] }, final, missing)
  if (scenario === 'remaining') await setManual(first, { ...final, targetFingerprints: ['3'.repeat(64)] }, missing)
  if (scenario === 'disappeared') await setManual(first, missing)
  const result = await process(expected)
  const complete = scenario === 'unchanged'
  expect(result.result).toBe(complete ? 'done' : 'protected')
  expect(archiveSession).toHaveBeenCalledTimes(complete ? 1 : 0)
  if (scenario === 'preview') expect(existsSync(approved)).toBe(false)
  else {
    expect(await readFile(approved, 'utf8')).toBe(complete ? 'manual first\nmanual final\n' : 'manual first\n')
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'remove', target: tree, result: 'done' }))
  }
})

it('never treats an automatic run, missing preview or another ticket as manual confirmation', async () => {
  const { process, worker, row, audit, id, store, approved } = await manualScan()
  const expected = await process()
  const request = { ticket: store.tickets.get(id)!, row, expected, manual: true as const, preview: false, allowed: () => true, audit }
  for (const change of [{ manual: undefined }, { row: { ...row, manual: undefined } }, { expected: undefined },
    { expected: { ...expected, manual: undefined } }, { expected: { ...expected, ticket: 'another' } }]) {
    expect(await worker.process({ ...request, ...change })).toMatchObject({ action: 'skip', result: 'protected' })
  }
  expect(existsSync(approved)).toBe(false)
})

it('rejects a missing manual helper and mixed, unbound or out-of-scope removal plans', async () => {
  const { process, setManual, final, missing, helper, approved, directory, blocked } = await manualScan()
  for (const change of [
    { manual: undefined }, { targetFingerprints: undefined }, { targetFingerprints: [] }, { targetFingerprints: ['a'.repeat(63)] },
    { targets: [join(directory, 'repo')] }, { targets: [join(directory, 'repo/node_modules'), directory], targetFingerprints: ['b'.repeat(64), ...final.targetFingerprints], recovery: undefined },
    { recovery: undefined }, { done: true }, { ...missing, targets: [directory] }, { ...blocked, manual: true },
  ]) {
    await setManual({ ...final, ...change })
    expect(await process(), JSON.stringify(change)).toMatchObject({ action: 'skip', result: 'protected' })
  }
  expect(realpathSync(helper)).toBe(join(dirname(approved), 'manual-workspace.py'))
  expect(dirname(dirname(dirname(helper)))).toBe(realpathSync(tmpdir()))
  await unlink(helper)
  expect(await process()).toMatchObject({ action: 'skip', result: 'protected' })
  expect(existsSync(approved)).toBe(false)
})

it('confirms only the independently inspected cache for a workspace due for removal and archive', async () => {
  const { cleanup, preview, approved, cache, archiveSession, store, id, at } = await tierScan()
  const plan = await preview()
  expect(plan.rows).toMatchObject([{ action: 'cache', reason: '保留交付证据', bytes: 12, totalBytes: 840, fingerprint: 'cache-plan' }])
  expect(existsSync(approved)).toBe(false)
  expect((await cleanup.run(plan.token)).rows).toMatchObject([{ action: 'cache', result: 'done', target: cache.targets[0], bytes: 12 }])
  expect(await readFile(approved, 'utf8')).toBe('cache cache-plan\n')
  expect(cleanup.status().history).toMatchObject([{ action: 'cache', result: 'done', reason: '保留交付证据', bytes: 12 }])
  expect(store.get(KV.cleanup.removed(id))).toBeUndefined()
  expect(store.get(KV.cleanup.cleared(id))).toBeUndefined()
  expect(store.get(KV.cleanup.trees(id, at))).toBeUndefined()
  expect(archiveSession).not.toHaveBeenCalled()
})

it('does not count the same cache twice while waiting for removal to become safe', async () => {
  const { cleanup, preview, setPlans, approved, cache, directory } = await tierScan(72)
  await cleanup.run((await preview()).token)
  expect((await preview()).rows).toMatchObject([{ action: 'skip', bytes: 0, reason: '保留交付证据' }])
  expect(await readFile(approved, 'utf8')).toBe('cache cache-plan\n')
  await setPlans({ ...cache, targets: [directory], recovery: 'final', fingerprint: 'remove-plan', bytes: 48 }, cache)
  const plan = await preview()
  expect(plan.rows).toMatchObject([{ action: 'remove', bytes: 48 }])
  await cleanup.run(plan.token)
  expect(cleanup.status().history).toMatchObject([{ action: 'remove', bytes: 48 }, { action: 'cache', bytes: 12 }])
})

it.each([24, 168])('keeps the protection reason with no cache targets at %i hours', async hours => {
  const { preview, setPlans, blocked, cache } = await tierScan(hours)
  const reason = hours === 24 ? '旧工作区仅检查缓存' : blocked.reason
  await setPlans(blocked, { ...cache, cacheOnly: true, reason: hours === 24 ? reason : undefined, targets: [], done: true, bytes: 0 })
  expect((await preview()).rows).toMatchObject([{ action: 'skip', result: 'protected', bytes: 0, totalBytes: 840, reason }])
})

it('reports legacy plugin paths outside the approved Home work root without attempting cleanup', async () => {
  const { preview, store, id, directory, approved } = await tierScan()
  const ticket = store.tickets.get(id)!, execution = ticket.execution!
  const root = join(dirname(dirname(directory)), 'plugin-work')
  for (const registered of [root, execution.root, undefined]) {
    store.tickets.save({ ...ticket, execution: { ...execution, root: registered, directory: join(root, execution.name) } })
    expect((await preview()).rows).toMatchObject([{ action: 'skip', result: 'protected', reason: expect.stringContaining('批准的工作根目录') }])
  }
  expect(existsSync(approved)).toBe(false)
})

it('rejects ordinary refusals and inconsistent cache-only replies instead of inferring permission', async () => {
  const { preview, setPlans, blocked, cache, directory } = await tierScan()
  for (const remove of [
    { ...blocked, cacheOnly: undefined }, { ...blocked, reason: ' ' }, { ...blocked, bytes: 1 },
    { ...blocked, targets: [directory] }, { ...blocked, missing: true }, { ...blocked, removed: ['repo'] },
    { ...cache, cacheOnly: true, targets: [directory] },
  ]) {
    await setPlans(remove, cache)
    expect((await preview()).rows).toMatchObject([{ action: 'skip', result: 'protected', bytes: 0 }])
  }
})

it('refuses an invalid cache plan even after an explicit cache-only signal', async () => {
  const { preview, setPlans, blocked, cache, directory } = await tierScan()
  for (const change of [
    { ok: false }, { fingerprint: undefined }, { fingerprint: ' ' }, { removed: ['repo'] }, { recovery: 'final' },
    { done: true }, { missing: true, recovered: true }, { targets: [directory] }, { targets: [join(directory, 'repo')] },
    { targets: [`${directory}/../other/cache`] }, { targets: [...cache.targets, ...cache.targets] },
  ]) {
    await setPlans(blocked, { ...cache, ...change })
    expect((await preview()).rows).toMatchObject([{ action: 'skip', result: 'protected', bytes: 0 }])
  }
})

it('limits cache targets to supported paths of ordinary repositories, never retained materials', async () => {
  const { preview, setPlans, blocked, cache, directory } = await tierScan(24)
  const check = async (path: string) => {
    await setPlans(blocked, { ...cache, targets: [join(directory, path)] })
    return (await preview()).rows[0]?.action
  }
  for (const path of ['repo/report.csv', 'development/node_modules', 'observability/.turbo/cache', 'Development/.vite',
    'repo/nested/.pytest_cache', 'repo/.vite/build', 'repo/.turbo', 'bad name/node_modules', '.git/node_modules']) {
    expect(await check(path), path).toBe('skip')
  }
  for (const path of ['node_modules', '.pytest_cache', '.vite', '.turbo/cache']) {
    expect(await check(`web-app_1.0/${path}`), path).toBe('cache')
  }
})

it('requires one valid fingerprint per cache in a multi-target preview', async () => {
  const { preview, setPlans, blocked, cache, directory } = await tierScan(24)
  const targets = [...cache.targets, join(directory, 'repo/.vite')], first = 'a'.repeat(64)
  for (const targetFingerprints of [undefined, [first], [first, 'f'.repeat(63)], [first, 'A'.repeat(64)], [first, first, first]]) {
    await setPlans(blocked, { ...cache, targets, targetFingerprints })
    expect((await preview()).rows).toMatchObject([{ action: 'skip', result: 'protected', bytes: 0 }])
  }
})

it('binds every cache identity to the original preview even if the helper repeats its plan fingerprint', async () => {
  const { preview, cleanup, setPlans, blocked, cache, directory, approved } = await tierScan()
  const targets = [...cache.targets, join(directory, 'repo/.vite')]
  await setPlans(blocked, { ...cache, targets, targetFingerprints: ['a'.repeat(64), 'b'.repeat(64)] })
  const { token } = await preview()
  await setPlans(blocked, { ...cache, targets, targetFingerprints: ['a'.repeat(64), 'c'.repeat(64)] })
  expect((await cleanup.run(token)).rows).toMatchObject([{ action: 'skip', result: 'protected', bytes: 0 }])
  expect(existsSync(approved)).toBe(false)
})

it.each(['changed', 'missing', 'unchanged'])('rechecks the remaining cache at the same path: %s fingerprint', async scenario => {
  const { preview, cleanup, setPlans, blocked, cache, directory, approved, archiveSession } = await tierScan()
  const second = join(directory, 'repo/.vite'), original = 'b'.repeat(64)
  const afterStep = { ...cache, bytes: 5, targets: [second], fingerprint: 'next-plan',
    targetFingerprints: scenario === 'missing' ? undefined : [scenario === 'changed' ? 'c'.repeat(64) : original] }
  await setPlans(blocked, { ...cache, targets: [...cache.targets, second], targetFingerprints: ['a'.repeat(64), original], afterStep })
  const { token } = await preview()
  const { rows } = await cleanup.run(token)
  const unchanged = scenario === 'unchanged'
  expect(await readFile(approved, 'utf8')).toBe(unchanged ? 'cache cache-plan\ncache next-plan\n' : 'cache cache-plan\n')
  expect(rows).toMatchObject([unchanged ? { action: 'cache', result: 'done', bytes: 5 } : { action: 'skip', result: 'protected', bytes: 0 }])
  expect(cleanup.status().history.map(item => item.bytes)).toEqual(unchanged ? [5, 7] : [0, 7])
  expect(archiveSession).not.toHaveBeenCalled()
})

it('invalidates one-use confirmation when either tier, fingerprint, or cache estimate changes', async () => {
  const { preview, cleanup, setPlans, blocked, cache, directory, approved, archiveSession } = await tierScan()
  const remove = { ...cache, targets: [directory], recovery: 'final' }
  const changed = async (removal: object, caches: object) => {
    const { token } = await preview()
    await setPlans(removal, caches)
    expect((await cleanup.run(token)).rows).toMatchObject([{ action: 'skip', result: 'protected', bytes: 0 }])
    await expect(cleanup.run(token)).rejects.toThrow()
  }
  await changed(remove, cache)
  await changed(blocked, cache)
  await changed(blocked, { ...cache, fingerprint: 'new' })
  await changed(blocked, { ...cache, fingerprint: 'new', bytes: 50 })
  expect(existsSync(approved)).toBe(false)
  expect(archiveSession).not.toHaveBeenCalled()
})

it('never falls back after removal started, during final recovery, or on archive retry', async () => {
  const { preview, store, id, at, cleanup, approved, archiveSession } = await tierScan()
  const protectedPlan = async () => expect((await preview()).rows).toMatchObject([{ action: 'skip', result: 'protected', bytes: 0 }])
  store.set(KV.cleanup.removed(id), at)
  await protectedPlan()
  store.delete(KV.cleanup.removed(id))
  store.set(KV.cleanup.trees(id, at), ['one'])
  await protectedPlan()
  store.delete(KV.cleanup.trees(id, at))
  store.set(KV.cleanup.recovery(id, at), 'pending')
  await protectedPlan()
  store.delete(KV.cleanup.recovery(id, at))
  store.set(KV.cleanup.cleared(id), at)
  await protectedPlan()
  expect(cleanup.status().history).toEqual([])
  expect(existsSync(approved)).toBe(false)
  expect(archiveSession).not.toHaveBeenCalled()
})

// The paired Home Repo fixture creates two temporary offline repositories and their registered worktrees.
it.runIf(process.env.SUPERAGENT_TEST_HOME_REPO).each(['completed', 'stopped', 'legacy', 'interrupted', 'changed', 'retained', 'unregistered', 'manual'] as const)(
  'scans two registered worktrees and archives only after confirmed removal: %s', async scenario => {
  const fixture = resolve(process.env.SUPERAGENT_TEST_HOME_REPO!, 'scripts/fixture-workspace.py')
  const { ticket: id, branch, root, directory } = JSON.parse(execFileSync('python3', [fixture], { encoding: 'utf8' }))
  const base = dirname(root), temp = dirname(base)
  expect(dirname(realpathSync(temp))).toBe(realpathSync(tmpdir()))
  expect(basename(temp)).toMatch(/^workspace-integration-/)
  const store = new Store(join(temp, 'state.sqlite'))
  const at = '2026-12-15T00:00:00Z', session = `worker-${id}`
  const ticket: Ticket = { id, title: 'Offline test', decisionId: 'decision', createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', actor: { source: 'local', id: 'owner' }, scope: 'local', policyVersion: '1',
      basis: { via: 'addressed', addressed: 'direct' } },
    origin: { triggerId: 'request', triggerIds: ['request'] }, inputs: [],
    execution: { directory, name: basename(directory), branch, root, assignment: 'Test' },
    channels: [], undelivered: [], assignments: [{ id: 'assignment', state: 'ended', createdAt: at, startedAt: at }],
    ended: { at, outcome: scenario === 'stopped' ? 'stopped' : 'completed', by: 'executor' } }
  store.saveSettings({ executor: { directory: root } })
  store.tickets.save(ticket)
  const numbered = { ...ticket, ticketNumber: 1 }
  expect(store.tickets.get(id)).toEqual(numbered)
  let hours = 24, busy = false, online = false
  const archived: string[] = []
  const ctx = new Context()
  const header = { id: session, cwd: directory, agentPreset: 'dsh-superagent-worker' }
  const services = {
    workspaceRegistry: { list: () => [{ path: directory, sessionIds: [session] }], archivedSessionIds: archived,
      registerSessionGuard: () => () => {}, archiveSession: async (value: string) => {
        if (!online) throw new Error('offline')
        archived.push(value)
      } },
    agents: new Map(), jobs: { list: () => busy ? [{ owner: 'child', status: 'running' }] : [] },
    subagents: { listDescendants: async () => [{ id: 'child', kind: 'child', activity: 'inactive' }] },
    sessionPersistence: { stat: async (value: string) => value === session ? { header } : undefined,
      open: async () => ({ header, read: async (offset: number) => ({ events: offset ? [] : [{ type: 'turn/end' }] }), [Symbol.asyncDispose]() {} }) },
  }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  const executor = { cleanupBusy: () => false, tryCleanup: () => () => {} } as Partial<DshExecutor>
  const deployment = testDeployment({ stateDir: temp })
  await writeEnvironment(deployment, [])
  const worker = new CleanupWorker(ctx, store, executor as DshExecutor, new Commands(() => deployment, {}, new AbortController().signal), () => true, base)
  const release = worker.install()
  const create = () => new Cleanup({ directory: temp, now: () => Date.parse(at) + hours * 3600_000,
    tickets: () => store.tickets.list(), process: request => worker.process(request) })
  let cleanup = create()
  const preview = () => cleanup.preview(cleanup.status().settings)
  const run = async () => (await cleanup.run((await preview()).token)).rows[0]
  const cache = join(directory, 'two/node_modules')
  const refs = () => execFileSync('git', ['-C', join(temp, 'two'), 'show-ref'], { encoding: 'utf8' })
  const initial = refs()
  try {
    if (scenario === 'manual') {
      hours = 1
      const report = join(directory, 'development', 'report.csv')
      await mkdir(dirname(report))
      await writeFile(report, 'discard')
      await writeFile(join(directory, 'one/.gitignore'), 'dirty')
      await writeFile(join(directory, 'two/local.txt'), 'not committed')
      await unlink(join(directory, '.cleanup.json'))
      expect((await preview()).rows[0]?.result).toBe('waiting')
      const { items } = await cleanup.manualItems()
      expect(items).toMatchObject([{ ticket: id, day: '2026-12-15' }])
      const ids = items.map(item => item.ticket)
      const first = await cleanup.manualPreview(ids)
      expect(first.rows).toMatchObject([{ action: 'remove+archive', result: 'planned', manual: true }])
      expect(first.rows[0]!.bytes).toBeGreaterThan(1024)
      expect(existsSync(report)).toBe(true)
      await writeFile(report, 'changed')
      expect((await cleanup.manualRun(first.token)).rows[0]?.result).toBe('protected')
      expect(existsSync(cache)).toBe(true)
      expect(archived).toEqual([])
      const retry = async () => (await cleanup.manualRun((await cleanup.manualPreview(ids)).token)).rows
      const failed = await retry()
      expect(failed).toMatchObject([{ action: 'remove', result: 'done' }, { action: 'archive', result: 'failed' }])
      expect(failed[0]!.bytes).toBeGreaterThan(1024)
      expect(existsSync(directory)).toBe(false)
      expect(refs()).toBe(initial)
      expect(store.get(KV.cleanup.removed(id))).toBe(at)
      expect(store.tickets.get(id)).toEqual(numbered)
      online = true
      expect(await retry()).toMatchObject([{ action: 'archive', result: 'done' }])
      expect(archived).toEqual([session])
      expect((await cleanup.manualItems()).items).toEqual([])
      expect(cleanup.status().settings.enabled).toBe(false)
      expect(cleanup.status().history.filter(row => row.action === 'remove' && row.result === 'done')).toHaveLength(3)
      return
    }
    if (scenario === 'retained' || scenario === 'unregistered') {
      hours = 168
      online = true
      const receipt = join(directory, '.cleanup.json')
      if (scenario === 'unregistered') {
        await unlink(receipt)
        // Losing a receipt does not turn a versioned workspace into a legacy one.
        const ticketFile = join(directory, 'TICKET.md')
        const text = await readFile(ticketFile, 'utf8')
        const legacy = text.replace(/^deliveryPolicyVersion: [12]\n\n/m, '')
        if (legacy !== text) {
          expect((await preview()).rows[0]).toMatchObject({ action: 'skip', bytes: 0 })
          expect(existsSync(cache)).toBe(true)
          await writeFile(ticketFile, legacy)
        }
      }
      const materials = join(directory, 'development')
      await mkdir(materials)
      const plan = await preview()
      expect(plan.rows[0]).toMatchObject({ action: 'cache', bytes: 1024, reason: expect.any(String) })
      expect(existsSync(cache)).toBe(true)
      if (scenario === 'retained') {
        await rmdir(materials)
        expect((await cleanup.run(plan.token)).rows[0]?.result).toBe('protected')
        expect(existsSync(cache)).toBe(true)
        await mkdir(materials)
      }
      const evidence = join(materials, 'report.csv')
      await writeFile(evidence, 'keep')
      expect(await run()).toMatchObject({ action: 'cache', bytes: 1024, result: 'done' })
      expect(existsSync(cache)).toBe(false)
      expect(await readFile(evidence, 'utf8')).toBe('keep')
      expect(existsSync(receipt)).toBe(scenario === 'retained')
      expect((await preview()).rows[0]?.bytes).toBe(0)
      expect(refs()).toBe(initial)
      expect(archived).toEqual([])
      if (scenario === 'retained') {
        await unlink(evidence)
        await rmdir(materials)
        expect(await run()).toMatchObject({ action: 'archive', result: 'done' })
        expect(archived).toEqual([session])
      }
      return
    }
    const plan = await preview()
    expect(plan.rows[0]).toMatchObject({ action: 'cache', bytes: 1024 })
    expect(existsSync(cache)).toBe(true)
    busy = true
    expect((await cleanup.run(plan.token)).rows[0]?.result).toBe('protected')
    expect(existsSync(cache)).toBe(true)
    busy = false
    expect(await run()).toMatchObject({ action: 'cache', result: 'done' })
    expect(existsSync(cache)).toBe(false)
    hours = 72
    if (scenario === 'interrupted' || scenario === 'changed') {
      // A disposable helper simulates the two windows around the final filesystem operation.
      const helper = join(base, 'scripts', 'cleanup-workspace.py'), original = helper + '.original'
      const source = await readFile(helper, 'utf8')
      await rename(helper, original)
      const modified = scenario === 'interrupted'
        ? source.replace('    ws.rmdir()', '    ws.rmdir()\n    os._exit(71)')
        : source.replace('        guard.verify()\n    except (OSError, Protected, RuntimeError)',
          "        (ws / 'evidence.csv').touch()\n        guard.verify()\n    except (OSError, Protected, RuntimeError)")
      expect(modified).not.toEqual(source)
      await writeFile(helper, modified)
      expect((await run())?.result).toBe('failed')
      await unlink(helper); await rename(original, helper)
      if (scenario === 'changed') {
        expect(existsSync(join(directory, 'evidence.csv'))).toBe(true)
        expect(store.get(KV.cleanup.removed(id))).toBeUndefined()
        return
      }
      expect(existsSync(directory)).toBe(false)
      await cleanup.stop()
      cleanup = create()
      expect(await run()).toMatchObject({ action: 'remove', result: 'done', bytes: 0 })
    } else if (scenario === 'legacy') {
      expect(realpathSync(directory)).toBe(join(temp, 'home', 'work/20261215/task-ab12ab12ab12'))
      for (const repo of ['one', 'two']) execFileSync('git', ['-C', join(temp, repo), 'worktree', 'remove', join(directory, repo)])
      rmSync(directory, { recursive: true })
      header.agentPreset = 'standard'
      hours = 168
      expect((await preview()).rows[0]?.result).toBe('protected')
      header.agentPreset = 'dsh-superagent-worker'
    } else if (scenario === 'stopped') {
      expect((await run())?.action).toBe('skip')
      expect(existsSync(directory)).toBe(true)
    } else {
      expect(await run()).toMatchObject({ action: 'remove', result: 'done' })
      expect(existsSync(directory)).toBe(false)
    }
    expect(archived).toEqual([])
    hours = 168
    expect(await run()).toMatchObject({ action: 'archive', result: 'failed' })
    expect(existsSync(directory)).toBe(false)
    expect(refs()).toEqual(initial)
    await cleanup.stop()
    cleanup = create()
    online = true
    expect(await run()).toMatchObject({ action: 'archive', result: 'done', bytes: 0 })
    expect(archived).toEqual([session])
    archived.pop()
    await run()
    expect(archived).toEqual([])
    expect(store.tickets.get(id)).toEqual(numbered)
  } finally {
    release(); await cleanup.stop(); store.close()
    rmSync(temp, { recursive: true })
  }
}, 60_000)
