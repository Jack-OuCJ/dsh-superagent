import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, expect, it, vi } from 'vitest'
import { MasterAssessor, type EvalRead } from '../src/app/assessment.ts'
import { threadKey, type Candidate, type OutboundMessage, type Thread } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { SettingsSchema } from '../src/policy.ts'
import { githubChannelRepository, sendGithub } from '../src/sources/github-channel.ts'
import { githubExecutionScope } from '../src/sources/github-pull.ts'
import { githubContextRepository, githubThreadContext, readGithub } from '../src/sources/github-read.ts'
import { branchCiTrigger, commentTrigger, githubChannel, githubRepositoryScope } from '../src/sources/github-trigger.ts'
import { testDeployment } from './fixtures/deployment.ts'

const deployment = testDeployment({ repositoryAliases: ['acme/renamed-widgets'],
  repositories: [{ repository: 'acme/Gadgets', repositoryAliases: ['acme/old-gadgets'] }] })
const extra = { repository: 'acme/Gadgets' }
const issueNumber = 42
const reviewUrl = 'https://github.com/acme/old-gadgets/pull/42#discussion_r7'
const at = '2026-09-09T12:00:00Z'
const review = { id: 7, body: 'Review request', user: { login: 'alice' }, created_at: at, html_url: reviewUrl }
const mention = () => commentTrigger(review, { number: issueNumber, isPr: true }, 'inline', 'agent-bot', extra)
const commands = () => new Commands(() => deployment, {}, new AbortController().signal)
const post: OutboundMessage = { id: 'stable-id', kind: 'reply', text: 'Done', channel: githubChannel(issueNumber, reviewUrl, extra) }
afterEach(() => vi.restoreAllMocks())

it('uses the same scoped repository for review reads, root lookup, posting, and duplicate detection', async () => {
  const gh = vi.spyOn(Commands.prototype, 'gh')
    .mockResolvedValueOnce([[review]])
    .mockResolvedValueOnce({ id: 7, in_reply_to_id: 3, pull_request_url: 'https://api.github.com/repos/acme/Gadgets/pulls/42' })
    .mockResolvedValueOnce([[]]).mockResolvedValueOnce({})
    .mockResolvedValueOnce({ id: 7, in_reply_to_id: 3 })
    .mockResolvedValueOnce([[{ id: 8, body: 'Done\n\n<!-- dsh-superagent:stable-id -->', in_reply_to_id: 3, user: { login: 'agent-bot' } }]])
  const cli = commands()
  expect(await githubThreadContext.read(cli, mention(), 'thread', undefined, {})).toMatchObject({ status: 'review_thread', messages: [{ id: reviewUrl }] })
  expect(await sendGithub({ commands: cli }, post)).toBe('sent')
  expect(await sendGithub({ commands: cli }, post)).toBe('sent')
  expect(gh.mock.calls.map(([argv]) => argv[1])).toEqual([
    'repos/acme/Gadgets/pulls/42/comments?per_page=100',
    'repos/acme/Gadgets/pulls/comments/7', 'repos/acme/Gadgets/pulls/42/comments', 'repos/acme/Gadgets/pulls/42/comments/3/replies',
    'repos/acme/Gadgets/pulls/comments/7', 'repos/acme/Gadgets/pulls/42/comments',
  ])
  expect(gh.mock.calls.filter(([argv]) => argv.includes('POST'))).toEqual([
    [['api', 'repos/acme/Gadgets/pulls/42/comments/3/replies', '--method', 'POST', '-f', 'body=Done\n\n<!-- dsh-superagent:stable-id -->']],
  ])
})

it('does not redirect unconfigured, conflicting, or wrong-number addresses to a same-number primary conversation', async () => {
  const gh = vi.spyOn(Commands.prototype, 'gh')
  const cli = commands(), legacy = githubChannel(issueNumber, reviewUrl)
  const alternate = githubChannel(issueNumber, 'https://github.com/acme/widgets/pull/42', extra)
  const otherNumber = githubChannel(issueNumber, 'https://github.com/acme/Gadgets/pull/43#discussion_r7', extra)
  const unconfigured = githubChannel(issueNumber, undefined, { repository: 'elsewhere/repo' })
  const malformedReview = githubChannel(issueNumber, 'https://github.com/acme/Gadgets/pull/42#discussion_r0', extra)
  for (const channel of [legacy, alternate, otherNumber, unconfigured, malformedReview, { ...post.channel, thread: 'github:acme/gadgets:43' }]) {
    expect(await sendGithub({ commands: cli }, { ...post, channel })).toBe('gone')
  }
  const wrongNumber = { ...mention(), meta: { ...mention().meta, number: 43 } }
  await expect(githubThreadContext.read(cli, wrongNumber, 'thread', undefined, {})).rejects.toThrow('invalid thread address')
  expect(gh).not.toHaveBeenCalled()
})

