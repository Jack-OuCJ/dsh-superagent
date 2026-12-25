import { registerWorktrees } from './fixtures/delivery.ts'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { key } from '../src/core/index.ts'
import { ReleaseLedger } from '../src/app/release-ledger.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { observePull } from '../src/sources/github-pull.ts'
import { githubKind } from '../src/sources/github.ts'
import { LOCAL, apply as install } from '../src/sources/local.ts'
import { dispatcherTools } from '../src/dispatcher.ts'

const repository = 'Jack-OuCJ/widgets', sha = 'a'.repeat(40), commit = 'c'.repeat(40)
const pull = { number: 42, state: 'open', html_url: `https://github.com/${repository}/pull/42`, user: { login: 'author' },
  head: { sha, ref: 'fix/example', repo: { full_name: repository } } }
let mergedAt: string | undefined
let merges = 0
let h: Host, reviewId: string, log: string, merged: boolean, head: string, verified: boolean
beforeEach(async () => {
  mergedAt = undefined; merges = 0; merged = false; head = sha; verified = true
  h = await startRuntime(undefined, { config: { repository }, run(args) {
    if (args[1] === 'user') return JSON.stringify({ login: 'agent-bot', id: 7 })
    if (args[1] === `repos/${repository}`) return JSON.stringify({ name: repository, push: true })
    if (args[1] === `repos/${repository}/pulls/42`) return JSON.stringify(pull)
    if (args[1] === 'merge') { merges++; merged = true; return '' }
    if (args[1] === 'view') {
      if (merged) mergedAt ??= new Date().toISOString()
      return JSON.stringify({ isDraft: false, mergeStateStatus: 'CLEAN', statusCheckRollup: [], state: merged ? 'MERGED' : 'OPEN',
        headRefOid: head, mergedAt: mergedAt ?? null, mergeCommit: merged && verified ? { oid: commit } : null })
    }
    throw new Error(`Unexpected gh call: ${args.join(' ')}`)
  } })
  const dir = h.runtime.machine.stateDir, executable = join(dir, 'fake-release')
  log = join(dir, 'starts')
  writeFileSync(log, '')
  writeFileSync(executable, `#!${process.execPath}
const fs = require('fs'), req = JSON.parse(process.argv[3]), log = ${JSON.stringify(log)}
if (process.argv[2] === 'start') {
  console.log('READY')
  let input = ''
  process.stdin.on('data', chunk => { input += chunk })
  process.stdin.on('end', () => {
    if (input !== 'GO\\n') return
    const startedAt = fs.existsSync(log + '.clock') ? fs.readFileSync(log + '.clock', 'utf8') : new Date().toISOString()
    fs.appendFileSync(log, req.commit + '\\n')
    console.log(JSON.stringify({ executionId: req.executionId, status: 'succeeded', startedAt }))
  })
}`)
  chmodSync(executable, 0o700)
  writeFileSync(join(dir, 'releases.json'), JSON.stringify({targets:[{ repository, executable, source:'feishu', actors:['ou_alice'], target:'测试环境' }]}), {mode:0o600})
  const request = feishu('2', '审核 PR #42')
  h.runtime.receive(request); await h.runtime.idle()
  const { ticket } = await h.route({kind:'accept', trigger_id:request.id, title:'审核 #42', session_title:'独立审查 #42',
    branch:'chore/review', worktree_name:'review', acknowledgement:'独立审核 #42。', repository, review_pr_number:42})
  reviewId = (ticket as {ticket_id:string}).ticket_id
  await h.runtime.idle()
  await h.runTool(`worker-${reviewId}`, 'orchestrator_report', { state:'ready', pr_number:42, summary:'Full report', review:{head_sha:sha,report:'评分 96，低风险。'} })
  await h.runtime.sendReplies()
})
afterEach(async () => { await h.stop() })
function reply(id='3', text='#42 我自己合并；合并后部署到测试环境', sender='ou_alice') {
  const input = feishu(id, text, {root_id:'om_2', sender_id:sender, create_time:String(Date.now()+Number(id)*100)})
  h.runtime.receive(input)
  return input
}
async function reconcile() {
  await h.runtime.releases.check()
  await h.runtime.idle()
  await h.runtime.releases.check()
  await h.runtime.idle()
}
it('records a successful host deployment against the agreed development item, not just the review', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '修复回归，部署到测试环境'))
  const { branch } = ticket.execution!
  registerWorktrees(h, ticket.execution!, [repository])
  const ref = pull.head.ref, login = pull.user.login
  try {
    pull.head.ref = branch!; pull.user.login = 'agent-bot'
    await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'tested', pr_number: 42, acceptance: {
      item: { id: 'widgets', repository, criterion: 'deployed', endpoint: 'deployed', environment: '测试环境' }, seal: true,
      evidence: { id: 'widgets', revision: 1, version: sha, kind: 'verification', receipt: 'tested' } } })
    const approval = reply()
    await reconcile()
    merged = true
    await observePull(h.runtime.context(githubKind), { ...pull, state: 'closed', merged: true })
    await reconcile()
    expect(readFileSync(log, 'utf8')).toBe(`${commit}\n`)
    expect((await h.api('GET', `tickets/${ticket.id}`)).body).toMatchObject({ acceptance: { status: 'met', items: [
      { evidence: [{ kind: 'verification' }, { kind: 'deployment', environment: '测试环境', version: sha, trigger: approval.id }] }] } })
  } finally { pull.head.ref = ref; pull.user.login = login }
})

