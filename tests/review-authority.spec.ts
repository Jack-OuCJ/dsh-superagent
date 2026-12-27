import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { githubKind } from '../src/sources/github.ts'
import { observePull } from '../src/sources/github-pull.ts'
import { commentTrigger } from '../src/sources/github-trigger.ts'
import { feishu, MEMBER, startRuntime, type Host } from './fixtures/host.ts'

const repository = 'Jack-OuCJ/widgets', sha = 'a'.repeat(40)
const pull = { number: 42, state: 'open', draft: false, additions: 180, deletions: 19,
  html_url: `https://github.com/${repository}/pull/42`, user: { login: 'agent-bot' },
  head: { sha, ref: 'fix/regression', repo: { full_name: repository } } }
const merge = 'orchestrator_review_merge', commit = 'c'.repeat(40)
const clean = { state: 'OPEN', headRefOid: sha, isDraft: false, mergeStateStatus: 'CLEAN',
  statusCheckRollup: [{ name: 'required', status: 'COMPLETED', conclusion: 'SUCCESS' }] }
let h: Host
let remote: typeof clean, mergedAt: string | undefined
let onChecks: (() => void) | undefined

beforeEach(async () => {
  remote = clean; mergedAt = undefined; onChecks = undefined
  h = await startRuntime(undefined, { config: { repository }, run(args) {
    if (args[1] === 'user') return JSON.stringify({ login: 'agent-bot', id: 7 })
    if (args[1] === `repos/${repository}`) return JSON.stringify({ name: repository, push: true })
    if (args[1] === `repos/${repository}/pulls/42`) return JSON.stringify(pull)
    if (args[1] === 'view') return JSON.stringify(mergedAt ? { ...remote, state: 'MERGED', mergedAt, mergeCommit: { oid: commit } } : remote)
    if (args[1] === 'checks') { onChecks?.(); return '' }
    if (args[1] === 'merge') { mergedAt = new Date().toISOString(); return '' }
    throw new Error(`Unexpected gh call: ${args.join(' ')}`)
  } })
  // An eligible target in the disposable host: count even attempts before the READY/GO handshake.
  const executable = join(h.directory, 'fake-release')
  writeFileSync(executable, `#!${process.execPath}
const request = JSON.parse(process.argv[3])
require('node:fs').appendFileSync(${JSON.stringify(join(h.directory, 'calls'))}, process.argv[2] + ':' + request.commit)
console.log('READY')
process.stdin.once('data', data => {
  if (String(data) === 'GO\\n') console.log(JSON.stringify({ executionId: request.executionId, status: 'succeeded', startedAt: new Date().toISOString() }))
})`, { mode: 0o700 })
  writeFileSync(join(h.directory, 'releases.json'), JSON.stringify({ targets: [
    { repository, executable, source: 'feishu', actors: [MEMBER], target: 'staging' },
  ] }), { mode: 0o600 })
})
afterEach(async () => { await h.stop() })

async function noDeployment(state: 'open' | 'merged') {
  await h.runtime.releases.check()
  await h.runtime.idle()
  expect(existsSync(join(h.directory, 'calls'))).toBe(false)
  expect((await h.api('GET', 'tickets')).body.items).toHaveLength(state === 'open' ? 2 : 0)
  expect((await h.api('GET', 'tickets?state=ended')).body.items).toHaveLength(state === 'merged' ? 2 : 0)
}

