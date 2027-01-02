import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { centerItems } from '../src/app/center-items.ts'
import { CenterPulls } from '../src/app/center-pulls.ts'
import { sourceContextOf } from '../src/app/source-context.ts'
import { Store } from '../src/app/store.ts'
import { Engine, type Ticket } from '../src/core/index.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { githubKind } from '../src/sources/github.ts'
import { panelAudit } from '../src/sources/github-center.ts'
import { claimPull, observePull, panelMergeNotice, pullEndNotices } from '../src/sources/github-pull.ts'
import { localTrigger } from '../src/sources/local.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { snapshot } from './fixtures/center-github.ts'
import { testDeployment } from './fixtures/deployment.ts'

const target = { repository: 'acme/widgets', number: 42 }, extra = { repository: 'acme/gadgets', number: 42 }
const sha = 'a'.repeat(40), branch = 'feat/ticket', at = '2026-10-01T00:00:00Z'
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function fixture(multi = false) {
  const directory = mkdtempSync(join(tmpdir(), 'center-pulls-'))
  const store = new Store(join(directory, 'db.sqlite'))
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const deployment = testDeployment({ repositories: [{ repository: extra.repository }] })
  store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: true, config: {
    repository: target.repository, additionalRepositories: [{ repository: extra.repository }],
  } } } }))
  const sources = new SourceRegistry(() => store.settings(), new HealthBoard())
  sources.register(githubKind)
  const outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, outbox })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const ctx = sourceContextOf({ store, engine, outbox, commands, sources, deployment, ready: Promise.resolve(),
    configured: () => true, receive: trigger => engine.receive(trigger) }, githubKind)
  const origin = localTrigger({ title: 'Also see #99', body: 'Fix' }, 'dispatch', at, 'dispatcher')
  store.triggers.save(origin)
  const ticket: Ticket = { id: 'dev', title: 'Also see #99', decisionId: 'd', origin: { triggerId: origin.id, triggerIds: [origin.id] },
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: origin.actor, scope: '' },
    channels: [origin.channel!], assignments: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
    execution: { name: 'dev-ticket', directory, assignment: '', branch } }
  store.tickets.save(ticket)
  const current = () => store.tickets.get(ticket.id)!
  for (const { repository, number } of multi ? [target, extra] : [target]) {
    const scoped = repository === target.repository ? ctx : { ...ctx, repositoryScope: { repository }, commands: commands.forRepository(repository) }
    expect(claimPull(scoped, ticket.id, { repository, number, state: 'open', html_url: `https://github.com/${repository}/pull/42`,
      user: { login: 'agent-bot' }, head: { ref: branch, sha, repo: { full_name: repository } } }, multi)).toBeUndefined()
  }
  if (multi) store.tickets.save({ ...current(), acceptance: { revision: 1, status: 'pending', partial: false, sealed: true,
    integrationRequired: false, changes: [], items: [target, extra].map(({ repository, number }, i) => ({ id: repository,
      repository, criterion: 'ship', revision: 1, status: 'pending', evidence: [], endpoint: 'merged',
      pull: { repository, number, sha, state: 'open', draft: false, thread: current().follows![i]!.thread } })) } })
  const data = snapshot(), other = snapshot(extra)
  const write = vi.fn(async () => {
    const oid = 'b'.repeat(40)
    Object.assign(data.repository.pullRequest, { state: 'MERGED', mergedAt: at, closedAt: at,
      mergeCommit: { oid }, mergedBy: { login: 'agent-bot' } })
    return JSON.stringify({ merged: true, sha: oid })
  })
  const run = vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_, args) => {
    if (args[1] === 'repos/acme/widgets/pulls/42/merge') return write()
    if (args[1] === 'graphql' && args.includes('owner=acme') && args.includes('number=42')) {
      if (args.includes('name=widgets')) return JSON.stringify({ data })
      if (args.includes('name=gadgets')) return JSON.stringify({ data: other })
    }
    throw new Error(`Unexpected command: ${args.join(' ')}`)
  })
  const verifyOwner = vi.fn<typeof import('../src/app/owner-presence.ts').verifyOwner>(async () => {})
  return { ctx, store, current, run, write, data, other, pr: data.repository.pullRequest, pulls: new CenterPulls(verifyOwner), verifyOwner, outbox }
}

