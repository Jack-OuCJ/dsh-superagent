/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import type { PullFact } from '../core/acceptance.ts'
import { z } from 'zod'
import { UserError, key, liveTicket, threadKey, type Follow, type OutboundMessage, type PendingPull, type Thread, type ThreadFact, type Ticket, type Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import { githubNumber, githubThreadTarget, githubUrlMatches } from './github-channel.ts'
import { githubContextRepository } from './github-read.ts'
import { githubLocation, githubPage, githubRepositoryScope, githubThread, githubThreadAddress, primaryGithubScope,
  SOURCE, UserSchema, type GithubRepositories, type GithubScope } from './github-trigger.ts'
import type { SourceContext } from './host.ts'
import type { GithubConfig } from './github.ts'
export { panelMergeNotice } from './github-center.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(), draft: z.boolean().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { number: number; repository?: string }
const scopeOf = (ctx: Pick<SourceContext, 'deployment' | 'repositoryScope'>): GithubScope =>
  ctx.repositoryScope ?? primaryGithubScope(ctx.deployment.repository)
export const readPull = async (ctx: SourceContext, number: number, signal?: AbortSignal): Promise<Pull & { repository: string }> =>
  // This is the base repository that owns the PR number. `head.repo` can be a fork.
  ({ ...await ctx.commands.withSignal(signal).api(PullSchema, `pulls/${number}`), number, repository: scopeOf(ctx).repository })

type GithubThreads = Pick<SourceContext, 'deployment' | 'repositoryScope'> & { threads: Pick<SourceContext['threads'], 'get'> }
type PullAddress = NonNullable<ReturnType<typeof githubThreadAddress>>
function pullAddresses(ticket: Pick<Ticket, 'follows'>, open = false): PullAddress[] {
  return (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => githubThreadAddress(item.thread) ?? [])
}
const namespaceOf = (scope: GithubScope): string | undefined => scope.legacyKeys ? undefined : scope.keyRepository ?? scope.repository
function inScope(repository: string | undefined, scope: GithubScope): boolean {
  const namespace = namespaceOf(scope)
  return repository === undefined || namespace === undefined ? repository === namespace : sameName(repository, namespace)
}
function sameScope(a: GithubScope | undefined, b: GithubScope): boolean {
  return !!a && sameName(a.repository, b.repository) && inScope(namespaceOf(a), b)
}
/** Numbers are meaningful only in the repository supplied by the caller. */
export const pullNumbersFor = (ticket: Pick<Ticket, 'follows'>, scope: GithubScope, open = false): number[] =>
  pullAddresses(ticket, open).filter(address => inScope(address.repository, scope)).map(address => address.number)
/** Retains the legacy primary-only projection for callers without a repository. */
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  pullAddresses(ticket, open).filter(address => !address.repository).map(address => address.number)
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => pullsOf(ticket, true).at(-1) ?? pullsOf(ticket).at(-1)
export const pullAddressOf = (ticket: Pick<Ticket, 'follows'>): PullAddress | undefined => pullAddresses(ticket, true).at(-1) ?? pullAddresses(ticket).at(-1)

/** Pin the verified repository before the first poll, in the transaction that accepted a manual review. */
export function pinReviewThread(ctx: Pick<SourceContext, 'threads'>, thread: string, repository: string): void {
  ctx.threads.patch(thread, { repository })
}

export function threadInScope(ctx: GithubThreads, key: string): boolean {
  const target = githubThreadTarget(key, ctx.deployment, ctx.threads.get(key))
  return !!target && sameScope(githubRepositoryScope(ctx.deployment, target.repository), scopeOf(ctx))
}

/**
 * A ticket's execution repository. A ticket from GitHub works in its origin's repository; a later mention or context
 * subscription never changes it. Any other ticket, such as a local dispatch or a Feishu request, works in the repository
 * `chosen` for it (see `Execution.repository`), else in the primary repository. A chosen repository that is no longer
 * configured gives none, rather than falling back to another repository.
 */
export function githubExecutionScope(deployment: Deployment, origin?: Trigger, thread?: Thread, chosen?: string): GithubScope | undefined {
  if (!githubOrigin(origin)) return chosen ? githubRepositoryScope(deployment, chosen) : githubRepositoryScope(deployment)
  const repository = githubContextRepository(origin, deployment, thread)
  return repository ? githubRepositoryScope(deployment, repository) : undefined
}
const githubOrigin = (origin?: Trigger): origin is Trigger => !!origin && (origin.source === SOURCE || origin.source === 'github-issue')
export function executionScopeOf(ctx: GithubThreads, origin?: Trigger, chosen?: string): GithubScope | undefined {
  const ref = origin?.threads[0]
  return githubExecutionScope(ctx.deployment, origin, ref && ctx.threads.get(threadKey(ref)), chosen)
}
/** The execution repository of an existing ticket, as `githubExecutionScope` gives it. */
export const ticketScopeOf = (ctx: GithubThreads & { triggers: Pick<SourceContext['triggers'], 'get'> }, ticket: Pick<Ticket, 'origin' | 'execution'>) =>
  executionScopeOf(ctx, ctx.triggers.get(ticket.origin.triggerId), ticket.execution?.repository)
/** Every repository a ticket may work in: the primary repository and the additional ones that passed setup. */
export function configuredRepositories(deployment: GithubRepositories): string[] {
  return [...deployment.primaryUnavailable ? [] : [deployment.repository], ...(deployment.repositories ?? []).map(entry => entry.repository)]
}
/**
 * Resolves `requested`, an `owner/name` or a bare name that only one configured repository has, to the configured repository a
 * ticket not from GitHub works in: `repository` is its canonical name, the primary repository's too, so a later change of the
 * primary does not move the ticket. A ticket from GitHub works only in its origin's repository, so it takes `requested` only
 * when that names the same one, and then records nothing. `refused` explains why `requested` cannot be the ticket's repository.
 */
export function chooseExecutionRepository(deployment: Deployment, origin: Trigger | undefined, thread: Thread | undefined, requested: string):
  { repository?: string } | { refused: string } {
  const configured = configuredRepositories(deployment)
  const name = requested.trim()
  // A bare name matches a configured repository by its current name or a verified earlier one, and must name only one.
  const entries = [...deployment.primaryUnavailable ? [] : [deployment], ...deployment.repositories ?? []]
  const named = name.includes('/') ? name : entries.filter(entry => [entry.repository, ...entry.repositoryAliases ?? []]
    .some(item => sameName(item.split('/')[1] ?? '', name))).map(entry => entry.repository)
  const scope = typeof named === 'string' ? githubRepositoryScope(deployment, named) : named.length === 1 ? githubRepositoryScope(deployment, named[0]!) : undefined
  if (!scope) {
    const list = configured.length ? configured.join(', ') : 'none'
    return { refused: `${name} is not a configured GitHub repository${typeof named === 'string' || !named.length ? '' : ' with a unique name'}; configured: ${list}` }
  }
  if (githubOrigin(origin)) {
    const own = githubExecutionScope(deployment, origin, thread)
    return own && sameName(own.repository, scope.repository) ? {}
      : { refused: `A ticket from GitHub works in its origin's repository${own ? `, ${own.repository}` : ''}` }
  }
  return { repository: scope.repository }
}
/** Validate both the PR response's base repository and the stored identity of its thread. */
function pullInScope(ctx: SourceContext, pr: Pull, scope: GithubScope): boolean {
  return (pr.repository === undefined || sameScope(githubRepositoryScope(ctx.deployment, pr.repository), scope))
    && githubUrlMatches(ctx.deployment, { repository: scope.repository, number: pr.number }, pr.html_url, true)
    && threadInScope(ctx, threadKey(githubThread(pr.number, scope)))
}
/** True when the PR was opened by the agent account from a branch in the configured repository (not a fork). */
export function agentPull(pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository' | 'repositoryAliases' | 'repositories' | 'primaryUnavailable'>,
  scope = githubRepositoryScope(deployment)): boolean {
  const head = pr.head?.repo?.full_name
  return !!scope && !!head && sameName(pr.user.login, deployment.github.login) && sameScope(githubRepositoryScope(deployment, head), scope)
}
/** A source PR, a fork, or even another commit on the ticket branch cannot acknowledge this create. */
export function matchesPendingPull(ctx: SourceContext, pending: PendingPull, pr: Pull): boolean {
  const scope = scopeOf(ctx)
  return pending.repository === scope.repository && pr.state === 'open' && !pr.merged && !pr.merged_at && !pr.closed_at
    && pr.head.ref === pending.branch && pr.head.sha === pending.sha && sameName(pr.user.login, pending.account)
    && agentPull(pr, ctx.deployment, scope) && pullInScope(ctx, pr, scope)
}

/** Query just this head. Unlike normal polling, malformed or missing pages cannot prove absence or uniqueness. */
async function pendingHead(ctx: SourceContext, pending: PendingPull, signal: AbortSignal, state: 'open' | 'all') {
  const head = encodeURIComponent(`${pending.repository.split('/')[0]}:${pending.branch}`)
  const schema = PullSchema.extend({ number: z.int().positive() })
  const pages = await ctx.commands.withSignal(signal).api(z.array(z.array(schema)).min(1),
    `pulls?state=${state}&head=${head}&per_page=100`, '--paginate', '--slurp')
  return pages.flat()
}

export async function findPendingPull(ctx: SourceContext, pending: PendingPull, signal: AbortSignal): Promise<Pull | undefined> {
  const pulls = await pendingHead(ctx, pending, signal, 'open')
  const matches = pulls.filter(pr => matchesPendingPull(ctx, pending, pr))
  return matches.length === 1 ? matches[0] : undefined
}

/** A correction needs positive evidence of absence, not merely failure to identify one unique PR. */
export async function pendingPullAbsent(ctx: SourceContext, ticket: Ticket, pending: PendingPull, signal: AbortSignal) {
  // A creation may already have closed. Treat that history as inconclusive, not a missing PR.
  const pulls = await pendingHead(ctx, pending, signal, 'all')
  if (!pulls.length) return true
  // A different SHA alone may just mean the unacknowledged PR was pushed again.
  // Ignore only known owned PRs: polling cannot add a binding during a pending creation.
  const owned = new Set(ticket.follows?.filter(f => f.own && !f.closed).map(f => f.thread))
  const sha = pulls[0]!.head.sha
  return /^[a-f0-9]{40}$/.test(sha) && sha !== pending.sha && pulls.every(pr =>
    matchesPendingPull(ctx, { ...pending, sha }, pr) && owned.has(pullFact(ctx, pr).thread))
}
/**
 * True when a branch belongs to the ticket: it is the branch recorded for the ticket, such as `fix/workdir-injection`, or its last
 * path segment is the ticket's full name (short name and id prefix), as branches of tickets created before branches were
 * recorded, or made by prepare commands from `DSH_SUPERAGENT_NAME`, are named.
 */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && (ref === ticket.execution.branch || ref.split('/').at(-1) === ticket.execution.name)
/**
 * Like `ticketBranch`, except that a branch another ticket records as its own belongs to that ticket alone, even after it ended,
 * so a reopened PR from it never goes to a ticket whose name only matches its last segment.
 */
export const ownsBranch = (ctx: Pick<SourceContext, 'tickets'>, ticket: Pick<Ticket, 'id' | 'execution'>, ref: string): boolean => {
  if (!ticketBranch(ticket, ref)) return false
  if (ref === ticket.execution?.branch) return true
  const owner = ctx.tickets.branchOwner(ref)
  return owner === undefined || owner === ticket.id
}
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/** A PR observation is independent of a Ticket's outcome or the time its Worker last reported. */
const Observation = z.object({ repository: z.string(), number: z.number(), state: z.enum(['open', 'merged', 'closed']),
  head_sha: z.string().min(1), verified_at: z.iso.datetime() })

/** Only a verified observation of this PR can retire its background subscription reads. */
export function terminalPull(ctx: SourceContext, thread: Thread, number: number): boolean {
  if (thread.meta.isPr === false) return false
  const prior = Observation.safeParse(thread.meta.verifiedPull).data
  return !!prior && prior.number === number && prior.state !== 'open'
    && sameScope(githubRepositoryScope(ctx.deployment, prior.repository), scopeOf(ctx))
}

function observation(ctx: SourceContext, pr: Pull, scope: GithubScope) {
  if (!githubLocation(pr.html_url) || !pullInScope(ctx, pr, scope) || !pr.head.sha
    || !['open', 'closed'].includes(pr.state)) return
  return Observation.parse({ repository: scope.repository, number: pr.number, head_sha: pr.head.sha,
    state: pr.merged || pr.merged_at ? 'merged' : pr.state, verified_at: new Date().toISOString() })
}

/** A shared PR's query cache and CI version must advance together, even on a review-only report. */
function observedHead(ctx: SourceContext, pr: Pull, scope: GithubScope) {
  const verifiedPull = observation(ctx, pr, scope)
  const mergedBy = pr.merged && UserSchema.safeParse(pr.merged_by).data?.login
  if (verifiedPull && mergedBy) return { verifiedPull: { ...verifiedPull, mergedBy }, headSha: undefined }
  return { verifiedPull, headSha: verifiedPull?.state === 'open' ? verifiedPull.head_sha : undefined,
    pullDraft: verifiedPull?.state === 'open' ? pr.draft : undefined }
}

/** Only a bound, still configured PR can be queried. A bare legacy key alone is not repository evidence. */
export function boundPull(ctx: SourceContext, ticket: Ticket, key: string) {
  const thread = ctx.threads.get(key)
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config || !ctx.configured() || !thread || thread.meta.isPr === false
    || !(thread.meta.repository || githubThreadAddress(key)?.repository || githubLocation(thread.meta.url))) return
  const target = githubThreadTarget(key, ctx.deployment, thread)
  if (!target?.number) return
  // Only a verified delivery binding can extend the legacy single-repository read scope.
  const registered = ticket.acceptance?.items.find(item => item.pull?.thread === key && item.pull.number === target.number)
  const scope = registered ? githubRepositoryScope(ctx.deployment, registered.repository) : ticketScopeOf(ctx, ticket)
  if (!scope || target.repository !== scope.repository) return
  const names = scope.legacyKeys ? [config.repository] : config.additionalRepositories.map(item => item.repository)
  if (!names.some(name => githubRepositoryScope(ctx.deployment, name)?.repository === scope.repository)) return
  const prior = Observation.safeParse(thread.meta.verifiedPull).data
  return { scope, thread, number: target.number, ttl: config.pollSeconds * 1000,
    prior: prior?.repository === scope.repository && prior.number === target.number ? prior : undefined }
}