it('numbers independent acceptances of a single input before launch and reuses both decisions on replay', () => {
  h.runtime.effects.hold(['launch'])
  const input = reply('3', '独立验证两个目标')
  const { engine, store } = h.runtime
  const accept = (id: string) => engine.assessRelease(input.id, id, repository, `验证 ${id}`).ticketId!
  const ids = [accept('one'), accept('two')]
  expect(ids.map(id => store.tickets.get(id))).toMatchObject([1, 2].map(i => ({ origin: { triggerId: input.id }, ticketNumber: i + 1 })))
  expect([accept('one'), accept('two')]).toEqual(ids)
  expect(store.tickets.list()).toHaveLength(3) // Includes the original review.
  expect(store.receipts.get(key('ack', input.id))).toBeUndefined()
  expect(readFileSync(log, 'utf8')).toBe('')
})

it('labels the local deployment result with the deployment ticket, not the original review', async () => {
  install({ orchestrator: h.runtime, effect: (effect: () => unknown) => { effect() } } as never)
  await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]).toBeDefined())
  const session = 'dispatcher', dir = h.runtime.machine.stateDir
  writeFileSync(join(dir, 'releases.json'), JSON.stringify({ targets: [{ repository, executable: join(dir, 'fake-release'),
    source: LOCAL, actors: ['owner'], target: '测试环境' }] }))
  await h.controller.create({ sessionId: session })
  const [dispatch, answer] = dispatcherTools(h.runtime)
  const request = await dispatch.run(session, { title: '审核 PR #42', body: repository })
  await h.runtime.idle()
  const result = await h.route({ kind: 'accept', trigger_id: request.trigger_id, title: '审核 #42', session_title: '审核 #42',
    branch: 'chore/local-review', worktree_name: 'local-review', acknowledgement: '审核 #42。', repository, review_pr_number: 42 })
  const id = (result.ticket as { ticket_id: string }).ticket_id
  await h.runtime.idle()
  await h.runTool(`worker-${id}`, 'orchestrator_report', { state: 'ready', pr_number: 42, summary: 'Full report', review: { head_sha: sha, report: '评分 96。' } })
  await h.runtime.sendReplies()
  const notices = () => h.deliveries.mock.calls.flatMap(([message]) => message.sessionId === session ? [message] : [])
  expect(notices()[0]?.text).toContain('工单 #2 ·')
  const text = '#42 我自己合并；合并后部署到测试环境'
  const agent = { id: session, session: { snapshotEvents: () => [
    { type: 'user/message', seq: 1, data: { id: notices()[0]!.id, source: { kind: 'dsh-superagent' } } },
    { type: 'user/message', seq: 2, time: Date.now() + 1000, data: { id: 'reply', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ] } }
  expect(await answer.run(session, { ticket_id: id, text }, agent as never)).toHaveProperty('trigger_id')
  await reconcile()
  merged = true
  await reconcile()
  await h.runtime.sendReplies()
  const task = h.runtime.store.tickets.list().find(t => t.releaseId)
  expect(task?.ticketNumber).toBe(3)
  expect(notices().find(m => m.text.includes('部署成功'))?.text).toContain(`工单 #3 · ${task!.title}`)
})