it('C1 counts only the verified bindings in each repository, without fetching PRs or inferring #99', async () => {
  const { pulls, ctx, current, run } = fixture(true)
  expect(await pulls.list(ctx, current(), false)).toMatchObject([
    { ...target, url: 'https://github.com/acme/widgets/pull/42', actionable: true },
    { ...extra, url: 'https://github.com/acme/gadgets/pull/42', actionable: true },
  ])
  expect(run).not.toHaveBeenCalled()
})

it('C1/C4 never grants a context-only subscription, a release, or a review ticket merge authority', async () => {
  const { pulls, ctx, current, run, store } = fixture()
  const ticket = current()
  for (const readOnly of [{ ...ticket, releaseId: 'deployment' }, { ...ticket, review: target }]) {
    expect((await pulls.list(ctx, readOnly, true))[0]?.actionable).toBe(false)
    await expect(pulls.preview(ctx, readOnly, target, current)).rejects.toThrow(/绑定/)
  }
  const thread = store.threads.get('github:42')!
  store.threads.save({ ...thread, context: [ticket.id] })
  await expect(pulls.preview(ctx, ticket, target, current)).rejects.toThrow(/绑定/)
  expect(run).not.toHaveBeenCalled()
})

it('REQ-04 a handoff draft counts only as a handoff before and after the GitHub refresh', async () => {
  const { pulls, ctx, current, pr } = fixture()
  pr.isDraft = true
  const ticket: Ticket = { ...current(), assignments: [{ id: 'a', createdAt: at, state: 'ended',
    report: { state: 'handoff', at, summary: 'Take over draft PR' } }] }
  const count = async (detail: boolean) => {
    const pending = (await pulls.list(ctx, ticket, detail)).filter(p => p.actionable).length
    const items = centerItems(ticket, pending > 0).filter(i => !i.resolvedAt && !i.withdrawn)
    return { pending, items: items.length }
  }
  expect([await count(false), await count(true), await count(false)]).toEqual(Array(3).fill({ pending: 0, items: 1 }))
})

it('REQ-04 explicit handoff cannot be converted into merge authority by a non-draft snapshot', async () => {
  const { pulls, ctx, current } = fixture()
  const ticket: Ticket = { ...current(), assignments: [{ id: 'a', createdAt: at, state: 'ended',
    report: { state: 'handoff', at, summary: 'Take over draft PR' } }] }
  expect((await pulls.list(ctx, ticket, true))[0]?.actionable).toBe(false)
  await expect(pulls.preview(ctx, ticket, target, () => ticket)).rejects.toThrow(/接手/)
})

it('REQ-04 a stored draft stays visible across restart while blocked non-drafts remain actionable', async () => {
  const { pulls, ctx, current, pr } = fixture()
  const observe = async (draft: boolean) => observePull(ctx, { ...target, state: 'open', html_url: pr.url, user: pr.author,
    draft, head: { sha, ref: branch, repo: { full_name: target.repository } } })
  await observe(true)
  expect(await pulls.panelList(ctx, current(), false)).toMatchObject([{ actionable: false, error: expect.stringMatching(/草稿/) }])
  await observe(false)
  pr.mergeStateStatus = 'BLOCKED'
  expect(await pulls.list(ctx, current(), true)).toMatchObject([{ actionable: true, state: 'open' }])
  await expect(pulls.preview(ctx, current(), target, current)).rejects.toThrow(/规则/)
})

it('REQ-04 a new draft snapshot overrides an older open binding for the panel and badge', async () => {
  const { pulls, ctx, current, pr } = fixture()
  pr.isDraft = true
  expect(await pulls.list(ctx, current(), true)).toMatchObject([{ state: 'open', actionable: false }])
  expect(await pulls.panelList(ctx, current(), false)).toMatchObject([{ state: 'open', actionable: false }])
})

