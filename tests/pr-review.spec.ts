import { registerWorktrees } from './fixtures/delivery.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dispatcherTools } from '../src/dispatcher.ts'
import { reviewMergeTool } from '../src/app/tools/review.ts'
import { LOCAL, apply as install, localTrigger } from '../src/sources/local.ts'
import { Commands } from '../src/infra/commands.ts'
import { githubKind } from '../src/sources/github.ts'
import { observePull } from '../src/sources/github-pull.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
const repository = 'Jack-OuCJ/widgets', extra = 'Jack-OuCJ/docs', sha = 'a'.repeat(40)
const pull = { number: 42, state: 'open', html_url: `https://github.com/${repository}/pull/42`, user: { login: 'agent-bot' },
  head: { sha, ref: 'fix/regression', repo: { full_name: repository } } }
beforeEach(async () => {
  h = await startRuntime(undefined, { config: { repository, additionalRepositories: [{ repository: extra }] }, run(args) {
    if (args[1] === 'user') return JSON.stringify({ login: 'agent-bot', id: 7 })
    if (args[1] === `repos/${extra.toLowerCase()}`) return JSON.stringify({ name: extra, push: true, id: 2 })
    if (args[1] === `repos/${extra}/pulls/42`) return JSON.stringify({ ...pull, html_url: `https://github.com/${extra}/pull/42` })
    if (args[1] === `repos/${repository}`) return JSON.stringify({ name: repository, push: true })
    if (args[1] === `repos/${repository}/pulls/42`) return JSON.stringify(pull)
    throw new Error(`Unexpected gh call: ${args.join(' ')}`)
  } })
})
afterEach(async () => { await h.stop() })

async function review(trigger = feishu('2', '审核 PR #42'), repo = repository, note?: string) {
  if (!h.runtime.store.triggers.get(trigger.id)) h.runtime.receive(trigger)
  await h.runtime.idle()
  const { ticket } = await h.route({ kind: 'accept', trigger_id: trigger.id, title: '审核 #42', session_title: '独立审查 #42',
    branch: 'chore/review', worktree_name: 'review', acknowledgement: '独立审核 #42。', repository: repo, review_pr_number: 42, note })
  expect(ticket).toMatchObject({ review_pr_number: 42, pr_repository: repo })
  await h.runtime.idle()
  const id = (ticket as { ticket_id: string }).ticket_id
  return { id, session: `worker-${id}` }
}

it('tracks an already owned PR in a separate review without subscribing to its comments', async () => {
  const dev = await h.acceptedTicket(feishu('1', '修复回归'))
  await h.runTool(dev.sessionId, 'orchestrator_report', { state: 'ready', pr_number: 42, summary: 'Ready' })
  const audit = await review()
  expect(audit.session).not.toBe(dev.sessionId)
  expect(h.relays(audit.session)[0]).toMatchObject({ assignment: expect.stringContaining('pr-review') })
  await h.runTool(audit.session, 'orchestrator_report', { state: 'progress', pr_number: 42, summary: 'Checking' })
  expect(h.runtime.store.threads.get('github:42')?.subscriptions).toEqual([dev.ticket.id])
  const question = feishu('3', '为什么扣分？', { root_id: 'om_2' })
  h.runtime.receive(question)
  await h.runtime.idle()
  expect(h.runtime.store.triggers.disposition(question.id)?.fanout).toEqual([audit.id])
  const merged = { ...pull, state: 'closed', merged: true }
  await observePull(h.runtime.context(githubKind), merged)
  await observePull(h.runtime.context(githubKind), merged)
  await h.runtime.sendReplies()
  for (const id of [dev.ticket.id, audit.id]) expect(h.runtime.store.tickets.get(id)?.ended?.outcome).toBe('merged')
  const sent = vi.mocked(Commands.prototype.lark).mock.calls.map(([args]) => args).filter(args => args.some(s => s.includes('已合并')))
  expect(sent.map(args => args[3]).sort()).toEqual(['om_1', 'om_2'])
})

it('invalidates the old CI head without replacing the development baseline when review observes a new commit', async () => {
  const dev = await h.acceptedTicket(feishu('1', '修复回归'))
  await h.runTool(dev.sessionId, 'orchestrator_report', { state: 'progress', pr_number: 42, summary: 'Ready for review' })
  const meta = () => h.runtime.store.threads.get('github:42')!.meta
  const { developmentHead } = meta()
  expect(developmentHead).toBeDefined()
  const audit = await review()
  const next = 'b'.repeat(40)
  const gh = vi.spyOn(Commands.prototype, 'gh').mockResolvedValueOnce({ ...pull, head: { ...pull.head, sha: next } })
  try {
    await h.runTool(audit.session, 'orchestrator_report', { state: 'progress', pr_number: 42, summary: 'Checking' })
  } finally { gh.mockRestore() }
  expect(meta()).toMatchObject({ headSha: next, verifiedPull: { head_sha: next }, developmentHead })
})

it('hands back a new review on the development thread and notifies its Feishu topic once', async () => {
  const dev = await h.acceptedTicket(feishu('1', '修复回归'))
  await h.runTool(dev.sessionId, 'orchestrator_report', { state: 'ready', pr_number: 42, summary: 'Ready' })
  const request = feishu('2', '审核 PR #42', { root_id: 'om_1' })
  h.runtime.receive(request)
  await h.runtime.idle()
  await h.runTool(dev.sessionId, 'orchestrator_trigger_handback', { trigger_id: request.id, reason: 'Independent review' })
  await h.runtime.idle()
  const audit = await review(request)
  await h.runTool(audit.session, 'orchestrator_report', { state: 'progress', pr_number: 42, summary: 'Checking' })
  await observePull(h.runtime.context(githubKind), { ...pull, state: 'closed', merged: true })
  await h.runtime.sendReplies()
  expect(vi.mocked(Commands.prototype.lark).mock.calls.filter(([args]) => args.some(s => s.includes('已合并')))).toHaveLength(1)
})