it('dispatches once from the verified grant after manual squash and review closure', async () => {
  const input=reply()
  await reconcile()
  expect(h.runtime.store.tickets.list()).toHaveLength(1)
  merged=true
  await observePull(h.runtime.context(githubKind), {...pull,state:'closed',merged:true})
  await reconcile()
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
  expect(h.runtime.store.triggers.disposition(input.id)?.decisionId).toBeUndefined()
  expect(readFileSync(log,'utf8')).toBe(`${commit}\n`)
  h.runtime.receive(input); reply('4'); await reconcile()
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
  expect(readFileSync(log,'utf8')).toBe(`${commit}\n`)
})

it('does not route the deployment reply again as ordinary work when a review hands it back', async () => {
  const input = reply()
  await reconcile()
  const result = await h.runTool(`worker-${reviewId}`, 'orchestrator_trigger_handback', {trigger_id:input.id,reason:'Separate deployment'})
  expect(result.queued).toBe(false)
  expect(() => h.runtime.engine.attach(reviewId, input.id)).toThrow()
  await h.runtime.idle()
  expect(h.candidates()).not.toContain(input.id)
  await expect(h.route({kind:'accept', trigger_id:input.id, title:'duplicate', session_title:'部署', worktree_name:'duplicate',
    branch:'chore/duplicate', acknowledgement:'开始部署。', repository})).rejects.toThrow()
})

it('rechecks the exact remote mapping after a lost signal and restart', async () => {
  reply()
  await reconcile()
  await observePull(h.runtime.context(githubKind), {...pull,state:'closed',merged:true})
  merged = true; verified = false
  await h.restart(); await reconcile()
  expect(readFileSync(log,'utf8')).toBe('')
  verified = true; await reconcile()
  expect(readFileSync(log,'utf8')).toBe(`${commit}\n`)
})

it('accepts fresh deployment-only input even after review closure', async () => {
  merged = true
  await observePull(h.runtime.context(githubKind), {...pull,state:'closed',merged:true})
  reply(); await reconcile()
  expect(readFileSync(log,'utf8')).toBe(`${commit}\n`)
})

it.each(['wrong_person','revoked','changed','forbidden','stopped'] as const)('does not start after %s', async reason => {
  reply('3',reason === 'forbidden' ? '#42 部署到生产环境' : undefined, reason === 'wrong_person' ? 'ou_bob' : undefined)
  await reconcile()
  if (reason === 'revoked') reply('4', '取消部署 #42')
  if (reason === 'changed') head = 'f'.repeat(40)
  if (reason === 'stopped') h.runtime.engine.stopTicket(reviewId)
  merged = true; await reconcile()
  expect(readFileSync(log,'utf8')).toBe('')
  expect(h.runtime.store.tickets.list()).toHaveLength(1)
})

it.each(['before', 'after'])('rejects deployment when a shared-thread hold arrives %s the older grant', async order => {
  const dev = await h.acceptedTicket(feishu('7', '继续开发'))
  h.runtime.engine.followForContext(dev.ticket.id, { source: 'feishu', id: 'oc_team:om_2' })
  const hold = () => reply('9', '暂停，等我重新确认')
  if (order === 'before') hold()
  reply('3', '确认合并 #42 并部署到测试环境')
  await reconcile()
  if (order === 'after') hold()
  merged = true
  await reconcile()
  expect(readFileSync(log, 'utf8')).toBe('')
})

it('fences a queued deployment on a shared-thread hold even after the merge tool recorded success', async () => {
  const dev = await h.acceptedTicket(feishu('7', '继续开发'))
  h.runtime.engine.followForContext(dev.ticket.id, { source: 'feishu', id: 'oc_team:om_2' })
  const resume = h.runtime.effects.hold(['launch'])
  const input = reply('3', '确认合并 #42 并部署到测试环境')
  await reconcile()
  await h.runTool(`worker-${reviewId}`, 'orchestrator_review_merge', { trigger_id: input.id })
  await reconcile()
  expect(h.runtime.store.tickets.get(reviewId)?.review?.published?.merged).toBe(commit)
  expect(h.runtime.store.tickets.list().some(t => t.releaseId)).toBe(true)
  reply('9', '先别继续，等我确认')
  resume(); await reconcile()
  expect(readFileSync(log, 'utf8')).toBe('')
})

it('blocks a queued deployment when its review thread now identifies another repository', async () => {
  const resume = h.runtime.effects.hold(['launch'])
  merged = true; reply(); await reconcile()
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
  h.runtime.context(githubKind).threads.patch('github:42', { repository: 'Jack-OuCJ/docs' })
  resume(); await reconcile()
  expect(readFileSync(log,'utf8')).toBe('')
})