it('C1 coalesces read-only refreshes, shows real checks and decisions, and never polls history', async () => {
  const { pulls, ctx, current, run, pr, other } = fixture(true)
  pr.reviewDecision = 'APPROVED'
  const closed = other.repository.pullRequest
  closed.state = 'CLOSED'
  closed.closedAt = at
  const ticket = current()
  const read = () => pulls.list(ctx, ticket, true)
  const [list] = await Promise.all([read(), read()])
  expect(list).toMatchObject([{ ...target, head: branch, base: 'main', sha, ci: 'SUCCESS', review: 'APPROVED' },
    { ...extra, state: 'closed', actionable: false }])
  expect(await read()).toEqual(list)
  expect((await pulls.list(ctx, ticket, false))[1]?.actionable).toBe(false)
  expect(current()).toEqual(ticket)
  await new CenterPulls(async () => {}).list(ctx, { ...ticket, ended: { by: 'human', at, outcome: 'stopped' } }, true)
  expect(run).toHaveBeenCalledTimes(2)
})

it('C1 counts do not wait for pending reads and a slow list cannot replace the newer preview', async () => {
  const { pulls, ctx, current, run, pr } = fixture()
  const stale = Promise.withResolvers<string>()
  run.mockReturnValueOnce(stale.promise)
  const list = pulls.list(ctx, current(), true)
  try {
    const count = pulls.list(ctx, current(), false)
    const live = await Promise.race([count, new Promise<null>(resolve => setImmediate(() => resolve(null)))])
    expect(live?.[0]?.actionable).toBe(true)
    pr.baseRefName = 'release'
    await pulls.preview(ctx, current(), target, current)
  } finally {
    stale.resolve(JSON.stringify({ data: snapshot() }))
    await list
  }
  expect((await pulls.list(ctx, current(), true))[0]?.base).toBe('release')
})

it('C1 returns local panel rows immediately, bounds refreshes and waits for the next poll instead of queuing', async () => {
  const { pulls, ctx, current, run } = fixture()
  for (let number = 43; number <= 47; number++) {
    expect(claimPull(ctx, current().id, { ...target, number, state: 'open', html_url: `https://github.com/acme/widgets/pull/${number}`,
      user: { login: 'agent-bot' }, head: { ref: branch, sha, repo: { full_name: target.repository } } })).toBeUndefined()
  }
  const release = Promise.withResolvers<void>()
  run.mockImplementation(async (_, args) => {
    await release.promise
    const number = Number(args.find(arg => arg.startsWith('number='))?.slice(7))
    if (number === 43) throw new CliError('offline')
    return JSON.stringify({ data: snapshot({ ...target, number }) })
  })
  const panel = (detail = true) => pulls.panelList(ctx, current(), detail)
  expect(await panel(false)).toHaveLength(6)
  expect(run).not.toHaveBeenCalled()
  const tick = () => new Promise<null>(resolve => setImmediate(() => resolve(null)))
  try {
    expect(await Promise.race([panel(), tick()])).toHaveLength(6)
    expect(await Promise.race([panel(), tick()])).toHaveLength(6)
    expect(run).toHaveBeenCalledTimes(4)
  } finally { release.resolve() }
  await tick()
  expect(run).toHaveBeenCalledTimes(4)
  const rows = await panel()
  expect(rows[0]?.ci).toBe('SUCCESS')
  expect(rows[1]).toMatchObject({ state: 'unknown', error: expect.stringMatching(/GitHub/) })
  await tick()
  expect((await panel())[5]?.ci).toBe('SUCCESS')
  expect(run).toHaveBeenCalledTimes(6)
})