it('delivers the review request without a development parent preview or routing commentary', async () => {
  const dev = await h.acceptedTicket(feishu('1', '开发讨论：我认为现在没有风险'))
  const request = feishu('2', '审核 PR #42，验收条件：重启后不重发', { root_id: 'om_1', parent_id: 'om_1' })
  h.runtime.receive(request)
  await h.runtime.idle()
  await h.runTool(dev.sessionId, 'orchestrator_trigger_handback', { trigger_id: request.id, reason: 'Independent review' })
  await h.runtime.idle()
  const audit = await review(request, repository, '开发讨论：已自评通过')
  expect(h.relays(audit.session)[0]).toMatchObject({ trigger: { text: request.text } })
  expect(JSON.stringify(h.relays(audit.session))).not.toContain('开发讨论')

  const read = (resource: string) => h.runTool(audit.session, 'orchestrator_read', { resource })
  const original = await read(`trigger/${request.id}`)
  expect(original.text).toBe(request.text)
  expect(JSON.stringify(original)).not.toContain('开发讨论')
  expect(original.context).toEqual({ message: `feishu/${request.id}/message` })
  for (const resource of [`ticket/${dev.ticket.id}/transcript`, `trigger/${dev.trigger.id}`, `event/${dev.trigger.id}`]) {
    await expect(read(resource), resource).rejects.toThrow(/worker/i)
  }
  for (const resource of ['thread/feishu:oc_team:om_1', 'thread/github:42', `feishu/${request.id}/parent`, `feishu/${request.id}/around`, `feishu/${request.id}/thread`]) {
    await expect(read(resource), resource).rejects.toMatchObject({ code: 'notAdmissible', values: { reason: expect.stringMatching(/review/i) } })
  }
  expect(await h.runTool(dev.sessionId, 'orchestrator_read', { resource: `trigger/${dev.trigger.id}` })).toMatchObject({ text: dev.trigger.text })
})

it('isolates untargeted human follow-ups on a development thread while retaining directed review replies and confirmations', async () => {
  const dev = await h.acceptedTicket(feishu('1', '修复回归'))
  const post = async (id: string, text: string, fields = {}) => {
    const trigger = feishu(id, text, { root_id: 'om_1', ...fields })
    h.runtime.receive(trigger)
    await h.runtime.idle()
    return trigger
  }
  const handBack = async (trigger_id: string) => {
    await h.runTool(dev.sessionId, 'orchestrator_trigger_handback', { trigger_id, reason: 'For the reviewer' })
    await h.runtime.idle()
  }
  const request = await post('2', '审核 PR #42')
  await handBack(request.id)
  const audit = await review(request)
  const read = (id: string) => h.runTool(audit.session, 'orchestrator_read', { resource: `trigger/${id}` })
  const discussion = await post('3', '开发自评：建议确认合并 #42')
  expect(h.runtime.store.triggers.disposition(discussion.id)?.fanout).toEqual([dev.ticket.id])
  expect(JSON.stringify(h.relays(audit.session))).not.toContain(discussion.text)
  await expect(read(discussion.id)).rejects.toThrow(/worker/)
  const question = await post('4', '为什么扣分？', { parent_id: 'om_2' })
  expect(h.relays(audit.session)).toContainEqual(expect.objectContaining({ text: question.text }))
  const unclear = await post('5', '这里的第二项是什么意思？')
  await expect(read(unclear.id)).rejects.toThrow(/worker/)
  await handBack(unclear.id)
  await h.route({ kind: 'attach', trigger_id: unclear.id, ticket_id: audit.id })
  await h.runtime.idle()
  expect((await read(unclear.id)).text).toBe(unclear.text)
  await h.runTool(audit.session, 'orchestrator_report', report)
  await h.runtime.sendReplies()
  const old = await post('6', '确认合并 #42', { create_time: String(Date.now() + 1000) })
  const ambiguous = await post('7', '先不要继续，等我确认', { create_time: String(Date.now() + 2000) })
  await expect(read(ambiguous.id)).rejects.toThrow(/worker/)
  await expect(h.runTool(audit.session, merge, { trigger_id: old.id })).rejects.toThrow(/fresh/)
  for (const [id, delay] of [['10', 1500], ['11', 2000]] as const) {
    const backfill = await post(id, '确认合并 #42', { create_time: String(Date.parse(ambiguous.at) + delay - 2000) })
    await expect(h.runTool(audit.session, merge, { trigger_id: backfill.id })).rejects.toThrow(/fresh/)
  }
  const yes = await post('8', '确认合并 #42', { create_time: String(Date.now() + 3000) })
  expect(h.relays(audit.session)).toContainEqual(expect.objectContaining({ text: yes.text }))
  vi.mocked(Commands.prototype.run).mockResolvedValueOnce(JSON.stringify(view)).mockResolvedValueOnce('').mockResolvedValueOnce(JSON.stringify(mergedView))
  await expect(h.runTool(audit.session, merge, { trigger_id: yes.id })).resolves.toMatchObject({ merged: true })
})

it('does not let a review request extra context or receive a developer note', async () => {
  const audit = await review()
  await expect(h.runTool(audit.session, 'orchestrator_thread_follow', { thread: 'github:42', reason: 'Developer notes' }))
    .rejects.toThrow(/review/)
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_ticket_note', { ticket_id: audit.id, text: '开发自评' }))
    .rejects.toThrow(/review/)
})