it('keeps the separate deployment after withdrawing merge confirmation', async () => {
  const input = reply('3', '确认合并 #42 并部署到测试环境')
  await reconcile(); reply('4', '取消合并 #42')
  await expect(h.runTool(`worker-${reviewId}`, 'orchestrator_review_merge', {trigger_id:input.id})).rejects.toThrow()
  merged = true; await reconcile()
  expect(readFileSync(log,'utf8')).toBe(`${commit}\n`)
})

it('persists intent before squash, alerts on storage failure, then resumes only with durable evidence', async () => {
  const fault = vi.spyOn(ReleaseLedger.prototype, 'grant').mockImplementation(() => { throw new Error('disk unavailable') })
  const input = reply('3', '确认合并 #42 并部署到测试环境')
  await expect(h.runtime.releases.check()).rejects.toThrow()
  await expect(h.runTool(`worker-${reviewId}`, 'orchestrator_review_merge', {trigger_id:input.id})).rejects.toThrow()
  expect(merges).toBe(0)
  expect(h.runtime.store.tickets.get(reviewId)?.ended).toBeUndefined()
  expect(h.runtime.store.keys('release-input:')).toHaveLength(1)
  await h.runtime.sendReplies()
  expect(h.runtime.store.replyStatus(key('release-notice',input.id,'storage'))).toBe('sent')
  fault.mockRestore(); await reconcile()
  await h.runTool(`worker-${reviewId}`, 'orchestrator_review_merge', {trigger_id:input.id})
  await reconcile()
  expect(merges).toBe(1)
  expect(readFileSync(log,'utf8')).toBe(`${commit}\n`)
})

it('revalidates withdrawal between grant and launch even if the grant had already been bound', async () => {
  const release = h.runtime.effects.hold(['launch'])
  merged = true; reply(); await reconcile()
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
  reply('4','撤销部署 #42'); await reconcile()
  release(); await reconcile()
  expect(readFileSync(log,'utf8')).toBe('')
})

it.each(['review', 'manual', 'late'])('measures the %s path from the remote merge to first operation', async path => {
  const clock = vi.useFakeTimers({toFake:['setInterval','clearInterval','Date']})
  try {
    await h.restart()
    const input = reply('3',path === 'review' ? '确认合并 #42 并部署到测试环境' : '#42 我自己合并；合并后部署到测试环境')
    await reconcile()
    const ledger = new ReleaseLedger(h.runtime.machine.stateDir)
    const { id } = ledger.pending()[0]!
    const at = Date.now()
    mergedAt = new Date(at).toISOString()
    const discovery = path === 'review' ? 0 : 10_000
    const delay = path === 'late' ? 31_000 : discovery + 500
    writeFileSync(log + '.clock', new Date(at + delay).toISOString())
    if (path !== 'review') {
      merged = true
      await clock.advanceTimersByTimeAsync(10000)
    } else {
      await h.runTool(`worker-${reviewId}`, 'orchestrator_review_merge', {trigger_id: input.id})
    }
    await h.runtime.releases.drain()
    await h.runtime.idle()
    expect(merges).toBe(path === 'review' ? 1 : 0)
    expect(readFileSync(log, 'utf8')).toBe(`${commit}\n`)
    const facts = ledger.get(id)!
    expect(facts.mergedAt).toBe(mergedAt)
    expect(Date.parse(facts.discoveredAt!) - at).toBe(discovery)
    expect(Date.parse(facts.queuedAt!) - at).toBe(discovery)
    expect(Date.parse(facts.startedAt!) - Date.parse(facts.queuedAt!)).toBe(delay - discovery)
    expect(Date.parse(facts.startedAt!) - Date.parse(facts.mergedAt!) <= 30000).toBe(path !== 'late')
  } finally { clock.useRealTimers() }
})

it('honors a fresh grant after an unstarted deployment was cancelled', async () => {
  const release = h.runtime.effects.hold(['launch'])
  merged=true; reply(); await reconcile()
  reply('4','撤销部署 #42'); await reconcile()
  release(); await reconcile()
  expect(readFileSync(log,'utf8')).toBe('')
  reply('5'); await reconcile()
  expect(h.runtime.store.tickets.list().filter(t => t.releaseId && !t.ended)).toHaveLength(0)
  expect(readFileSync(log,'utf8')).toBe(`${commit}\n`)
})

