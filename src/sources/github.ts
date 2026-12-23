/** GitHub source kind definition, notification and repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { key, latestAssignment, threadKey, type Thread, type Trigger } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { GithubAccountsSchema, githubRateLimited } from '../deployment.ts'
import { CliError, validItems, type Tally } from '../infra/commands.ts'
import { ciCounts, ciEpisodes, ciFact, ciFailures, ciSummary, githubThreadContext, pullChecks } from './github-read.ts'
import { branchCiTrigger, ciTrigger, commentTrigger, CommentSchema, githubLocation, githubPage, githubRepositoryScope, githubThread, githubThreadAddress,
  issueTrigger, IssueSchema, matchesGithubRepository, primaryGithubScope, pullTrigger, SOURCE }
  from './github-trigger.ts'
import { githubLink, sendGithub } from './github-channel.ts'
import type { GithubComment, GithubIssue, GithubRepositoryNames, GithubScope, PullRef } from './github-trigger.ts'
import { observePull, pullOwner, pullNumbersFor, readPull, terminalPull, threadInScope, type Pull } from './github-pull.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'
import type { Localized, SourceKind } from './kind.ts'
import { z } from 'zod'

export { commentTrigger, type GithubComment } from './github-trigger.ts'
/** A notification of the agent account; `subject.url` is the API address of its Issue or PR. */
const NotificationSchema = z.looseObject({
  repository: z.looseObject({ full_name: z.string() }), subject: z.looseObject({ url: z.string().nullish() }),
})