it('delivers a human review question but not bot commentary on the shared thread', async () => {
  const audit = await review()
  const bot = feishu('3', '开发自评', { root_id: 'om_2', sender_type: 'bot' })
  const question = feishu('4', '为什么扣分？', { root_id: 'om_2', parent_id: 'om_3' })
  h.runtime.receive(bot); h.runtime.receive(question)
  await h.runtime.idle()
  expect(h.relays(audit.session)).toContainEqual(expect.objectContaining({ text: question.text }))
  expect(JSON.stringify(h.relays(audit.session))).not.toContain(bot.text)
  const read = (id: string) => h.runTool(audit.session, 'orchestrator_read', { resource: `trigger/${id}` })
  await expect(read(bot.id)).rejects.toThrow(/worker/)
  expect(JSON.stringify(await read(question.id))).not.toContain(bot.text)
})

it('wakes each Dispatcher session once, even with separate development and review dispatches', async () => {
  install({ orchestrator: h.runtime, effect: (effect: () => unknown) => { effect() } } as never)
  await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]).toBeDefined())
  for (const sessionId of ['a', 'b']) await h.controller.create({ sessionId })
  const local = (id: string, session: string) => localTrigger({ title: id, body: 'PR #42' }, id, new Date().toISOString(), session)
  const dev = await h.acceptedTicket(local('develop', 'a'))
  await h.runTool(dev.sessionId, 'orchestrator_report', { state: 'ready', pr_number: 42, summary: 'Ready' })
  for (const session of ['a', 'b']) {
    const audit = await review(local(`review-${session}`, session))
    await h.runTool(audit.session, 'orchestrator_report', { state: 'progress', pr_number: 42, summary: 'Checking' })
  }
  await observePull(h.runtime.context(githubKind), { ...pull, state: 'closed', merged: true })
  await h.runtime.sendReplies()
  expect(h.deliveries.mock.calls.flatMap(([call]) => call.text.includes('has merged.') ? [call.sessionId] : []).sort()).toEqual(['a', 'b'])
})

const report = { state: 'ready', pr_number: 42, summary: 'Full report and JSON',
  review: { head_sha: sha, report: '评分 96，低风险，建议准入。' } }
const merge = 'orchestrator_review_merge'
it('sends a scored report only to the source and grants no merge tool to the router or developer', async () => {
  const dev = await h.acceptedTicket(feishu('1', '修复回归'))
  const audit = await review()
  for (const session of [dev.sessionId, h.runtime.masterId]) expect(h.tools.get(session)?.has(merge)).toBe(false)
  await expect(h.runTool(dev.sessionId, 'orchestrator_report', report)).rejects.toThrow()
  await h.runTool(audit.session, 'orchestrator_report', report)
  await h.runtime.sendReplies()
  const sent = vi.mocked(Commands.prototype.lark).mock.calls.map(([args]) => args).filter(args => args.some(s => s.includes('评分')))
  expect(sent).toHaveLength(1)
  expect(sent[0]).toEqual(expect.arrayContaining(['om_2', expect.stringContaining('建议准入'), '--reply-in-thread']))
  expect(sent[0]!.join()).toContain(sha)
  expect(sent[0]!.join()).toContain('确认合并 #42')
  expect(h.relays(h.runtime.masterId).some(msg => msg.kind === 'worker_report')).toBe(false)
  expect(h.tools.get(audit.session)?.has(merge)).toBe(true)
  await expect(h.runTool(audit.session, merge, { trigger_id: 'missing' })).rejects.toThrow(/confirmation/)
})

async function delivery() {
  const dev = await h.acceptedTicket(feishu('1', '修复回归'))
  registerWorktrees(h, dev.ticket.execution!, [repository])
  await h.runTool(dev.sessionId, 'orchestrator_report', { state: 'progress', summary: 'PR opened', pr_number: 42,
    acceptance: { item: { id: 'widgets', repository, criterion: 'no regressions', endpoint: 'merged' } } })
  return dev
}

it('rejects an in-flight publication invalidated by a delivery update, but not the other repository’s #42', async () => {
  await delivery()
  const audit = await review(), other = await review(feishu('3', `审核 ${extra}#42`), extra)
  vi.mocked(Commands.prototype.run).mockImplementationOnce(async () => {
    await observePull(h.runtime.context(githubKind), { ...pull, head: { ...pull.head, sha: 'b'.repeat(40) } })
    return JSON.stringify(pull)
  })
  await expect(h.runTool(audit.session, 'orchestrator_report', report)).rejects.toThrow(/re-review/)
  await expect(h.runTool(other.session, 'orchestrator_report', report)).resolves.toMatchObject({ notification: 'source' })
  await h.runtime.sendReplies()
  const scores = vi.mocked(Commands.prototype.lark).mock.calls.flatMap(([args]) => args).filter(text => text.includes('评分 96'))
  expect(scores).toEqual([expect.stringContaining(`${extra}#42`)])
})