it('withdraws earlier grants across reports for this conversation and PR', async () => {
  reply()
  await reconcile()
  const request = reply('4', '重新审核 #42')
  await h.runtime.idle()
  await h.runTool(`worker-${reviewId}`, 'orchestrator_trigger_handback', { trigger_id: request.id, reason: 'New review' })
  const { ticket } = await h.route({ kind: 'accept', trigger_id: request.id, title: '审核 #42', session_title: '独立审查 #42',
    branch: 'chore/review-again', worktree_name: 'review-again', acknowledgement: '独立审核 #42。', repository, review_pr_number: 42 })
  const second = (ticket as { ticket_id: string }).ticket_id
  await h.runtime.idle()
  await h.runTool(`worker-${second}`, 'orchestrator_report', { state: 'ready', pr_number: 42, summary: 'Full report',
    review: { head_sha: sha, report: '评分 96，低风险。' } })
  await h.runtime.sendReplies()
  reply('5', '取消部署 #42')
  await reconcile()
  merged = true
  await reconcile()
  expect(readFileSync(log, 'utf8')).toBe('')
})

it('does not reopen the adapter ticket for ordinary follow-ups', async () => {
  merged = true
  reply()
  await reconcile()
  const deployment = h.runtime.store.tickets.list().find(t => t.releaseId)!
  expect(deployment.ended).toBeDefined()
  const other = feishu('7', '另一个问题')
  h.runtime.receive(other)
  expect(() => h.runtime.engine.attach(deployment.id, other.id)).toThrow()
  expect(h.runtime.store.tickets.get(deployment.id)?.ended).toBeDefined()
})

it('does not automatically retry a failed launch before a human retry', async () => {
  const fail = vi.spyOn(ReleaseLedger.prototype, 'run').mockRejectedValueOnce(new Error('unavailable'))
  try {
    reply()
    await reconcile()
    const before = h.runtime.executor.activeCount()
    merged = true
    await reconcile()
    expect(readFileSync(log, 'utf8')).toBe('')
    const task = h.runtime.store.tickets.list().find(t => t.releaseId)!
    expect(task.assignments.at(-1)?.report?.state).toBe('failed')
    expect(h.runtime.executor.activeCount()).toBe(before) // The review Worker is still running.
    h.runtime.engine.retryTicket(task.id)
    await reconcile()
    expect(readFileSync(log, 'utf8')).toBe(`${commit}\n`)
  } finally { fail.mockRestore() }
})

it.each(['debug', 'broken'])('does not use %s observations as the deployment ledger', async mode => {
  const dir = join(h.runtime.store.tickets.get(reviewId)!.execution!.directory, 'observability')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'active-v2.json'), JSON.stringify({ ticket: reviewId }))
  const path = join(dir, 'runtime.jsonl')
  if (mode === 'broken') mkdirSync(path)
  merged = true
  const trigger = reply()
  await reconcile()
  await h.runtime.sendReplies()
  h.runtime.receive(trigger)
  await reconcile()
  expect(readFileSync(log, 'utf8')).toBe(`${commit}\n`)
  if (mode === 'debug') {
    const raw = readFileSync(path, 'utf8')
    expect(raw).not.toContain(trigger.text)
    const events = raw.trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'release.state')
    const grant = events.find(row => row.status === 'waiting')
    expect(grant.triggerId).toBe(trigger.id)
    const receipt = h.runtime.store.receipts.get(key('release-notice', trigger.id, grant.releaseId))!
    expect(receipt.status).toBe('sent')
    expect(events.at(-1).reportedAt).toBe(receipt.sentAt)
    expect(events.at(-1)).toMatchObject({ releaseId: grant.releaseId, commit, status: 'succeeded', startedAt: expect.any(String), reportedAt: expect.any(String) })
  }
})

it('does not substitute enqueuing a result for sending it to the original channel', async () => {
  const allowReplies = h.runtime.effects.hold(['reply'])
  const ledger = new ReleaseLedger(h.runtime.machine.stateDir)
  const trigger = reply()
  await h.runtime.releases.check()
  const { id } = ledger.pending()[0]!
  merged = true
  await h.runtime.releases.check()
  await h.runtime.effects.idle('launch')
  await h.runtime.releases.check()
  const message = key('release-notice', trigger.id, id)
  expect(h.runtime.store.replyStatus(message)).toBe('pending')
  expect(ledger.get(id)?.reportedAt).toBeUndefined()
  allowReplies()
  await h.runtime.sendReplies()
  await h.runtime.releases.check()
  expect(ledger.get(id)?.reportedAt).toBe(h.runtime.store.receipts.get(message)?.sentAt)
  expect(ledger.pending()).toHaveLength(0)
  expect(readFileSync(log, 'utf8')).toBe(`${commit}\n`)
})