const GithubConfigSchema = GithubAccountsSchema.extend({ pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false), observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false) }).strict()
export type GithubConfig = z.infer<typeof GithubConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}
export const githubKind: SourceKind<GithubConfig> = {
  kind: SOURCE,
  title: { zh: 'GitHub', en: 'GitHub' },
  description: { zh: '使用同一个智能体 GitHub 账号接收各仓库的通知、已订阅 Issue 和 PR 的讨论、CI 状态变化及 PR 合并或关闭。', en: 'Uses the same agent GitHub account to receive notifications, discussions on subscribed Issues and PRs, CI changes, and PR merges or closures in each watched repository.' },
  schema: GithubConfigSchema,
  fields: [
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+', label: { zh: '主仓库', en: 'Primary repository' },
      hint: { zh: '填写 owner/name。保存时检查智能体账号能否推送到主仓库，然后重启 dsh-superagent。', en: 'Enter owner/name. Saving verifies that the agent account can push to the primary repository, then restarts dsh-superagent.' } },
    { key: 'additionalRepositories', type: 'rows', label: { zh: '附加监听仓库', en: 'Additional repositories' },
      hint: { zh: '每行填写一个 owner/name。附加仓库使用同一智能体账号和接收策略；保存时检查该账号能否推送到每个仓库。启用多仓时，请在执行设置的准备命令中按 DSH_SUPERAGENT_GITHUB_REPOSITORY 选择目标仓库。', en: 'Enter one owner/name per row. Additional repositories use the same agent account and admission policy. Saving verifies that the account can push to each repository. When using multiple repositories, have the prepare command in Execution settings select the target using DSH_SUPERAGENT_GITHUB_REPOSITORY.' },
      columns: [{ key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+', label: { zh: '仓库', en: 'Repository' } }] },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitHub CLI', en: 'Agent GitHub CLI' },
      hint: { zh: '命令名或绝对路径，通常是用 GH_CONFIG_DIR 登录智能体账号的 gh 包装脚本。智能体以它登录的账号行事，执行器以 gh 调用它。保存时检查它登录的账号能否推送到仓库，然后重启 dsh-superagent。', en: 'A command name or absolute path, usually a gh wrapper signed in to the agent account through GH_CONFIG_DIR. The agent acts as the account it is signed in to, and the Executor calls it as gh. Saving checks that this account can push to the repository, then restarts dsh-superagent.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' }, hint: { zh: 'GitHub 要求更长间隔时以 GitHub 为准。', en: 'A longer interval requested by GitHub wins.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of the default branch\'s CI, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.' } }],
  // The same admission switches apply to every watched repository.
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['github'],
  channel: { send: sendGithub, link: githubLink },
  threadContext: githubThreadContext,
  // A bare number resolves in the primary repository. Qualified references also need stored repository context.
  find: query => {
    const number = /^#?(\d+)$/.exec(query.trim())?.[1]
    return { threads: number ? [`${SOURCE}:${number}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(\[bot\])?$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitHub 账号', en: 'GitHub accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的机器人账号（例如 dependabot[bot]）的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。', en: 'A comment of a bot account on this list, such as dependabot[bot], becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in the repository on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(\\[bot\\])?' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = GithubConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '工单执行的仓库，owner/name：GitHub 来的工单是来源所在的仓库；其他工单是受理时选定或执行器报告的已配置仓库，都没有时是主仓库。智能体在这里从 DSH_SUPERAGENT_BRANCH 指定的分支开的 PR 会关联到工单', en: 'The ticket\'s execution repository, as owner/name: for a ticket from GitHub, its origin\'s; for any other, the configured repository chosen on accepting it or reported by its worker, else the primary repository. A PR the agent opens here from the branch DSH_SUPERAGENT_BRANCH names binds to the ticket' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的 GitHub 账号；gh 以它登录，除自动合并外的 GitHub 操作都用 gh，不用其他账号或凭据', en: 'The agent\'s GitHub account. gh is signed in to it; use gh for every GitHub operation except auto-merge, and never another account or credential' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 GitHub 来的时为空', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on GitHub' } },
      { key: 'DSH_SUPERAGENT_GITHUB_PR_HEAD', description: { zh: '接下工单的 PR 的 head 引用 refs/pull/<编号>/head；不是 PR 时为空', en: 'Head ref refs/pull/<number>/head of the PR that started the ticket; empty when it was not a PR' } },
    ],
    values: ({ deployment, trigger }) => {
      const number = trigger?.threads[0]?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      return { DSH_SUPERAGENT_GITHUB_REPOSITORY: deployment.repository, DSH_SUPERAGENT_GITHUB_ACCOUNT: deployment.github.login, DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: deployment.github.noreply, DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/pull/${number}/head` : '' }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment?.github.login ? {
    cli: { zh: `当前账号 @${deployment.github.login}`, en: `Current account @${deployment.github.login}` },
  } : {},
}
export const name = 'dsh-superagent-github'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(githubKind), 'github: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, githubKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watchGithub(source, controller.signal)
      .catch((error: unknown) => { if (!controller.signal.aborted) source.report(SOURCE, { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
const scope = (ctx: SourceContext): GithubScope => ctx.repositoryScope ?? primaryGithubScope(ctx.deployment.repository)
function repositoryNames(ctx: SourceContext): GithubRepositoryNames {
  const active = scope(ctx)
  return active.legacyKeys ? ctx.deployment : ctx.deployment.repositories?.find(repo => sameName(repo.repository, active.repository)) ?? active
}
const inRepository = (ctx: SourceContext, name: string): boolean => matchesGithubRepository(name, repositoryNames(ctx))
const numberedThread = (ctx: SourceContext, number: number): string => threadKey(githubThread(number, scope(ctx)))
const readResource = (ctx: SourceContext, path: string): string =>
  scope(ctx).legacyKeys ? `github/${path}` : `github/repos/${scope(ctx).repository.toLowerCase()}/${path}`

/** Environments may watch only repositories resolved and authorized by deployment setup, not raw Source settings. */
export function githubRepositoryContexts(ctx: SourceContext): SourceContext[] {
  const { deployment } = ctx
  const primary = primaryGithubScope(deployment.repository)
  const used = new Set([primary.repository, ...deployment.repositoryAliases ?? []].map(name => name.toLowerCase()))
  const scopes: GithubScope[] = deployment.primaryUnavailable ? [] : [primary]
  for (const { repository } of deployment.repositories ?? []) {
    const id = repository.toLowerCase()
    if (used.has(id)) continue
    const active = githubRepositoryScope(deployment, repository)
    if (active && !active.legacyKeys) { scopes.push(active); used.add(id) }
  }
  const activeNames = new Set(scopes.map(({ repository }) => repository.toLowerCase()))
  const unavailable = (deployment.unavailableRepositories ?? []).filter(({ repository }) => !activeNames.has(repository.toLowerCase()))
  if (scopes.length === 1 && scopes[0]?.legacyKeys && !unavailable.length) return [{ ...ctx, repositoryScope: primary }]
  const repositories = [...scopes, ...unavailable].map(({ repository }) => repository)
  const statuses = new Map<string, Health>(unavailable.map(({ repository, detail }) => [repository.toLowerCase(), { state: 'error', detail }]))
  return scopes.map(active => ({ ...ctx, repositoryScope: active,
    commands: active.legacyKeys ? ctx.commands : ctx.commands.forRepository(active.repository),
    report(entry, value) {
      if (entry !== SOURCE) return ctx.report(entry, value)
      statuses.set(active.repository.toLowerCase(), value)
      if (value.code === 'sourceOff') return ctx.report(SOURCE, value)
      // Preserve the existing Source health slot while keeping each repository's latest status independent.
      const parts = repositories.map(repository => ({ repository, health: statuses.get(repository.toLowerCase()) }))
      const states = parts.map(({ health: current }) => current?.state ?? 'starting')
      const state = states.includes('error') ? 'error' : states.includes('ready') ? 'ready' : states.includes('starting') ? 'starting' : 'paused'
      const detail = parts.map(({ repository, health: current }) => `${repository}: ${current?.detail || 'starting'}`).join('\n')
      ctx.report(SOURCE, { state, detail, ...value.at ? { at: value.at } : {} })
    },
  }))
}

/** Share the account clock, but never let a slow repository hold up the next poll of its peers. */
export async function watchGithub(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (signal.aborted) return
  if (!ctx.configured()) { ctx.report(SOURCE, health('paused', 'setupPending')); return }
  const repositories = githubRepositoryContexts(ctx)
  if (!repositories.length) {
    const detail = [...new Set(ctx.deployment.unavailableRepositories?.map(item => item.detail))].join('\n')
    ctx.report(SOURCE, ctx.config(SOURCE) ? { state: 'error', detail } : health('paused', 'sourceOff'))
    return
  }
  if (ctx.config(SOURCE) && ctx.deployment.unavailableRepositories?.length) {
    repositories[0]?.report(SOURCE, { state: 'starting', detail: '' })
  }
  const running = new Map<SourceContext, Promise<void>>()
  const failures = new Map<SourceContext, number>()
  let interval = 60
  try {
    while (!signal.aborted) {
      const config = ctx.config<GithubConfig>(SOURCE)
      if (!config) {
        failures.clear()
        ctx.report(SOURCE, health('paused', 'sourceOff'))
      } else {
        const idle = repositories.filter(repository => !running.has(repository))
        const rounds = await pollAccount(idle, signal, asked => { interval = asked })
        for (const [repository, work] of rounds) {
          running.set(repository, work.then(() => { failures.delete(repository) }, (error: unknown) => {
            const count = (failures.get(repository) ?? 0) + 1
            failures.set(repository, count)
            const failed = pollFailure(count, config.failuresBeforeError, error)
            if (!signal.aborted && failed) repository.report(SOURCE, failed)
          }).finally(() => { running.delete(repository) }))
        }
      }
      await pause(Math.max(interval, config?.pollSeconds ?? 60) * 1000, signal)
    }
  } finally { await Promise.all(running.values()) }
}
interface Round {
  started: string; signal?: AbortSignal | undefined
  keys: ReturnType<typeof KV.githubRepository>
  pulls: Map<number, Promise<Pull>>; read: Set<number>; failures: string[]; dropped: number[]; abandoned: number[]
  tally: Tally
}
function newRound(ctx: SourceContext, signal?: AbortSignal): Round {
  const active = scope(ctx)
  const keys = active.legacyKeys ? KV.github : KV.githubRepository(active.keyRepository ?? active.repository)
  return { started: new Date().toISOString(), signal, keys, pulls: new Map(), read: new Set(),
    failures: [], dropped: [], abandoned: [], tally: { skipped: 0 } }
}
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
const localLink = (ctx: SourceContext, url: unknown): boolean => {
  const linked = githubLocation(url)
  return !linked || inRepository(ctx, linked.repository)
}
/** The Issues API also lists PRs; do not store an Issue page as the canonical URL of a PR thread. */
const issuePage = (ctx: SourceContext, issue: GithubIssue): string => issue.pull_request && githubLocation(issue.html_url)?.pr !== true
  ? githubPage(scope(ctx).repository, issue.number, true) : issue.html_url
async function receiveGithub(ctx: SourceContext, trigger: Trigger): Promise<void> {
  const thread = threadKey(trigger.threads[0]!)
  if (!localLink(ctx, trigger.url) || !threadInScope(ctx, thread)) return
  await ctx.receive(trigger)
  // This also annotates an old Thread when a retried Trigger is already in the database.
  ctx.threads.patch(thread, { repository: scope(ctx).repository })
}
export interface Retry {
  since: string; pr: boolean; failedAt?: string; attempts?: number
  /** A subscription's closing read needs only the missing discussion unless a new notification arrives. */
  finalDiscussion?: Pick<PullRef, 'url' | 'prAuthor'>
}
const RETRY_WINDOW_MS = 24 * 3600_000
/** True when GitHub returns HTTP 410 (Gone); HTTP 404 is retried because it can indicate revoked access to a private repository. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 410
/** Records a failed read on the Thread and in the round; deleted (410) or abandoned (24h+) threads do not fail the round. */
function failed(ctx: SourceContext, round: Round, number: number, error: unknown, abandoned = false): void {
  if (deleted(error)) round.dropped.push(number)
  else if (abandoned) round.abandoned.push(number)
  else round.failures.push(`#${number}: ${String(error)}`)
  ctx.threads.patch(numberedThread(ctx, number), { pollError: String(error) })
}
function included(raw: string): { headers: string; body: string } {
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  return { headers: raw.slice(0, split), body: raw.slice(split).trim() }
}
const ListedSchema = CommentSchema.extend({ issue_url: z.string().nullish(), pull_request_url: z.string().nullish() })
/** Repository-wide event streams; GitHub's `/issues` endpoint includes PRs, and `/issues/comments` covers issue and PR conversation comments (excluding inline review comments). */
const STREAMS = [
  { id: 'issues', observed: (config: GithubConfig) => config.observeIssues || config.observePulls, path: 'issues?state=all' },
  { id: 'comments', observed: (config: GithubConfig) => config.observeComments, path: 'issues/comments?' },
  { id: 'review-comments', observed: (config: GithubConfig) => config.observeComments, path: 'pulls/comments?' },
] as const
/** Polls repository-wide streams (new Issues/PRs, comments, default-branch CI); each stream reads from when it was switched on, resets when switched off, and fails independently. */
async function pollRepository(ctx: SourceContext, round: Round): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config) return
  for (const stream of STREAMS) {
    if (stopped(ctx, round)) return
    if (!stream.observed(config)) { ctx.state.set(round.keys.stream(stream.id), undefined); continue }
    try { await readStream(ctx, round, stream.id, stream.path, config) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${stream.id}: ${String(error)}`) }
  }
  if (stopped(ctx, round)) return
  // When CI observation is turned off, clear the failure baseline but preserve the revision counter so future triggers have unique IDs.
  if (!config.observeCi) {
    const seen = ctx.state.get(round.keys.branchCi)
    ctx.state.set(round.keys.branchCi, seen && { revision: seen.revision })
    return
  }
  try { await pollBranchCi(ctx, round) }
  catch (error) { if (!stopped(ctx, round)) round.failures.push(`default branch CI: ${String(error)}`) }
}
/**
 * Polls one repository-wide event stream (oldest first) since its cursor and steps the cursor to five seconds before the
 * newest item (`cursorAt`), relying on Trigger ID deduplication so repeated messages are no-ops. While the cursor stays
 * unchanged (including when clamped to the hourly horizon), sending the last page's ETag makes an unchanged list return
 * HTTP 304 and cost no rate limit. Items from before their kind was switched on or beyond the horizon are ignored.
 */
async function readStream(ctx: SourceContext, round: Round, id: string, path: string, config: GithubConfig): Promise<void> {
  const name = round.keys.stream(id)
  const stored = ctx.state.get(name)
  const kinds = id === 'issues' ? [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []] : ['comments']
  const before = typeof stored?.started === 'object' ? stored.started : {}
  const started: Record<string, string> = Object.fromEntries(kinds.map(kind => [kind, before[kind] ?? round.started]))
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const since = new Date(Math.max(Date.parse(stored?.since ?? round.started), horizon)).toISOString()
  const conditional = stored?.etag && stored.since === since ? ['-H', `If-None-Match: ${stored.etag}`] : []
  let raw: string
  const listed = `${path}&sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(since)}`
  try { raw = await ctx.commands.withSignal(round.signal).api(listed, '--include', ...conditional) }
  catch (error) {
    if (error instanceof CliError && error.code === 304) return
    throw error
  }
  if (stopped(ctx, round)) return
  const { headers, body } = included(raw)
  const items = validItems(ListedSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const { login } = ctx.deployment.github
  const fresh = (at: string | null | undefined, kind: string) =>
    kind in started && Date.parse(at ?? '') >= Math.max(Date.parse(started[kind]!), horizon)
  for (const item of items) {
    // Stopping mid-stream aborts before advancing the cursor so unread items are retried.
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    if (sameName(item.user.login, login)) continue
    if (id === 'issues') {
      const issue = IssueSchema.safeParse(item)
      const pr = issue.success && !!issue.data.pull_request
      if (!issue.success || !localLink(ctx, issue.data.html_url) || !fresh(issue.data.created_at, pr ? 'pulls' : 'issues')) continue
      const opened = { ...issue.data, html_url: issuePage(ctx, issue.data) }
      await receiveGithub(ctx, pr ? pullTrigger(opened, login, scope(ctx)) : issueTrigger(opened, login, scope(ctx)))
      nameThread(ctx, issue.data.number, issue.data.title)
      continue
    }
    const address = id === 'comments' ? item.issue_url : item.pull_request_url
    const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec(address ?? '')?.[1])
    if (!number || !localLink(ctx, address) || !fresh(item.updated_at ?? item.created_at, 'comments')) continue
    const isPr = id === 'review-comments' || /\/pull\//.test(item.html_url ?? '')
    const ref = { number, isPr, ...item.html_url ? { url: item.html_url } : {} }
    const trigger = commentTrigger(item, ref, id === 'comments' ? 'conversation' : 'inline', login, scope(ctx))
    if (trigger.text) await receiveGithub(ctx, trigger)
  }
  const newest = Math.max(...items.map(item => Date.parse(item.updated_at ?? '')).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString()) : since
  const next = Date.parse(moved) > Date.parse(since) ? moved : since
  const etag = /^etag:\s*(.+)$/im.exec(headers)?.[1]?.trim()
  // The ETag belongs to this request, which the next round repeats only while the cursor stays unchanged.
  ctx.state.set(name, { since: next, started, ...etag && next === since ? { etag } : {} })
}
/** Polls default-branch CI checks, emitting a trigger only when the set of failing checks changes after the initial baseline. */
async function pollBranchCi(ctx: SourceContext, round: Round): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal)
  const { default_branch: branch } = await commands.api(z.looseObject({ default_branch: z.string() }), '')
  const head = await commands.api(z.looseObject({ sha: z.string() }), `commits/${encodeURIComponent(branch)}`)
  const snapshot = await pullChecks(commands, head.sha, round.tally)
  if (stopped(ctx, round)) return
  const previous = ctx.state.get(round.keys.branchCi)
  // The first observation after switching on or renaming the default branch establishes the baseline.
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Retain previous failures while checks are still running so recovery is reported only once all checks pass.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const summary = ciSummary(snapshot, branch, readResource(ctx, `commits/${head.sha}/checks`))
    const url = `https://github.com/${scope(ctx).repository}/commit/${head.sha}`
    const trigger = branchCiTrigger(branch, head.sha, revision, summary, url, scope(ctx))
    await receiveGithub(ctx, trigger)
    const thread = threadKey(trigger.threads[0]!)
    if (threadInScope(ctx, thread)) ctx.threads.describe(thread, { label: `CI on ${branch}`, facts: { ci: ciFact(counts) } })
  }
  ctx.state.set(round.keys.branchCi, { branch, failures: now, revision })
}
type Notification = z.infer<typeof NotificationSchema>
type Inbox = { notifications: Notification[]; interval: number; skipped: number } | { error: unknown }

/** Fetch each account page once, without following arbitrary URLs or fetching page one again. */
async function readInbox(ctx: SourceContext, since: string, signal?: AbortSignal, observeInterval?: (seconds: number) => void): Promise<Inbox> {
  const commands = ctx.commands.withSignal(signal)
  const path = `notifications?all=true&per_page=50&since=${encodeURIComponent(since)}`
  const notifications: Notification[] = [], tally = { skipped: 0 }
  let interval = 60
  for (let page = 1; ; page++) {
    const endpoint = page === 1 ? path : `${path}&page=${page}`
    const { headers, body } = included(await commands.run(ctx.deployment.github.cli, ['api', endpoint, '--include']))
    const asked = Number(/^x-poll-interval:\s*(\d+)/im.exec(headers)?.[1] ?? 60)
    if (Number.isFinite(asked)) interval = Math.max(interval, asked)
    observeInterval?.(interval)
    notifications.push(...validItems(NotificationSchema, z.array(z.unknown()).parse(JSON.parse(body)), tally))
    if (!/rel="next"/i.test(headers) || signal?.aborted || !ctx.config(SOURCE)) break
  }
  return { notifications, interval, skipped: tally.skipped }
}

/** Snapshot each participating repository's cursor before the shared read. Only completed consumers advance it. */
export async function pollAccount(repositories: SourceContext[], signal?: AbortSignal, observeInterval?: (seconds: number) => void) {
  const rounds = new Map<SourceContext, Promise<number>>()
  const targets = repositories.map(ctx => {
    if (ctx.deployment.github !== repositories[0]?.deployment.github || !githubRepositoryScope(ctx.deployment, scope(ctx).repository)) {
      throw new Error('Notifications require verified repositories of the same GitHub account')
    }
    const round = newRound(ctx, signal)
    const stored = ctx.state.get(round.keys.since)
    if (stored === undefined) ctx.state.set(round.keys.since, round.started)
    return { ctx, round, since: stored ?? round.started }
  })
  if (!targets.length) return rounds
  const earliest = targets.map(target => target.since).sort()[0]!
  const inbox = await readInbox(targets[0]!.ctx, earliest, signal, observeInterval).catch((error: unknown) => ({ error }))
  for (const { ctx, round, since } of targets) rounds.set(ctx, pollRepositoryRound(ctx, round, inbox, since))
  return rounds
}

/** Single-repository entry for callers that already selected one authorized scope. */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal, observeInterval?: (seconds: number) => void): Promise<number> {
  if (signal?.aborted || !ctx.config(SOURCE)) return 60
  return (await pollAccount([ctx], signal, observeInterval)).get(ctx)!
}

async function pollRepositoryRound(ctx: SourceContext, round: Round, inbox: Inbox, since: string): Promise<number> {
  const { signal } = round
  if (stopped(ctx, round)) return 60
  if ('error' in inbox && githubRateLimited(inbox.error)) throw inbox.error
  const notified = await pollNotifications(ctx, round, inbox, since).then(value => ({ value }), (error: unknown) => ({ error }))
  await pollRepository(ctx, round)
  await pollTicketPulls(ctx, signal, round)
  await pollThreads(ctx, signal, round)
  if (stopped(ctx, round)) return 'value' in notified ? notified.value.interval : 60
  if ('error' in notified) throw notified.error
  const { count, interval } = notified.value
  if (round.failures.length) throw new Error(`${round.failures.length} GitHub reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const named = (numbers: number[]) => [...new Set(numbers)].sort((a, b) => a - b).map(number => `#${number}`).join(', ')
  const dropped = (round.dropped.length ? `; deleted on GitHub: ${named(round.dropped)}` : '')
    + (round.abandoned.length ? `; dropped after their reads kept failing: ${named(round.abandoned)}` : '')
    + (round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : '')
  ctx.report('github', { state: 'ready', detail: `${count} notifications; next poll ≥ ${interval}s${dropped}`, at: round.started })
  return interval
}
/** Reads notifications since the cursor and each Issue or PR they name, advancing the cursor atomically with the retry map for failed reads; deleted (410) Issues are dropped once their error is recorded. */
async function pollNotifications(ctx: SourceContext, round: Round, inbox: Inbox, since: string): Promise<{ count: number; interval: number }> {
  if ('error' in inbox) throw inbox.error
  const { state } = ctx
  const { notifications, interval } = inbox
  round.tally.skipped += inbox.skipped
  // Only the canonical slug owns a notification. Ignore older results fetched for a lagging peer.
  const local = notifications.filter(notification => sameName(notification.repository.full_name, scope(ctx).repository)
    && !(typeof notification.updated_at === 'string' && Date.parse(notification.updated_at) < Date.parse(since)))
  const retries = { ...state.get(round.keys.retries) }
  // Failed items from the previous round run first, followed by newly notified items in chronological order; each is read once.
  const items = new Map(Object.entries(retries).map(([number, retry]) => [Number(number), retry]))
  for (const notification of local.reverse()) {
    const address = githubLocation(notification.subject.url)
    if (!address || !inRepository(ctx, address.repository) || address.discussion) continue
    const { number, pr } = address
    const pending = items.get(number)
    if (pending) {
      // A fresh notification needs a full read and its own retry window, but keep the missed discussion's cursor.
      if (pending.finalDiscussion) items.set(number, { since: pending.since, pr: true })
      continue
    }
    items.set(number, { since: [state.get(round.keys.cursor(number)) ?? since, since].sort().at(-1)!, pr })
  }
  for (const [number, item] of items) {
    if (stopped(ctx, round)) return { count: local.length, interval }
    if (!threadInScope(ctx, numberedThread(ctx, number))) continue
    round.read.add(number)
    try {
      await readNotified(ctx, round, number, item)
      delete retries[number]
    } catch (error) {
      if (stopped(ctx, round)) return { count: local.length, interval }
      const retry = { ...item, failedAt: item.failedAt ?? round.started, attempts: (item.attempts ?? 0) + 1 }
      // Abandon notification retries after 24 hours of failures so a permanently unreadable thread does not hold source health in error; its cursor stays so a later notification or thread poll still reads what was missed.
      const abandoned = Date.parse(round.started) - Date.parse(retry.failedAt) >= RETRY_WINDOW_MS
      failed(ctx, round, number, error, abandoned)
      if (!deleted(error) && !abandoned) { retries[number] = retry; continue }
      delete retries[number]
    }
  }
  if (!stopped(ctx, round)) ctx.atomic(() => { state.set(round.keys.since, cursorAt(round.started)); state.set(round.keys.retries, retries) })
  return { count: local.length, interval }
}
async function readNotified(ctx: SourceContext, round: Round, number: number, item: Retry): Promise<void> {
  const { since } = item
  let isPr = item.pr
  if (!isPr) {
    const issue = await readIssue(ctx, round, number)
    if (stopped(ctx, round)) return
    // `issues/<n>` also returns PRs with `pull_request` set; handle them in the PR branch below.
    isPr = !!issue.pull_request
    if (!isPr) {
      // An Issue opened by someone other than the agent since the cursor brings its body so a mention in it reaches the gate.
      // A mention added by a later edit to the body is not read: only the author can be the actor of the body.
      const { login } = ctx.deployment.github
      const opened = Date.parse(issue.created_at) >= Date.parse(since) && !sameName(issue.user.login, login)
      if (opened) await receiveGithub(ctx, issueTrigger(issue, login, scope(ctx)))
      await intakeComments(ctx, { number, isPr: false, url: issue.html_url }, since, round)
      nameThread(ctx, number, issue.title)
    }
  }
  if (item.finalDiscussion) {
    await intakeComments(ctx, { number, isPr: true, ...item.finalDiscussion }, since, round)
  } else if (isPr) {
    const pr = await pull(ctx, round, number)
    if (stopped(ctx, round)) return
    // Emit a PR description trigger for PRs opened since the cursor; its ID is the same as the one produced by the repository PR stream.
    const { login } = ctx.deployment.github
    if (pr.created_at && Date.parse(pr.created_at) >= Date.parse(since) && !sameName(pr.user.login, login)) {
      const opened = { number, title: pr.title ?? '', body: pr.body, user: pr.user, created_at: pr.created_at, html_url: pr.html_url }
      await receiveGithub(ctx, pullTrigger(opened, login, scope(ctx)))
    }
    await intakeComments(ctx, { number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
    if (pr.title) nameThread(ctx, number, pr.title)
  }
  if (stopped(ctx, round)) return
  ctx.state.set(round.keys.cursor(number), cursorAt(round.started))
  ctx.threads.patch(numberedThread(ctx, number), { pollError: undefined })
}
async function readIssue(ctx: SourceContext, round: Round, number: number) {
  const issue = await ctx.commands.withSignal(round.signal).api(IssueSchema, `issues/${number}`)
  if (issue.number !== number || !localLink(ctx, issue.html_url)) throw new Error('GitHub returned an Issue from outside the requested thread')
  return issue
}
/** Reads and observes a PR at most once per polling round. */
function pull(ctx: SourceContext, round: Round, number: number): Promise<Pull> {
  let read = round.pulls.get(number)
  if (!read) {
    const thread = numberedThread(ctx, number)
    const before = ctx.threads.get(thread)?.meta.headSha
    read = readPull(ctx, number, round.signal).then(async pr => {
      const linked = githubLocation(pr.html_url)
      if (linked && (linked.number !== number || !linked.pr || !inRepository(ctx, linked.repository))) {
        throw new Error('GitHub returned a PR from outside the requested thread')
      }
      // A concurrent report may already have verified a newer head. Do not roll it back with this response.
      if (!stopped(ctx, round) && ctx.threads.get(thread)?.meta.headSha === before) await observePull(ctx, pr)
      return pr
    })
    round.pulls.set(number, read)
  }
  return read
}
async function intakeComments(ctx: SourceContext, ref: PullRef, since: string, round: Round): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal)
  const { login } = ctx.deployment.github
  const kinds = ref.isPr ? ['conversation', 'inline', 'review'] as const : ['conversation'] as const
  for (const kind of kinds) {
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    const suffix = `&since=${encodeURIComponent(since)}`
    const path = kind === 'conversation' ? `issues/${ref.number}/comments?per_page=100${suffix}` : kind === 'inline' ? `pulls/${ref.number}/comments?per_page=100${suffix}` : `pulls/${ref.number}/reviews?per_page=100`
    const comments = await commands.pages(CommentSchema, path, round.tally)
    for (const comment of comments) {
      // Stopping mid-read throws so the thread's cursor stays where it was.
      if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
      const timestamp = Date.parse(comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? '')
      if (!Number.isFinite(timestamp) || timestamp < Date.parse(since)) continue
      if (sameName(comment.user.login, login)) continue
      // A review decision without a body still reaches the ticket: a worker may be waiting for that approval.
      const trigger = commentTrigger(comment, ref, kind, login, scope(ctx))
      if (trigger.text) await receiveGithub(ctx, trigger)
    }
  }
}
export async function pollTicketPulls(ctx: SourceContext, signal?: AbortSignal, round = newRound(ctx, signal)): Promise<void> {
  const active = scope(ctx)
  const numbers = [...new Set(ctx.tickets.open().flatMap(ticket => pullNumbersFor(ticket, active, true)))]
  for (const number of numbers) {
    if (stopped(ctx, round)) return
    const thread = numberedThread(ctx, number)
    if (!threadInScope(ctx, thread)) continue
    // A retry during either GitHub read must not retarget this observation to the new Assignment.
    const assignmentIds = (ctx.threads.get(thread)?.subscriptions ?? []).flatMap(id => {
      const ticket = ctx.tickets.get(id)
      return ticket && !ticket.ended ? latestAssignment(ticket)?.id ?? [] : []
    })
    try {
      const pr = await pull(ctx, round, number)
      if (!stopped(ctx, round) && pr.state !== 'closed' && !pr.merged) await pollChecks(ctx, round, number, pr, assignmentIds)
    } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, number, error) }
  }
}
/** Owned PRs report new failure episodes even on the first poll. Other PRs retain baseline/change notifications. */
async function pollChecks(ctx: SourceContext, round: Round, number: number, pr: Pull, assignmentIds: string[]): Promise<void> {
  const snapshot = await pullChecks(ctx.commands.withSignal(round.signal), pr.head.sha, round.tally)
  // A newer pull observation may have superseded the commit while GitHub was returning checks.
  if (stopped(ctx, round) || ctx.threads.get(numberedThread(ctx, number))?.meta.headSha !== snapshot.head) return
  const fingerprint = key(JSON.stringify(snapshot))
  const checkpoint = round.keys.ci(number)
  const previous = ctx.state.get(checkpoint)
  const owner = pullOwner(ctx, pr)
  const changed = previous?.fingerprint !== fingerprint
  if (!changed && (!owner || previous.activeFailures)) return
  const revision = previous ? previous.revision + 1 : 0
  const counts = ciCounts(snapshot)
  const episodes = owner ? ciEpisodes(snapshot, previous?.activeFailures) : undefined
  const missing = !counts.failed && !counts.running && episodes?.unresolved
  // Proactive diagnosis is separate from a ticket's existing subscription to ordinary CI changes.
  const diagnosticMode = owner && counts.failed && ctx.tickets.canDiagnoseCi?.(owner)
  const diagnosis = diagnosticMode && episodes?.started.length ? episodes.started : undefined
  const update = previous && changed && !missing && !diagnosticMode
  if (diagnosis || update) {
    const summary = ciSummary(snapshot, `PR #${number}`, readResource(ctx, `pulls/${number}/checks`), diagnosis)
    const trigger = ciTrigger(pr, revision, summary, scope(ctx))
    if (diagnosis) trigger.meta.diagnosis = true
    await receiveGithub(ctx, { ...trigger, assignmentIds })
  }
  ctx.state.set(checkpoint, { fingerprint, revision, ...episodes ? { activeFailures: episodes.active } : {} })
  ctx.threads.describe(numberedThread(ctx, number), { facts: { ci: missing ? null : ciFact(counts) } })
}
function nameThread(ctx: SourceContext, number: number, title: string): void {
  const thread = numberedThread(ctx, number)
  if (!threadInScope(ctx, thread)) return
  ctx.threads.patch(thread, { title, repository: scope(ctx).repository })
  ctx.threads.describe(thread, { label: `#${number} ${title}`, facts: { number: { value: `#${number}` } } })
}
/** Polls subscribed Issue and PR Threads not already read in this round; a deleted (410) Issue is still polled within the horizon (costing one read) and does not fail the round. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(ctx, signal)): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      const number = githubThreadAddress(thread.key)?.number
      if (deleted(error) && number) round.dropped.push(number); else round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  }, thread => {
    const number = githubThreadAddress(thread.key)?.number
    // Finish the closing round, then rely on new notifications without removing the subscription.
    return !number || !threadInScope(ctx, thread.key) || round.read.has(number)
      || (!round.pulls.has(number) && terminalPull(ctx, thread, number))
  })
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  // The default branch's CI Thread has no Issue or PR to read; its CI arrives as Triggers.
  const number = githubThreadAddress(thread.key)?.number
  if (!number) return
  round.read.add(number)
  // A bound PR may lack a title. Its current read already identifies it, even on the last round.
  const knownPull = round.pulls.has(number)
  if (!knownPull && (typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string')) {
    const issue = await readIssue(ctx, round, number)
    if (stopped(ctx, round)) return
    ctx.threads.patch(thread.key, { number, isPr: !!issue.pull_request, url: issuePage(ctx, issue) })
    if (issue.title) nameThread(ctx, number, issue.title)
    thread = ctx.threads.get(thread.key) ?? thread
  }
  const checkpoint = round.keys.cursor(number)
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  if (knownPull || thread.meta.isPr === true) {
    const pr = await pull(ctx, round, number)
    if (stopped(ctx, round)) return
    if (knownPull && (thread.meta.isPr !== true || !thread.meta.title)) {
      ctx.threads.patch(thread.key, { number, isPr: true, url: pr.html_url })
      if (pr.title) nameThread(ctx, number, pr.title)
    }
    const ref = { url: pr.html_url, prAuthor: pr.user.login }
    try { await intakeComments(ctx, { number, isPr: true, ...ref }, since, round) }
    catch (error) {
      if ((pr.state === 'closed' || pr.merged) && !deleted(error)) {
        const retries = ctx.state.get(round.keys.retries)
        ctx.state.set(round.keys.retries, { ...retries, [number]: { since, pr: true, failedAt: round.started, attempts: 1, finalDiscussion: ref } })
      }
      throw error
    }
  } else await intakeComments(ctx, { number, isPr: false }, since, round)
  if (!stopped(ctx, round)) ctx.state.set(checkpoint, cursorAt(round.started))
}