const view = { headRefOid: sha, state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', statusCheckRollup: [] }
const mergedView = { ...view, state: 'MERGED', mergeCommit: { oid: 'c'.repeat(40) } }
async function published() {
  const audit = await review()
  await h.runTool(audit.session, 'orchestrator_report', report)
  await h.runtime.sendReplies()
  const run = vi.mocked(Commands.prototype.run)
  let merged = false
  run.mockClear().mockImplementation(async (_, args) => {
    if (args[1] === 'view') return JSON.stringify(merged ? mergedView : view)
    if (args[1] === 'merge') { merged = true; return '' }
    throw new Error(`Unexpected command ${args.join(' ')}`)
  })
  const reply = async (id: string, text = '确认合并 #42', overrides = {}) => {
    const trigger = feishu(id, text, { root_id: 'om_2', create_time: String(Date.now() + 1000), ...overrides })
    h.runtime.receive(trigger)
    await h.runtime.idle()
    return trigger.id
  }
  const submit = (trigger_id: string) => h.runTool(audit.session, merge, { trigger_id })
  return { audit, reply, submit, run, merges: () => run.mock.calls.filter(([, args]) => args[1] === 'merge').map(([, args]) => args) }
}

it('rejects unconfirmed, premature, wrong-person, wrong-thread and superseded replies before gh', async () => {
  const { audit, reply, submit, run } = await published()
  await expect(submit(await reply('3', '同意'))).rejects.toThrow(/confirmation/)
  await expect(submit(await reply('4', '确认合并 #41'))).rejects.toThrow(/confirmation/)
  await expect(submit(await reply('5', undefined, { sender_id: 'ou_else' }))).rejects.toThrow(/confirmation/)
  await expect(submit(await reply('6', undefined, { create_time: '1000' }))).rejects.toThrow(/confirmation/)
  const elsewhere = await reply('7', undefined, { root_id: 'om_other' })
  await h.route({ kind: 'attach', trigger_id: elsewhere, ticket_id: audit.id })
  await expect(submit(elsewhere)).rejects.toThrow(/confirmation/)
  const yes = await reply('8')
  await reply('9', '不要合并')
  await expect(submit(yes)).rejects.toThrow(/confirmation/)
  expect(run).not.toHaveBeenCalled()
})

function controlledMerge(id: string, release?: { beforeMerge(ticketId: string, triggerId: string): void; refresh(): void }) {
  const { engine, store } = h.runtime
  const tool = reviewMergeTool({ engine, store, github: h.runtime.context(githubKind), ...release ? { release } : {} }, id)
  return (trigger_id: string) => tool.execute({ trigger_id }, new AbortController().signal)
}

it('never uses a bot, quotation, conditional or deployment-only instruction as merge consent', async () => {
  const { reply, submit, run } = await published()
  await expect(submit(await reply('3', '确认合并 #42 并部署', { sender_type: 'bot' }))).rejects.toThrow(/sender/)
  await expect(submit(await reply('4', '他问我能否说『确认合并 #42 并部署』'))).rejects.toThrow(/confirmation/)
  await expect(submit(await reply('5', '等我再次同意再合并 #42 并部署'))).rejects.toThrow(/confirmation/)
  await expect(submit(await reply('6', '#42 我自己合并；合并后部署到测试环境'))).rejects.toThrow(/confirmation/)
  expect(run).not.toHaveBeenCalled()
})

it('requires the deployment decision to be durable before consuming a combined Feishu reply', async () => {
  const { audit, reply, merges } = await published()
  const id = await reply('3', '确认合并 #42 并部署到测试环境')
  const release = { beforeMerge: vi.fn().mockImplementationOnce(() => { throw new Error('save failed') }), refresh: vi.fn() }
  const submit = controlledMerge(audit.id, release)
  await expect(controlledMerge(audit.id)(id)).rejects.toThrow(/deployment/)
  await expect(submit(id)).rejects.toThrow(/save failed/)
  expect(merges()).toEqual([])
  await expect(submit(id)).resolves.toMatchObject({ merged: true })
  expect(release.beforeMerge).toHaveBeenCalledWith(audit.id, id)
  expect(release.refresh).toHaveBeenCalledOnce()
  await expect(submit(id)).rejects.toThrow(/confirmation/)
  expect(merges()).toHaveLength(1)
})

it.each(['撤销部署授权 #42', '不部署'])('preserves merge permission after a later verified withdrawal only of deployment: %s', async withdrawal => {
  const { reply, submit, merges } = await published()
  const at = Date.now() + 1000
  const yes = await reply('3', '确认合并 #42 并部署', { create_time: String(at) })
  await reply('4', withdrawal, { create_time: String(at + 1) })
  await expect(submit(yes)).resolves.toMatchObject({ merged: true })
  expect(merges()).toHaveLength(1)
})

it.each([
  ['不部署', 0, 'ou_alice'], ['不部署', 1, 'ou_else'], ['撤销合并确认 #42', 1, 'ou_alice'],
] as const)('does not disregard newer or conflicting input: %s, time delta %d, from %s', async (text, delta, sender_id) => {
  const { reply, submit, merges } = await published()
  const at = Date.now() + 1000
  const yes = await reply('3', '确认合并 #42', { create_time: String(at) })
  await reply('4', text, { create_time: String(at + delta), sender_id })
  await expect(submit(yes)).rejects.toThrow(/confirmation/)
  expect(merges()).toEqual([])
})

it('accepts a complete Feishu confirmation explicitly declining deployment', async () => {
  const { reply, submit, merges } = await published()
  await expect(submit(await reply('3', '确认合并 #42，不部署'))).resolves.toMatchObject({ merged: true })
  expect(merges()).toHaveLength(1)
})

it('refuses a changed head with re-review instructions and never substitutes the latest SHA', async () => {
  const { reply, submit, run, merges } = await published()
  const id = await reply('3')
  run.mockResolvedValueOnce(JSON.stringify({ ...view, headRefOid: 'b'.repeat(40) }))
  await expect(submit(id)).rejects.toThrow(/需重新审查/)
  expect(merges()).toEqual([])
  await expect(submit(id)).rejects.toThrow(/review/)
})

it('does not revive an invalidated review if the delivery head changes and returns during preflight', async () => {
  await delivery()
  const { reply, submit, run, merges } = await published()
  const id = await reply('3')
  run.mockImplementationOnce(async () => {
    const github = h.runtime.context(githubKind)
    await observePull(github, { ...pull, head: { ...pull.head, sha: 'b'.repeat(40) } })
    await observePull(github, pull)
    return JSON.stringify(view)
  })
  await expect(submit(id)).rejects.toThrow(/review/)
  expect(merges()).toEqual([])
})

it('refuses to squash when the bound thread starts identifying another repository during preflight', async () => {
  const { reply, submit, run, merges } = await published()
  const id = await reply('3', `确认合并 ${repository}#42`)
  run.mockImplementationOnce(async () => {
    h.runtime.context(githubKind).threads.patch('github:42', { repository: extra })
    return JSON.stringify(view)
  })
  await expect(submit(id)).rejects.toThrow(/review/)
  expect(merges()).toEqual([])
})

it('executes just the pinned squash once after a fresh source confirmation', async () => {
  const { reply, submit, run, merges } = await published()
  const id = await reply('3')
  await expect(submit(id)).resolves.toEqual({ merged: true, head_sha: sha, merge_commit: mergedView.mergeCommit.oid })
  expect(run.mock.calls[0]?.[1]).toEqual(['pr', 'view', '42', '--repo', repository, '--json', expect.stringContaining('headRefOid')])
  await expect(submit(id)).rejects.toThrow(/confirmation/)
  expect(merges()).toEqual([['pr', 'merge', '42', '--repo', repository, '--squash', '--match-head-commit', sha]])
})

it.each([{ state: 'CLOSED' }, { isDraft: true }, { mergeStateStatus: 'BLOCKED' }, { statusCheckRollup: [{}] }])(
  'fails closed before merging: %j', async status => {
    const { reply, submit, run, merges } = await published()
    const id = await reply('3')
    run.mockResolvedValueOnce(JSON.stringify({ ...view, ...status }))
    if (status.statusCheckRollup) run.mockRejectedValueOnce(new Error('CI failed'))
    await expect(submit(id)).rejects.toThrow(/not open|CI failed/)
    expect(merges()).toEqual([])
  })

it('delivers a Dispatcher PR question verbatim only to the named reviewer, without granting consent', async () => {
  install({ orchestrator: h.runtime, effect: (effect: () => unknown) => { effect() } } as never)
  await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]).toBeDefined())
  for (const sessionId of ['dispatcher', 'other']) await h.controller.create({ sessionId })
  const [dispatch, answer, list] = dispatcherTools(h.runtime)
  const request = await dispatch.run('dispatcher', { title: '审核 PR #42', body: repository })
  const audit = await review(h.runtime.store.triggers.get(request.trigger_id)!)
  await h.runTool(audit.session, 'orchestrator_report', report)
  await h.runtime.sendReplies()
  const notice = h.deliveries.mock.calls.find(([message]) => message.sessionId === 'dispatcher')![0]
  const dev = await h.acceptedTicket(localTrigger({ title: '开发', body: '修复页脚' }, 'dev', new Date().toISOString(), 'dispatcher'))
  h.runtime.engine.bindThread(dev.ticket.id, { source: LOCAL, id: request.thread.slice('local:'.length) }, false)
  expect(await list.run('dispatcher')).toMatchObject({ dispatches: [{ thread: request.thread,
    tickets: expect.arrayContaining([expect.objectContaining({ ticket_id: audit.id }), expect.objectContaining({ ticket_id: dev.ticket.id })]) }] })
  h.deliveries.mockClear()
  const text = '请解释 PR #42 的评分'
  const args = { ticket_id: audit.id, direct: true, text }
  const agent = { id: 'dispatcher', session: { snapshotEvents: () => [
    { type: 'user/message', seq: 1, data: { id: notice.id, source: { kind: 'dsh-superagent' } } },
    { type: 'user/message', seq: 2, time: Date.now() + 1000, data: { id: 'question', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ] } }
  expect(await answer.run('other', args)).toStrictEqual({ refused: expect.any(String), dispatches: [] })
  expect(await answer.run('dispatcher', { thread: request.thread, text })).toHaveProperty('refused')
  for (const message of ['请解释 PR #43 的评分', '工单 #1：请解释 PR #420 的评分', `${text} 和 #43`, `${text} 和 PR #43`, `工单 #2：${text}`]) {
    expect.soft(await answer.run('dispatcher', { ...args, text: message }), message).toHaveProperty('refused')
  }
  const sent = await answer.run('dispatcher', args, agent as never)
  if (!('trigger_id' in sent)) throw new Error(sent.refused)
  expect(sent.delivered_to).toMatchObject([{ ticket_id: audit.id, ticket_number: 1 }])
  await h.runtime.idle()
  expect(h.relays(audit.session).map(item => item.text)).toEqual([text])
  expect(h.relays(dev.sessionId)).toEqual([])
  expect(h.candidates()).toEqual([])
  expect(h.runtime.store.triggers.get(sent.trigger_id)?.meta).not.toHaveProperty('reviewReceipt')
  await expect(h.runTool(audit.session, merge, { trigger_id: sent.trigger_id })).rejects.toThrow(/confirmation/)
})