/** No observePull here: an on-demand read must never bind, end, wake or otherwise modify a Ticket. */
async function checkPull(ctx: SourceContext, scope: GithubScope, number: number) {
  const commands = ctx.commands.forRepository(scope.repository).withSignal(AbortSignal.timeout(10_000))
  const raw = await commands.api(PullSchema, `pulls/${number}`)
  if (raw.number !== undefined && raw.number !== number) return
  if (raw.base !== undefined) {
    const base = z.object({ repo: z.object({ full_name: z.string() }) }).parse(raw.base)
    if (!sameScope(githubRepositoryScope(ctx.deployment, base.repo.full_name), scope)) return
  }
  const pr = { ...raw, number, repository: scope.repository }
  const facts = observation({ ...ctx, commands, repositoryScope: scope }, pr, scope)
  if (facts) return { facts, pr }
}

/** Polling a later head is not evidence that this Worker developed or verified it. */
export async function matchesDevelopmentHead(ctx: SourceContext, ticket: Ticket, follow: Follow) {
  const bound = boundPull(ctx, ticket, follow.thread)
  if (!bound || !follow.own || follow.closed) return () => false
  const { scope, number } = bound
  const verified = await checkPull(ctx, scope, number).catch(() => undefined)
  return () => {
    const current = boundPull(ctx, ticket, follow.thread)
    if (!verified || verified.facts.state !== 'open' || current?.scope.repository !== scope.repository
      || !agentPull(verified.pr, ctx.deployment, scope) || !ownsBranch(ctx, ticket, verified.pr.head.ref)) return false
    const reported = ctx.threads.get(follow.thread)?.meta.developmentHead
    return reported === key(ticket.id, verified.pr.head.sha) && current.prior?.state === 'open' && current.prior.head_sha === verified.pr.head.sha
  }
}

