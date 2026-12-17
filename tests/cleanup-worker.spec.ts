import { describe, expect, it } from 'vitest'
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
import { Cleanup } from '../src/app/cleanup.ts'
import { KV } from '../src/kv.ts'
import { CleanupWorker } from '../src/app/cleanup-worker.ts'
import { mkdtemp, writeFile, readFile, rename, unlink } from 'node:fs/promises'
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

// The paired Home Repo fixture creates two temporary offline repositories and their registered worktrees.
it.runIf(process.env.SUPERAGENT_TEST_HOME_REPO).each(['completed', 'stopped', 'legacy', 'interrupted', 'changed'] as const)(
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
    expect(store.tickets.get(id)).toEqual(ticket)
  } finally {
    release(); await cleanup.stop(); store.close()
    rmSync(temp, { recursive: true })
  }
}, 60_000)