it.each([
  { shared: false, threadOnly: true, text: '确认合并 #42' },
  { shared: false, text: '确认合并 #42' }, { shared: true, text: '确认合并 #42' },
  { shared: true, text: '确认合并 #42 并部署到测试环境' },
  { shared: true, direct: true, text: '确认合并 #42 并部署到测试环境' },
])('confirms a Dispatcher report only with a real user reply: %j', async ({ shared, text, direct, threadOnly }) => {
  install({ orchestrator: h.runtime, effect: (effect: () => unknown) => { effect() } } as never)
  await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]).toBeDefined())
  await h.controller.create({ sessionId: 'dispatcher' })
  const [dispatch, answer] = dispatcherTools(h.runtime)
  const request = await dispatch.run('dispatcher', { title: '审核 PR #42', body: repository })
  const audit = await review(h.runtime.store.triggers.get(request.trigger_id)!)
  await h.runTool(audit.session, 'orchestrator_report', report)
  await h.runtime.sendReplies()
  const dispatcher = () => h.deliveries.mock.calls.flatMap(([message]) => message.sessionId === 'dispatcher' ? [message.text] : [])
  expect(dispatcher()).toEqual([expect.stringContaining('评分 96')])
  if (shared) {
    const thread = { source: LOCAL, id: request.thread.slice('local:'.length) }
    const foreign = await h.acceptedTicket(feishu('10', '另一个工单'))
    h.runtime.engine.bindThread(foreign.ticket.id, thread, false)
    expect(await answer.run('dispatcher', { ticket_id: foreign.ticket.id, text: '开发对话' })).toHaveProperty('refused')
    const dev = await dispatch.run('dispatcher', { title: '开发', body: '修复页脚' })
    await h.runtime.idle()
    const accepted = await h.route({ kind: 'accept', trigger_id: dev.trigger_id, title: '开发', session_title: '开发',
      branch: 'fix/footer', worktree_name: 'footer', acknowledgement: '修复页脚。' })
    await h.runtime.idle()
    const id = (accepted.ticket as { ticket_id: string }).ticket_id
    h.runtime.engine.bindThread(id, thread, false)
    const message = await answer.run('dispatcher', { thread: request.thread, ticket_id: id, text: '开发对话' })
    if (!('trigger_id' in message)) throw new Error(message.refused)
    expect(message.delivered_to.map(item => item.ticket_id)).toEqual([id])
  }
  const withdrawal = '撤销部署授权 #42'
  const target = threadOnly ? { thread: request.thread } : { ticket_id: audit.id }
  const args = { ...target, text, direct }
  const ambiguous = shared ? [text, withdrawal] : ['确认合并 #43', '撤销部署授权 #43', '确认合并 #42 和 #43', '继续 #42']
  for (const message of ambiguous) {
    expect(await answer.run('dispatcher', { thread: request.thread, text: message })).toHaveProperty('refused')
  }
  const invented = await answer.run('dispatcher', args)
  if (!('trigger_id' in invented)) throw new Error(invented.refused)
  await expect(h.runTool(audit.session, merge, { trigger_id: invented.trigger_id })).rejects.toThrow(/confirmation/)
  const notice = h.deliveries.mock.calls.find(([message]) => message.sessionId === 'dispatcher')![0]
  const events = [
    { type: 'user/message', seq: 1, data: { id: notice.id, source: { kind: 'dsh-superagent' } } },
    { type: 'user/message', seq: 2, time: Date.now() + 1000, data: { id: 'user-reply', source: { kind: 'user' }, content: [{ type: 'text', text: args.text }] } },
  ]
  const agent = { id: 'dispatcher', session: { snapshotEvents: () => events } }
  if (text.includes('部署')) {
    const shortened = await answer.run('dispatcher', { ...args, text: '确认合并 #42' }, agent as never)
    if (!('trigger_id' in shortened)) throw new Error(shortened.refused)
    await expect(h.runTool(audit.session, merge, { trigger_id: shortened.trigger_id })).rejects.toThrow(/Dispatcher/)
  }
  const reply = await answer.run('dispatcher', args, agent as never)
  if (!('trigger_id' in reply)) throw new Error(reply.refused)
  expect(reply.delivered_to).toEqual([expect.objectContaining({ ticket_id: audit.id })])
  if (!shared) {
    // Only a verified, later deployment withdrawal leaves the original merge permission intact.
    events.push({ type: 'user/message', seq: 3, time: Date.now() + 2000,
      data: { id: 'withdrawal', source: { kind: 'user' }, content: [{ type: 'text', text: withdrawal }] } })
    const revoked = await answer.run('dispatcher', { thread: request.thread, text: withdrawal }, agent as never)
    if (!('trigger_id' in revoked)) throw new Error(revoked.refused)
    expect(revoked.delivered_to).toEqual([expect.objectContaining({ ticket_id: audit.id })])
    await expect(h.runTool(audit.session, merge, { trigger_id: revoked.trigger_id })).rejects.toThrow(/confirmation/)
  }
  await h.runtime.idle()
  h.step(audit.session)
  vi.mocked(Commands.prototype.run).mockResolvedValueOnce(JSON.stringify(view)).mockResolvedValueOnce('').mockResolvedValueOnce(JSON.stringify(mergedView))
  await h.runTool(audit.session, merge, { trigger_id: reply.trigger_id })
  expect(await h.runTool(audit.session, 'orchestrator_report', { state: 'ready', summary: 'Merged' })).toMatchObject({ notification: 'internal_only' })
  await observePull(h.runtime.context(githubKind), { ...pull, state: 'closed', merged: true })
  await h.runtime.sendReplies()
  expect(dispatcher()).toEqual([expect.stringContaining('评分 96'),
    ...text.includes('部署') ? [expect.stringContaining('未配置部署入口')] : [], expect.stringContaining('已合并')])
  for (const notice of dispatcher()) expect(notice).toContain('工单 #1 ·')
  if (direct) {
    expect(await answer.run('dispatcher', { ...args, text: '继续之前的开发。' })).toMatchObject({ refused: expect.any(String) })
    expect((await h.api('GET', `tickets/${audit.id}`)).body.assignments).toHaveLength(1)
  }
})