/** Defer disclosure until every concurrent read has settled and the caller has rechecked its Session. */
export async function pullFacts(ctx: SourceContext, ticket: Ticket, follow: Follow) {
  const bound = boundPull(ctx, ticket, follow.thread)
  const unavailable = () => ({ state: 'unknown', verified_at: null })
  if (!bound) return unavailable
  const { scope, number, prior, ttl } = bound
  const identity = { repository: scope.repository, number, url: githubPage(scope.repository, number, true) }
  const age = prior && Date.now() - Date.parse(prior.verified_at)
  const facts = prior && age !== undefined && age >= 0 && age < ttl ? prior
    : (await checkPull(ctx, scope, number).catch(() => undefined))?.facts
  return () => {
    if (boundPull(ctx, ticket, follow.thread)?.scope.repository !== scope.repository) return unavailable()
    if (facts) return { ...identity, ...facts }
    const lastKnown = prior ?? (follow.closed && { state: follow.closed.outcome, closed_at: follow.closed.at })
    return { ...identity, state: 'unknown', verified_at: prior?.verified_at ?? null,
      ...lastKnown ? { last_known: lastKnown } : {} }
  }
}

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, allowing one development owner and independent lifecycle-only reviews.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull, registeredDelivery = false, source: 'report' | 'poll' | 'reconcile' = 'report'): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const scope = scopeOf(ctx)
  if (!pullInScope(ctx, pr, scope)) return 'PR does not belong to the configured GitHub repository'
  const origin = ctx.triggers.get(ticket.origin.triggerId)
  const ticketScope = executionScopeOf(ctx, origin, ticket.execution?.repository)
  const multi = registeredDelivery && !ticket.review && !githubOrigin(origin) && ticket.mandate.strength === 'explicit'
  if (!multi && (!sameScope(ticketScope, scope) || ticket.follows?.some(item => githubThreadAddress(item.thread) && !threadInScope(ctx, item.thread)))) {
    return 'PR belongs to a different repository than the ticket'
  }
  const ref = githubThread(pr.number, scope), thread = threadKey(ref)
  if (ticket.acceptance && !registeredDelivery && !ticket.acceptance.items.some(item => item.pull?.thread === thread)) {
    return 'Register a delivery item before binding another PR'
  }
  const started = origin?.meta.isPr === true && origin.threads[0] && threadKey(origin.threads[0]) === thread
    && githubNumber(origin.meta.number) === pr.number && (origin.source === SOURCE || origin.source === 'github-issue')
  const opened = agentPull(pr, ctx.deployment, scope) && ownsBranch(ctx, ticket, pr.head.ref)
  if (ticket.review) {
    if (ticket.review.number !== pr.number || !sameScope(githubRepositoryScope(ctx.deployment, ticket.review.repository), scope)
      || !ticket.follows?.some(follow => follow.thread === thread && !follow.closed) || opened) {
      return 'PR does not match the independent review target or belongs to the reviewing ticket'
    }
    ctx.threads.patch(thread, observedHead(ctx, pr, scope))
    return undefined
  }
  if (!started && !opened) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from the branch DSH_SUPERAGENT_BRANCH names; omit pr_number when no PR exists`
  }
  if (ctx.tickets.open().some(ticket => !ticket.review && ticket.id !== ticketId && ticket.follows?.some(follow => follow.thread === thread && !follow.closed))) {
    return 'PR already belongs to another active ticket'
  }
  const follow = ticket.follows?.find(item => item.thread === thread)
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) {
    ctx.atomic(() => {
      ctx.tickets.bindThread(ticketId, ref, opened)
      ctx.threads.patch(thread, { repository: scope.repository, number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login, ...observedHead(ctx, pr, scope) })
    })
  } else if (source !== 'poll') ctx.threads.patch(thread, observedHead(ctx, pr, scope))
  if (source === 'report') ctx.threads.patch(thread, { developmentHead: key(ticketId, pr.head.sha) })
  return undefined
}
/** An existing development binding is necessary but not sufficient: recheck the live head and its repository. */
export function pullOwner(ctx: SourceContext, pr: Pull): Ticket | undefined {
  const scope = scopeOf(ctx)
  if (!agentPull(pr, ctx.deployment, scope) || !pullInScope(ctx, pr, scope)) return undefined
  const thread = threadKey(githubThread(pr.number, scope))
  return ctx.tickets.open().find(ticket => !ticket.review && ticket.follows?.some(f => f.thread === thread && f.own && !f.closed)
    && ownsBranch(ctx, ticket, pr.head.ref) && sameScope(boundPull(ctx, ticket, thread)?.scope, scope))
}
export function pullFact(ctx: SourceContext, pr: Pull): PullFact {
  const scope = scopeOf(ctx)
  if (!pullInScope(ctx, pr, scope) || !['open', 'closed'].includes(pr.state)) throw new UserError('notAdmissible', { reason: 'Unverified GitHub pull request' })
  return { repository: scope.repository, number: pr.number, thread: threadKey(githubThread(pr.number, scope)),
    state: pr.merged ? 'merged' : pr.state === 'open' ? 'open' : 'closed', sha: pr.head.sha, draft: !!pr.draft }
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const ended = pr.state === 'closed' || !!pr.merged
  const scope = scopeOf(ctx)
  if (!pullInScope(ctx, pr, scope)) return ended
  const ref = githubThread(pr.number, scope), thread = threadKey(ref)
  ctx.threads.patch(thread, { repository: scope.repository, ...observedHead(ctx, pr, scope) })
  if (ended) settleClosedPull(ctx, pr)
  else {
    ctx.tickets.observeDelivery?.(pullFact(ctx, pr))
    const candidates = agentPull(pr, ctx.deployment, scope) ? ctx.tickets.open().filter(ticket =>
      !ticket.review && ownsBranch(ctx, ticket, pr.head.ref) && sameScope(ticketScopeOf(ctx, ticket), scope)) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === thread && item.closed)
    const other = ticket?.follows?.some(item => !item.closed && item.thread !== thread && githubThreadAddress(item.thread))
    // One polled PR cannot prove a unique match for a pending creation; leave it to the scoped lookup or numbered report.
    if (ticket && !ticket.pendingPull && (reopened || !other)) claimPull(ctx, ticket.id, pr, false, 'poll')
    ctx.threads.describe(thread, { facts: { autoMerge: pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  }
  return ended
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
export function settleClosedPull(ctx: SourceContext, pr: Pull): void {
  if (pr.state !== 'closed' && !pr.merged) return
  const fact = pullFact(ctx, pr)
  ctx.tickets.observeDelivery?.(fact)
  ctx.threads.describe(fact.thread, { facts: { autoMerge: null } })
  const scope = scopeOf(ctx), ref = githubThread(pr.number, scope), thread = fact.thread
  const following = ctx.tickets.open().filter(ticket => ticket.follows?.some(follow => follow.thread === thread && !follow.closed))
  if (!following.length) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  ctx.atomic(() => {
    ctx.tickets.threadClosed(ref, pr.merged ? 'merged' : 'closed', at)
    for (const ticket of following) {
      const plan = ticket.acceptance
      if (plan?.status !== 'decision' || !plan.items.some(item => item.pull?.thread === thread && item.status === 'decision')) continue
      const request = ctx.triggers.get(ticket.origin.triggerId)
      if (!request?.channel || request.channel.source === SOURCE) continue
      const link = `[${scope.repository}#${pr.number}](${pr.html_url})`
      const text = /\p{Script=Han}/u.test(request.text)
        ? `必要交付 ${link} 已关闭，未合并。请确认用哪个 PR 替代，或是否撤回这项要求。`
        : `Required ${link} closed without merging. Which replacement PR should count, or should this requirement be withdrawn?`
      ctx.notify({ id: key('delivery-decision', ticket.id, thread, at), channel: request.channel, text, kind: 'notice', ticketId: ticket.id })
    }
  })
}
/** Commit only terminal GitHub facts. Unlike polling an open PR, this cannot bind another branch. */
export function recordPanelMerge(ctx: SourceContext, pr: Pull): void {
  const scope = scopeOf(ctx)
  if (!pr.merged || !pullInScope(ctx, pr, scope)) throw new Error('无法核实合入结果')
  ctx.threads.patch(threadKey(githubThread(pr.number, scope)), observedHead(ctx, pr, scope))
  settleClosedPull(ctx, pr)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, repository: string,
  storedRepository: (thread: string) => string | undefined = () => undefined, origins: Trigger[] = [],
  viaPanel: (thread: string, session: string) => boolean = () => false): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && githubThreadAddress(item.thread))
  const latest = (items: Follow[]) => items.sort((a, b) => a.closed!.at.localeCompare(b.closed!.at)).at(-1)
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  const panel = (channel: OutboundMessage['channel']) => follow?.closed?.outcome === 'merged' && channel.source === 'local'
    && !!channel.address.session && viaPanel(follow.thread, channel.address.session)
  if (ticket.acceptance) {
    const origin = origins.find(trigger => trigger.id === ticket.origin.triggerId)
    const channel = origin?.channel
    if (outcome !== 'completed' || ticket.acceptance.status !== 'met' || !channel || channel.source === SOURCE
      || ticket.assignments.at(-1)?.report?.state === 'ready' || panel(channel)) return []
    const links = ticket.acceptance.items.flatMap(({ required, status, pull }) => required !== false && status === 'met' && pull?.state === 'merged'
      ? [`[${pull.repository}#${pull.number}](${githubPage(pull.repository, pull.number, true)})`] : [])
    if (!links.length) return []
    const text = /\p{Script=Han}/u.test(request) ? `必要交付已达标，已合并：${links.join('、')}。` : `Required deliveries accepted. Merged: ${links.join(', ')}.`
    return [{ id: key('delivery-completed', ticket.id, ...links), channel, text, kind: 'notice', ticketId: ticket.id }]
  }
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const { number, repository: qualifiedRepo } = githubThreadAddress(follow.thread)!
  const owner = storedRepository(follow.thread) ?? qualifiedRepo ?? repository
  const url = githubPage(owner, number, true)
  // The URL may move after a rename. The notice identity stays with the persisted Thread key.
  const identity = qualifiedRepo ? follow.thread : !sameName(owner, repository) ? threadKey(githubThread(number, { repository: owner })) : String(number)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE && !panel(channel)).map(channel => {
    // Deduplicate on the conversation, not the individual dispatch or reply. Keep the actual reply address intact.
    const { session, chatId, messageId } = channel.address
    const root = channel.source === 'feishu' && origins.find(origin => origin.meta.messageId === messageId && origin.meta.chatId === chatId)?.meta.rootId
    const destination = channel.source === 'local' && session ? { session }
      : typeof root === 'string' && root ? { ...channel.address, messageId: root } : channel.address
    return { id: key('pr-terminal', identity, channel.source, JSON.stringify(destination), outcome), channel, text, kind: 'notice', ticketId: ticket.id }
  })
}