it('C2/C3 previews the current version without Agent review, without a write on cancel or authority for another PR', async () => {
  const { pulls, ctx, current, run, pr } = fixture()
  await pulls.list(ctx, current(), true)
  pr.baseRefName = 'release'
  pr.mergeStateStatus = 'UNSTABLE' // GitHub permits merging; the failed check is optional.
  pr.commits.nodes[0]!.commit.statusCheckRollup.state = 'FAILURE'
  pr.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes.push({ isRequired: false, state: 'FAILURE' })
  const { pull, token } = await pulls.preview(ctx, current(), target, current)
  expect(pull).toMatchObject({ ...target, head: branch, base: 'release', sha, ci: 'FAILURE' })
  expect(pull.review).toBeUndefined()
  expect(token.length).toBeGreaterThan(20)
  await expect(pulls.preview(ctx, current(), extra, current)).rejects.toThrow(/绑定/)
  await expect(pulls.preview(ctx, current(), { ...target, number: 99 }, current)).rejects.toThrow(/绑定/)
  expect(run.mock.calls.map(([, args]) => args[1])).toEqual(['graphql', 'graphql'])
})

it.each([
  ['草稿', { isDraft: true }], ['冲突', { mergeable: 'CONFLICTING' }], ['规则', { mergeStateStatus: 'BLOCKED' }],
  ['审查', { reviewDecision: 'REVIEW_REQUIRED' }], ['审批', { reviewDecision: 'CHANGES_REQUESTED' }],
  ['分支', { headRefName: 'feat/other' }], ['仓库', { headRepository: { nameWithOwner: 'alice/fork' } }],
  ['账号', { author: { login: 'other' } }], ['绑定', { url: 'https://github.com/acme/gadgets/pull/42' }],
] as const)('C3 blocks unsafe preview: %s', async (reason, fields) => {
  const { pulls, ctx, current, pr } = fixture()
  Object.assign(pr, fields)
  await expect(pulls.preview(ctx, current(), target, current)).rejects.toThrow(reason)
})

it('C3 refuses a failed required check even with administrator rights and a permissive merge status', async () => {
  const { pulls, ctx, current, data, pr } = fixture()
  data.repository.viewerPermission = 'ADMIN'
  pr.mergeStateStatus = 'UNSTABLE'
  const checks = pr.commits.nodes[0]!.commit.statusCheckRollup
  checks.state = 'FAILURE'
  checks.contexts.nodes.push({ isRequired: true, status: 'COMPLETED', conclusion: 'FAILURE' })
  await expect(pulls.preview(ctx, current(), target, current)).rejects.toThrow(/必需检查/)
})

it('C3 refuses incomplete snapshots, but does not invent a CI pass for a PR without checks', async () => {
  const { pulls, ctx, current, pr, run } = fixture()
  const { commit } = pr.commits.nodes[0]!
  Object.assign(commit.statusCheckRollup, { contexts: undefined })
  await expect(pulls.preview(ctx, current(), target, current)).rejects.toThrow(/不完整/)
  Object.assign(commit, { statusCheckRollup: null })
  expect((await pulls.preview(ctx, current(), target, current)).pull.ci).toBeUndefined()
  expect(run).toHaveBeenCalledTimes(2)
})

it('STD-05/REQ-01 refuses a valid panel token if owner presence is denied, consuming it without a write', async () => {
  const { pulls, ctx, current, run, write, verifyOwner } = fixture()
  const { token } = await pulls.preview(ctx, current(), target, current)
  const signal = new AbortController().signal
  verifyOwner.mockRejectedValueOnce(new Error('presence denied'))
  await expect(pulls.merge(ctx, current(), token, current, signal)).rejects.toThrow('presence denied')
  expect(verifyOwner).toHaveBeenCalledWith({ ...target, head: branch, base: 'main', sha }, signal)
  expect(run).toHaveBeenCalledTimes(1)
  await expect(pulls.merge(ctx, current(), token, current, signal)).rejects.toThrow(/已使用/)
  expect(verifyOwner).toHaveBeenCalledTimes(1)
  expect(write).not.toHaveBeenCalled()
})

it.each(['target', 'expiry', 'abort'])('STD-05/REQ-01 rechecks %s after owner verification returns', async change => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { pulls, ctx, current, pr, write, verifyOwner } = fixture()
  const { token } = await pulls.preview(ctx, current(), target, current)
  const controller = new AbortController()
  verifyOwner.mockImplementationOnce(async () => {
    if (change === 'target') pr.baseRefName = 'release'
    if (change === 'expiry') vi.advanceTimersByTime(120_000)
    if (change === 'abort') controller.abort(new Error('cancelled'))
  })
  await expect(pulls.merge(ctx, current(), token, current, controller.signal)).rejects.toThrow(/更新|过期|cancelled/)
  expect(write).not.toHaveBeenCalled()
})