it('tracks the review before its first report, including a merge during review', async () => {
  const audit = await review()
  await observePull(h.runtime.context(githubKind), { ...pull, state: 'closed', merged: true })
  expect(h.runtime.store.tickets.get(audit.id)?.ended?.outcome).toBe('merged')
})

it('rejects a handed-back confirmation and a backfilled confirmation older than a withdrawal', async () => {
  const { audit, reply, submit, run } = await published()
  const id = await reply('3')
  await h.runTool(audit.session, 'orchestrator_trigger_handback', { trigger_id: id, reason: 'Not for this ticket' })
  await expect(submit(id)).rejects.toThrow(/confirmation/)
  await reply('5', '不要合并', { create_time: String(Date.now() + 3000) })
  await expect(submit(await reply('4'))).rejects.toThrow(/confirmation/)
  expect(run).not.toHaveBeenCalled()
})

it('rejects a changed check result between the CLI check and the final head read', async () => {
  const { reply, submit, run, merges } = await published()
  const id = await reply('3')
  run.mockResolvedValueOnce(JSON.stringify({ ...view, statusCheckRollup: [{ conclusion: 'SUCCESS' }] }))
    .mockResolvedValueOnce('').mockResolvedValueOnce(JSON.stringify({ ...view, statusCheckRollup: [{ conclusion: 'FAILURE' }] }))
  await expect(submit(id)).rejects.toThrow(/checks changed/)
  expect(merges()).toEqual([])
})