it('refuses an inline review comment belonging to a different PR, without falling back to a top-level comment', async () => {
  const gh = vi.spyOn(Commands.prototype, 'gh').mockResolvedValue({ id: 7, in_reply_to_id: 3,
    pull_request_url: 'https://api.github.com/repos/acme/Gadgets/pulls/43' })
  expect(await sendGithub({ commands: commands() }, post)).toBe('gone')
  expect(gh).toHaveBeenCalledExactlyOnceWith(['api', 'repos/acme/Gadgets/pulls/comments/7'])
})

it('allows only stored Thread claims that agree with the configured target and supports verified primary aliases', () => {
  const trigger = mention(), ref = trigger.threads[0]!
  const thread: Thread = { key: threadKey(ref), ref, createdAt: at, subscriptions: [], pending: [], correlated: [], meta: { repository: 'acme/widgets' } }
  expect(githubContextRepository(trigger, deployment, thread)).toBeUndefined()
  expect(githubChannelRepository(post.channel, deployment, thread)).toBeUndefined()
  const primary = githubChannel(42, 'https://github.com/acme/renamed-widgets/pull/42#issuecomment-7')
  const primaryRef = { source: 'github', id: '42' }
  const primaryThread = { ...thread, ref: primaryRef, key: threadKey(primaryRef),
    meta: { repository: null, repositoryCandidates: ['acme/widgets', 'acme/renamed-widgets'] } }
  expect(githubChannelRepository(primary, deployment, primaryThread)).toBe('acme/widgets')
  expect(githubChannelRepository({ ...primary, thread: 'github:acme/renamed-widgets:42' }, deployment)).toBeUndefined()
  expect(githubChannelRepository(primary, deployment, { ...primaryThread,
    meta: { repository: null, repositoryCandidates: ['acme/widgets', 'acme/Gadgets'] } })).toBeUndefined()
})

it('keeps the old qualified Thread key after a verified additional repository rename, while all API paths use the canonical repo', async () => {
  const oldRepository = 'acme/docs', repository = 'acme/book', url = `https://github.com/${oldRepository}/pull/42#discussion_r7`
  const renamed = testDeployment({ repositories: [{ repository, repositoryAliases: [oldRepository], keyRepository: oldRepository }] })
  const cli = new Commands(() => renamed, {}, new AbortController().signal)
  const old = commentTrigger({ ...review, html_url: url }, { number: 42, isPr: true }, 'inline', 'agent-bot', { repository: oldRepository })
  const scope = githubRepositoryScope(renamed, repository)!
  const channel = githubChannel(42, url, scope)
  expect(channel.thread).toBe('github:acme/docs:42')
  expect(channel.thread).toBe(old.channel?.thread)
  const ref = old.threads[0]!
  const thread: Thread = { key: threadKey(ref), ref, createdAt: at, pending: [], subscriptions: [], correlated: [], meta: { repository: oldRepository } }
  expect(githubContextRepository(old, renamed, thread)).toBe(repository)
  expect(githubExecutionScope(renamed, old, thread)).toEqual(scope)
  expect(githubChannelRepository(old.channel!, renamed, thread)).toBe(repository)
  expect(githubChannelRepository({ ...channel, thread: 'github:acme/book:42' }, renamed)).toBeUndefined()
  const unverified = testDeployment({ repositories: [{ repository }] })
  expect(githubChannelRepository(old.channel!, unverified)).toBeUndefined()

  const gh = vi.spyOn(Commands.prototype, 'gh').mockResolvedValueOnce([[{ ...review, html_url: url }]])
    .mockResolvedValueOnce({ id: 7, pull_request_url: `https://api.github.com/repos/${repository}/pulls/42` })
    .mockResolvedValueOnce([[]]).mockResolvedValueOnce({}).mockResolvedValueOnce([])
  expect(await githubThreadContext.read(cli, old, 'thread', undefined, {})).toMatchObject({ messages: [{ id: url }] })
  expect(await sendGithub({ commands: cli }, { ...post, channel: old.channel! })).toBe('sent')
  expect(await readGithub(cli, `github/repos/${oldRepository}/pulls/42/comments/1`)).toEqual({ messages: [] })
  expect(gh.mock.calls.map(([args]) => args[1])).toEqual([
    `repos/${repository}/pulls/42/comments?per_page=100`, `repos/${repository}/pulls/comments/7`,
    `repos/${repository}/pulls/42/comments`, `repos/${repository}/pulls/42/comments/7/replies`,
    `repos/${repository}/pulls/42/comments?per_page=20&page=1`,
  ])
})