it('STD-05/REQ-01 confirmation cannot expire unnoticed during the final GitHub check', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { pulls, ctx, current, run, write, data, verifyOwner } = fixture()
  const { token } = await pulls.preview(ctx, current(), target, current)
  run.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(120_000)
    return JSON.stringify({ data })
  })
  await expect(pulls.merge(ctx, current(), token, current)).rejects.toThrow(/过期/)
  expect(verifyOwner).toHaveBeenCalledTimes(1)
  expect(write).not.toHaveBeenCalled()
})

it('C2 merges once at the confirmed SHA, then verifies and closes only from GitHub without a Dispatcher notice', async () => {
  const { pulls, ctx, current, run, store, outbox } = fixture()
  const { token } = await pulls.preview(ctx, current(), target, current)
  const merged = await pulls.merge(ctx, current(), token, current)
  expect(merged).toMatchObject({ ...target, sha, state: 'merged', actionable: false })
  expect(run.mock.calls.map(([, args]) => args[1])).toEqual(['graphql', 'graphql', 'repos/acme/widgets/pulls/42/merge', 'graphql'])
  expect(run.mock.calls[2]![1]).toEqual(['api', 'repos/acme/widgets/pulls/42/merge', '--hostname', 'github.com',
    '--method', 'PUT', '-f', `sha=${sha}`, '-f', 'merge_method=squash'])
  const ended = current()
  expect(ended.ended?.outcome).toBe('merged')
  expect((await new CenterPulls(async () => {}).list(ctx, ended, false))[0]).toMatchObject({ actionable: false, state: 'merged' })
  expect(pullEndNotices(ended, '', target.repository, undefined, [], key => panelMergeNotice(store, ended.id, key))).toEqual([])
  expect(outbox.send).not.toHaveBeenCalled()
})

it('REQ-05 shares panel notice suppression with a review only for the confirming Dispatcher', async () => {
  const { pulls, ctx, current, store } = fixture()
  const addReview = (id: string, session: string) => {
    const origin = localTrigger({ title: 'Review', body: 'Review PR #42' }, id, at, session)
    store.triggers.save(origin)
    const { execution: _branch, follows: _follows, ...dev } = current()
    store.tickets.save({ ...dev, id, origin: { triggerId: origin.id, triggerIds: [origin.id] }, channels: [origin.channel!], review: target })
    ctx.tickets.bindThread(id, { source: 'github', id: '42' }, false)
    return origin.channel!
  }
  addReview('peer', 'dispatcher')
  const other = addReview('other', 'elsewhere')
  const peer = store.tickets.get('peer')!
  store.tickets.save({ ...peer, channels: [...peer.channels, other] })
  store.tickets.save({ ...current(), channels: [...current().channels, other] })
  const { token } = await pulls.preview(ctx, current(), target, current)
  await pulls.merge(ctx, current(), token, current)
  const sessions = (id: string) => {
    const ended = store.tickets.get(id)!
    expect(ended.ended?.outcome).toBe('merged')
    return pullEndNotices(ended, '', target.repository, undefined, [store.triggers.get(ended.origin.triggerId)!],
      (thread, session) => panelMergeNotice(store, id, thread, session)).map(notice => notice.channel.address.session)
  }
  expect([sessions('dev'), sessions('peer'), sessions('other')]).toEqual([['elsewhere'], ['elsewhere'], ['elsewhere']])
})