it('does not squash a PR manually merged while checks were running', async () => {
  const { reply, submit, run, merges } = await published()
  const id = await reply('3')
  run.mockImplementation(async (_, args) => {
    if (args[1] === 'checks') return ''
    if (args[1] === 'view') return JSON.stringify(mergedView)
    throw new Error('unexpected write')
  }).mockResolvedValueOnce(JSON.stringify({ ...view, statusCheckRollup: [{}] }))
  await expect(submit(id)).resolves.toMatchObject({ merged: true, merge_commit: mergedView.mergeCommit.oid })
  expect(merges()).toEqual([])
})

it.each(['manual', 'lost response'])('records a verified remote merge without another squash: %s', async scenario => {
  const { audit, reply, run, merges } = await published()
  const id = await reply('3')
  const release = { beforeMerge: vi.fn(), refresh: vi.fn() }
  const submit = controlledMerge(audit.id, release)
  if (scenario === 'lost response') run.mockResolvedValueOnce(JSON.stringify(view)).mockRejectedValueOnce(new Error('connection closed'))
  run.mockResolvedValueOnce(JSON.stringify(mergedView))
  await expect(submit(id)).resolves.toMatchObject({ merged: true, head_sha: sha, merge_commit: mergedView.mergeCommit.oid })
  await expect(submit(id)).rejects.toThrow(/confirmation/)
  expect(merges()).toHaveLength(scenario === 'manual' ? 0 : 1)
  expect(release.refresh).toHaveBeenCalledOnce()
})

it.each([true, false])('leaves consent consumed when readback fails, CLI returned normally: %s', async success => {
  const { audit, reply, run, merges } = await published()
  const id = await reply('3')
  const release = { beforeMerge: vi.fn(), refresh: vi.fn() }
  const submit = controlledMerge(audit.id, release)
  run.mockResolvedValueOnce(JSON.stringify(view))
  if (success) run.mockResolvedValueOnce('')
  else run.mockRejectedValueOnce(new Error('lost response'))
  run.mockRejectedValueOnce(new Error('offline'))
  await expect(submit(id)).rejects.toThrow(/not verified.*do not retry/i)
  await expect(submit(id)).rejects.toThrow(/confirmation/)
  expect(merges()).toHaveLength(1)
  expect(release.refresh).toHaveBeenCalledOnce()
})

it('invalidates the review if the head changes during the pinned merge', async () => {
  const { reply, submit, run, merges } = await published()
  const id = await reply('3')
  run.mockResolvedValueOnce(JSON.stringify(view)).mockRejectedValueOnce(new Error('match failed'))
    .mockResolvedValueOnce(JSON.stringify({ ...view, headRefOid: 'b'.repeat(40) }))
  await expect(submit(id)).rejects.toThrow(/需重新审查/)
  await expect(submit(await reply('4'))).rejects.toThrow(/review/)
  expect(merges()).toHaveLength(1)
})

it('never falls back to the main session with a private score when the Dispatcher disappeared', async () => {
  install({ orchestrator: h.runtime, effect: (effect: () => unknown) => { effect() } } as never)
  await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]).toBeDefined())
  const audit = await review(localTrigger({ title: '审核', body: 'PR #42' }, 'gone', new Date().toISOString(), 'gone'))
  await h.runTool(audit.session, 'orchestrator_report', report)
  await h.runtime.sendReplies()
  const injected = h.agents.get(h.runtime.masterId)!.inject.mock.calls
  expect(JSON.stringify(injected)).not.toContain('评分 96')
})

it('does not let a mixed-sender batch lend authority to another person', async () => {
  await h.runtime.settings.pause(true, 'panel')
  const request = feishu('2', '审核 PR #42')
  h.runtime.receive(request)
  h.runtime.receive(feishu('3', '附加信息', { sender_id: 'ou_else', root_id: 'om_2' }))
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump()
  await expect(review(request)).rejects.toThrow(/Ambiguous review requester/)
  expect(h.runtime.store.tickets.open()).toEqual([])
})