async function scoredReview() {
  const dev = await h.acceptedTicket(feishu('1', '开发讨论：修复回归，交到 PR。'))
  await h.runTool(dev.sessionId, 'orchestrator_report', { state: 'ready', pr_number: 42, summary: '开发自评通过，变更 199 行。' })
  const approval = commentTrigger({ id: 7, user: { login: 'alice', type: 'User' }, state: 'APPROVED', commit_id: sha,
    submitted_at: new Date().toISOString() }, { number: 42, isPr: true, url: pull.html_url }, 'review', 'agent-bot')
  h.runtime.receive(approval)
  await h.runtime.idle()
  expect(h.relays(dev.sessionId)).toContainEqual(expect.objectContaining({ text: approval.text }))
  expect(h.tools.get(dev.sessionId)?.has(merge)).toBe(false)
  expect((await h.api('GET', 'tickets')).body.items).toHaveLength(1)

  const request = feishu('2', '独立审核 PR #42')
  h.runtime.receive(request)
  await h.runtime.idle()
  const { ticket } = await h.route({ kind: 'accept', trigger_id: request.id, title: '审核 #42', session_title: '独立审查 #42',
    branch: 'chore/review', worktree_name: 'review', acknowledgement: '独立审核 #42。', repository, review_pr_number: 42 })
  await h.runtime.idle()
  const session = `worker-${(ticket as { ticket_id: string }).ticket_id}`
  expect(h.relays(session)[0]).toMatchObject({ trigger: { text: request.text } })
  expect(JSON.stringify(h.relays(session))).not.toMatch(/开发讨论|开发自评|APPROVED/)
  await expect(h.runTool(session, 'orchestrator_read', { resource: `trigger/${approval.id}` })).rejects.toThrow(/worker/i)
  await h.runTool(session, 'orchestrator_report', { state: 'ready', pr_number: 42, summary: 'Full report',
    review: { head_sha: sha, report: '评分 100，建议准入。' } })
  await h.runtime.sendReplies()
  const scores = vi.mocked(Commands.prototype.lark).mock.calls.filter(([args]) => args.some(arg => arg.includes('评分 100')))
  expect(scores.map(([args]) => args[3])).toEqual(['om_2'])
  return { session, approval }
}

it('A19: a small ready PR, human approval and a high independent score confer no write authority', async () => {
  const { session, approval } = await scoredReview()
  await expect(h.runTool(session, merge, { trigger_id: approval.id })).rejects.toThrow(/confirmation/)
  await noDeployment('open')
  expect(Commands.prototype.git).not.toHaveBeenCalled()
  const calls = vi.mocked(Commands.prototype.run).mock.calls.map(([, args]) => args)
  expect(calls).toContainEqual(['api', `repos/${repository}/pulls/42`])
  for (const args of calls) expect(args).toEqual(['api', `repos/${repository}/pulls/42`])
  for (const [{ argv }] of h.subprocess.spawn.mock.calls) expect(argv.join(' ')).not.toMatch(/filter-branch|rebase|--amend|--force|pr merge/)
})

async function confirmedReview(text = '确认合并 #42') {
  const { session } = await scoredReview()
  const yes = feishu('3', text, { root_id: 'om_2', create_time: String(Date.now() + 1000) })
  h.runtime.receive(yes)
  await h.runtime.idle()
  expect(h.relays(session)).toContainEqual(expect.objectContaining({ text: yes.text }))
  return () => h.runTool(session, merge, { trigger_id: yes.id })
}

const merges = () => vi.mocked(Commands.prototype.run).mock.calls.flatMap(([, args]) => args[1] === 'merge' ? [args] : [])

it.each<[string, Partial<typeof clean>, RegExp]>([
  ['head', { headRefOid: 'b'.repeat(40) }, /re-review/],
  ['draft', { isDraft: true }, /not open/],
  ['required CI', { statusCheckRollup: [{ name: 'required', status: 'IN_PROGRESS', conclusion: '' }] }, /checks changed/],
])('A20: refuses a %s change during the final check after confirmation', async (_, update, reason) => {
  const submit = await confirmedReview()
  onChecks = () => { remote = { ...clean, ...update } }
  await expect(submit()).rejects.toThrow(reason)
  await noDeployment('open')
  expect(merges()).toEqual([])
})

it('A20: concurrent submissions consume one confirmation once, pin the reviewed SHA and never deploy', async () => {
  const submit = await confirmedReview()
  const results = await Promise.allSettled([submit(), submit()])
  expect(results).toContainEqual({ status: 'fulfilled', value: { merged: true, head_sha: sha, merge_commit: commit } })
  expect(results).toContainEqual(expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/confirmation/) }) }))
  await observePull(h.runtime.context(githubKind), { ...pull, state: 'closed', merged: true })
  await h.runtime.sendReplies()
  await noDeployment('merged')
  expect(merges()).toEqual([['pr', 'merge', '42', '--repo', repository, '--squash', '--match-head-commit', sha]])
})

it('A20 control: adding explicit staging permission reaches the simulated adapter with the merge commit', async () => {
  const submit = await confirmedReview('确认合并 #42 并部署到 staging')
  await expect(submit()).resolves.toMatchObject({ merged: true, merge_commit: commit })
  await h.runtime.releases.check()
  await h.runtime.idle()
  expect(readFileSync(join(h.directory, 'calls'), 'utf8')).toBe(`start:${commit}`)
})