it('C3 serializes even different tokens and runtime instances, and audits the target before sending', async () => {
  const { pulls, ctx, current, store, write } = fixture()
  const once = await pulls.preview(ctx, current(), target, current)
  const also = await pulls.preview(ctx, current(), target, current)
  const sending = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const complete = write.getMockImplementation()!
  write.mockImplementation(async () => { sending.resolve(); await resume.promise; return complete() })
  const first = pulls.merge(ctx, current(), once.token, current)
  await sending.promise
  try {
    await expect(pulls.merge(ctx, current(), once.token, current)).rejects.toThrow(/已使用/)
    await expect(pulls.merge(ctx, current(), also.token, current)).rejects.toThrow(/合入操作/)
    await expect(new CenterPulls(async () => {}).preview(ctx, current(), target, current)).rejects.toThrow(/正在合入/)
    const records = store.keys(panelAudit).map(key => store.get(key))
    expect(records).toMatchObject([{ actor: 'owner', ticketId: 'dev', account: 'agent-bot', ...target,
      head: branch, base: 'main', sha, state: 'sending' }])
    expect(JSON.stringify(records)).not.toContain(once.token)
  } finally {
    resume.resolve()
    await first
  }
  expect(write).toHaveBeenCalledTimes(1)
  expect(store.keys(panelAudit).map(key => store.get(key))).toMatchObject([{ state: 'merged', commit: 'b'.repeat(40) }])
})

it.each(['sha', 'base', 'head', 'id', 'permissions', 'viewer', 'owner', 'binding', 'ticket', 'expiry', 'rule'])
('C3/C4 revalidates %s after the user opens the confirmation', async changed => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const { pulls, ctx, current, data, pr, write } = fixture()
  const { token } = await pulls.preview(ctx, current(), target, current)
  const ticket = current()
  if (changed === 'sha') pr.headRefOid = pr.commits.nodes[0]!.commit.oid = 'c'.repeat(40)
  if (changed === 'base') pr.baseRefName = 'other'
  if (changed === 'head') pr.headRefName = 'other'
  if (changed === 'id') pr.id = 'PR_other'
  if (changed === 'permissions') data.repository.viewerPermission = 'READ'
  if (changed === 'viewer') data.viewer.login = 'alice'
  if (changed === 'rule') pr.mergeStateStatus = 'BLOCKED'
  if (changed === 'expiry') vi.advanceTimersByTime(120_001)
  if (changed === 'ticket') ticket.id = 'other'
  await expect(pulls.merge(ctx, ticket, token, () => {
    if (changed === 'owner') throw new Error('本人权限已撤销')
    return changed === 'binding' ? { ...current(), follows: [] } : current()
  })).rejects.toThrow(/确认|权限|绑定|规则/)
  expect(write).not.toHaveBeenCalled()
})

it('C3 reads back after explicit rejection, reports the GitHub reason and requires a new token', async () => {
  const { pulls, ctx, current, run, write, store } = fixture()
  write.mockRejectedValueOnce(new CliError('gh: Protected branch (HTTP 405)', 405, 1))
  const { token } = await pulls.preview(ctx, current(), target, current)
  await expect(pulls.merge(ctx, current(), token, current)).rejects.toThrow(/GitHub.*405.*规则/)
  expect(run.mock.calls.at(-1)?.[1][1]).toBe('graphql')
  expect(current().ended).toBeUndefined()
  expect(store.keys(panelAudit).map(key => store.get(key))).toMatchObject([{ state: 'rejected' }])
  expect(panelMergeNotice(store, current().id, 'github:42')).toBe(false)
  await expect(pulls.merge(ctx, current(), token, current)).rejects.toThrow(/确认/)
  const retry = await pulls.preview(ctx, current(), target, current)
  expect(retry.token).not.toBe(token)
  expect(write).toHaveBeenCalledTimes(1)
})

it('C5 recovers a lost response by reading GitHub, leaving another same-number delivery pending', async () => {
  const { pulls, ctx, current, run, write } = fixture(true)
  const complete = write.getMockImplementation()!
  write.mockImplementationOnce(async () => { await complete(); throw new CliError('timed out') })
  const { token } = await pulls.preview(ctx, current(), target, current)
  expect(await pulls.merge(ctx, current(), token, current)).toMatchObject({ state: 'merged', ...target })
  expect(write).toHaveBeenCalledTimes(1)
  expect(run.mock.calls.at(-1)?.[1][1]).toBe('graphql')
  expect(current().ended).toBeUndefined()
  expect(current().acceptance?.items.map(item => item.pull?.state)).toEqual(['merged', 'open'])
  expect(await pulls.list(ctx, current(), false)).toMatchObject([{ ...target, actionable: false }, { ...extra, actionable: true }])
})