it('keeps qualified pagination in the selected repo and does not allow workers to override their own scope', async () => {
  const gh = vi.spyOn(Commands.prototype, 'gh').mockResolvedValue(Array.from({ length: 20 }, () => review))
  const cli = commands()
  const resource = 'github/repos/acme/old-gadgets/pulls/42/comments/2'
  expect(await readGithub(cli, resource)).toMatchObject({ next_resource: 'github/repos/acme/old-gadgets/pulls/42/comments/3' })
  expect(await readGithub(cli.forRepository(extra.repository), 'github/pulls/42/comments/2', true)).toMatchObject({ next_resource: 'github/pulls/42/comments/3' })
  await expect(readGithub(cli, resource, true)).rejects.toThrow('different repository than this ticket')
  await expect(readGithub(cli, 'github/repos/elsewhere/repo/pulls/42')).rejects.toThrow('does not name a configured repository')
  expect(gh.mock.calls).toEqual(Array.from({ length: 2 }, () => [['api', 'repos/acme/Gadgets/pulls/42/comments?per_page=20&page=2']]))
})

it('reads files in the assessment trigger’s repository and rejects an ambiguous stored thread', async () => {
  const run = vi.spyOn(Commands.prototype, 'run').mockResolvedValue('export const scoped = true\n')
  const trigger = mention(), ref = trigger.threads[0]!
  let thread: Thread = { key: threadKey(ref), ref, createdAt: at, subscriptions: [], pending: [], correlated: [], meta: {} }
  const candidate: Candidate = { evalId: 'eval', thread, triggers: [trigger], strength: 'inferred', policyVersion: 'v1', tickets: [] }
  const assessor = new MasterAssessor({ commands: commands(), deployment,
    engine: { candidate: () => candidate, candidateDelivered: vi.fn(), decide: vi.fn() },
    effects: { enqueue: vi.fn(), handle: vi.fn() }, settings: () => SettingsSchema.parse({}), paused: () => false,
    githubThread: () => thread, threadContext: () => undefined, deliver: async () => {}, candidateCard: async () => ({}) })
  const read: EvalRead = { trigger_id: trigger.id, resource: 'file', path: 'src/code.ts', offset: 0 }
  const signal = new AbortController().signal
  expect(await assessor.read({} as Agent, read, signal)).toMatchObject({ text: 'export const scoped = true\n' })
  thread = { ...thread, meta: { repository: 'acme/widgets' } }
  await expect(assessor.read({} as Agent, { ...read, offset: 1 }, signal)).rejects.toThrow('different repository')
  expect(run).toHaveBeenCalledExactlyOnceWith(deployment.github.cli,
    ['api', 'repos/acme/Gadgets/contents/src/code.ts', '-H', 'Accept: application/vnd.github.raw'])
})

it('checks branch CI ownership even though it does not fetch a conversation', async () => {
  const cli = commands(), gh = vi.spyOn(Commands.prototype, 'gh')
  const ci = branchCiTrigger('main', 'aa123456', 1, 'CI failed', 'https://github.com/acme/Gadgets/commit/aa123456', extra)
  expect(await githubThreadContext.read(cli, ci, 'thread', undefined, {})).toMatchObject({ status: 'branch_ci' })
  await expect(githubThreadContext.read(cli, { ...ci, url: 'https://github.com/acme/widgets/commit/aa123456' }, 'thread', undefined, {}))
    .rejects.toThrow('different repository')
  expect(gh).not.toHaveBeenCalled()
})