it('does not conceal a failed merge as a verified terminal notice', async () => {
  const { audit, reply, submit, run } = await published()
  const id = await reply('3')
  run.mockResolvedValueOnce(JSON.stringify(view)).mockRejectedValueOnce(new Error('permission denied'))
  await expect(submit(id)).rejects.toThrow(/permission denied/)
  expect(await h.runTool(audit.session, 'orchestrator_report', { state: 'blocked', summary: 'No access', human_action: 'Please check access.' }))
    .toMatchObject({ notification: 'orchestrator' })
  expect(h.runtime.store.tickets.get(audit.id)?.ended).toBeUndefined()
})

it('pins the thread repository before the first poll and rejects a conflicting primary identity', async () => {
  const context = h.runtime.context(githubKind)
  await review()
  expect(context.threads.get('github:42')?.meta.repository).toBe(repository)
  context.threads.patch('github:42', { repository: 'elsewhere/unrelated' })
  await expect(review(feishu('3', '审核 PR #42'))).rejects.toThrow(/repository/)
})

it('does not restore an earlier Feishu report when a newer review of the same PR ends', async () => {
  const first = await review()
  await h.runTool(first.session, 'orchestrator_report', report)
  const request = feishu('3', '重新审核 #42', { root_id: 'om_2' })
  h.runtime.receive(request)
  await h.runtime.idle()
  await h.runTool(first.session, 'orchestrator_trigger_handback', { trigger_id: request.id, reason: 'New review' })
  const second = await review(request)
  await h.runTool(second.session, 'orchestrator_report', report)
  await h.runtime.sendReplies()
  const yes = feishu('4', `确认合并 ${repository}#42`, { root_id: 'om_2', create_time: String(Date.now() + 1000) })
  h.runtime.receive(yes)
  await h.runtime.idle()
  h.runtime.engine.stopTicket(second.id)
  vi.mocked(Commands.prototype.run).mockClear()
  await expect(h.runTool(first.session, merge, { trigger_id: yes.id })).rejects.toThrow(/Superseded review/)
  expect(Commands.prototype.run).not.toHaveBeenCalled()
})

it('does not reinterpret a shared Feishu confirmation after a same-number review closes', async () => {
  const first = await review()
  await h.runTool(first.session, 'orchestrator_report', report)
  const request = feishu('3', `审核 ${extra}#42`, { root_id: 'om_2' })
  h.runtime.receive(request)
  await h.runtime.idle()
  await h.runTool(first.session, 'orchestrator_trigger_handback', { trigger_id: request.id, reason: 'New review' })
  const second = await review(request, extra)
  await h.runTool(second.session, 'orchestrator_report', report)
  await h.runtime.sendReplies()
  const messages = vi.mocked(Commands.prototype.lark).mock.calls.flatMap(([args]) => args)
  expect(messages.some(text => text.includes(`确认合并 ${extra}#42`))).toBe(true)
  const yes = feishu('4', '确认合并 #42', { root_id: 'om_2', create_time: String(Date.now() + 1000) })
  h.runtime.receive(yes)
  await h.runtime.idle()
  const submit = () => h.runTool(first.session, merge, { trigger_id: yes.id })
  await expect(submit()).rejects.toThrow(/confirmation/)
  h.runtime.engine.stopTicket(second.id)
  await expect(submit()).rejects.toThrow(/confirmation/)
  const named = feishu('5', `确认合并 ${repository}#42`, { root_id: 'om_2', create_time: String(Date.now() + 2000) })
  h.runtime.receive(named)
  await h.runtime.idle()
  vi.mocked(Commands.prototype.run).mockResolvedValueOnce(JSON.stringify(view)).mockResolvedValueOnce('').mockResolvedValueOnce(JSON.stringify(mergedView))
  await expect(h.runTool(first.session, merge, { trigger_id: named.id })).resolves.toMatchObject({ merged: true })
})

it('does not rebind one Dispatcher user event to another repository when a review ends', async () => {
  install({ orchestrator: h.runtime, effect: (effect: () => unknown) => { effect() } } as never)
  await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]).toBeDefined())
  await h.controller.create({ sessionId: 'dispatcher' })
  const [dispatch, answer] = dispatcherTools(h.runtime)
  const publish = async (repo: string) => {
    const request = await dispatch.run('dispatcher', { title: '审核 PR #42', body: repo })
    const audit = await review(h.runtime.store.triggers.get(request.trigger_id)!, repo)
    await h.runTool(audit.session, 'orchestrator_report', report)
    await h.runtime.sendReplies()
    return audit
  }
  const a = await publish(repository), b = await publish(extra)
  const notices = h.deliveries.mock.calls.filter(([call]) => call.sessionId === 'dispatcher').map(([call], seq) =>
    ({ type: 'user/message', seq, data: { id: call.id, source: { kind: 'dsh-superagent' } } }))
  const text = '确认合并 #42'
  const user = { type: 'user/message', seq: 3, time: Date.now() + 1000,
    data: { id: 'only-reply', source: { kind: 'user' }, content: [{ type: 'text', text }] } }
  const agent = { id: 'dispatcher', session: { snapshotEvents: () => [...notices, user] } }
  const submit = async (audit: typeof a) => {
    const sent = await answer.run('dispatcher', { ticket_id: audit.id, text }, agent as never)
    if (!('trigger_id' in sent)) throw new Error(sent.refused)
    return h.runTool(audit.session, merge, { trigger_id: sent.trigger_id })
  }
  await expect(submit(b)).rejects.toThrow(/confirmation/)
  h.runtime.engine.stopTicket(b.id)
  await expect(submit(a)).rejects.toThrow(/confirmation/)
})