it('C5 persists uncertainty after disconnected readback; neither restart nor refreshing the list repeats the write', async () => {
  const { pulls, ctx, current, run, write, store } = fixture()
  const { token } = await pulls.preview(ctx, current(), target, current)
  write.mockImplementationOnce(async () => {
    run.mockRejectedValueOnce(new CliError('offline'))
    throw new CliError('timed out')
  })
  await expect(pulls.merge(ctx, current(), token, current)).rejects.toThrow(/结果未知/)
  expect(current().ended).toBeUndefined()
  expect(store.keys(panelAudit).map(key => store.get(key))).toMatchObject([{ state: 'unknown' }])
  const restarted = new CenterPulls(async () => {})
  expect(await restarted.list(ctx, current(), true)).toMatchObject([{ actionable: true, error: expect.stringMatching(/结果未知/) }])
  await expect(restarted.preview(ctx, current(), target, current)).rejects.toThrow(/结果未知/)
  expect(run.mock.calls.at(-1)?.[1][1]).toBe('graphql')
  await expect(restarted.merge(ctx, current(), token, current)).rejects.toThrow(/确认/)
  expect(write).toHaveBeenCalledTimes(1)
})

it('C5 a timed-out panel request cannot suppress a later independent GitHub merge notice', async () => {
  const { pulls, ctx, current, write, store } = fixture()
  write.mockRejectedValueOnce(new CliError('timed out'))
  const { token } = await pulls.preview(ctx, current(), target, current)
  await expect(pulls.merge(ctx, current(), token, current)).rejects.toThrow(/结果未知/)
  await observePull(ctx, { ...target, state: 'closed', html_url: 'https://github.com/acme/widgets/pull/42',
    user: { login: 'agent-bot' }, merged: true, merged_by: { login: 'alice' }, merged_at: new Date().toISOString(),
    head: { sha, ref: branch, repo: { full_name: target.repository } } })
  const ended = current()
  expect(pullEndNotices(ended, '', target.repository, undefined, [], key => panelMergeNotice(store, ended.id, key)))
    .toMatchObject([{ channel: { source: 'local', address: { session: 'dispatcher' } } }])
})

it.each([['agent-bot', true], ['alice', false]] as const)('C2/C5 a poll racing readback only suppresses the confirmed account (%s)', async (login, expected) => {
  const { pulls, ctx, current, write, store } = fixture()
  const { token } = await pulls.preview(ctx, current(), target, current)
  const complete = write.getMockImplementation()!
  let suppressed: boolean | undefined
  write.mockImplementationOnce(async () => {
    const result = await complete()
    await observePull(ctx, { ...target, state: 'closed', html_url: 'https://github.com/acme/widgets/pull/42',
      user: { login: 'agent-bot' }, merged: true, merged_by: { login }, merged_at: new Date().toISOString(),
      head: { sha, ref: branch, repo: { full_name: target.repository } } })
    suppressed = panelMergeNotice(store, current().id, 'github:42')
    return result
  })
  await pulls.merge(ctx, current(), token, current)
  expect(suppressed).toBe(expected)
})

it('C5 readback after timeout cannot credit another account’s merge to the panel', async () => {
  const { pulls, ctx, current, pr, write, store } = fixture()
  const { token } = await pulls.preview(ctx, current(), target, current)
  const complete = write.getMockImplementation()!
  write.mockImplementationOnce(async () => {
    await complete()
    Object.assign(pr, { mergedBy: { login: 'alice' } })
    throw new CliError('timed out')
  })
  await expect(pulls.merge(ctx, current(), token, current)).rejects.toThrow(/其他账号/)
  expect(panelMergeNotice(store, current().id, 'github:42')).toBe(false)
  expect(current().ended).toBeUndefined()
})
