/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, threadKey, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubLocation, githubPage, githubThread, githubThreadAddress, isPrimaryGithubThread, matchesGithubRepository, primaryGithubScope,
  recordedRepository, SOURCE, UserSchema } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { number: number; repository?: string }
export const readPull = async (ctx: SourceContext, number: number, signal?: AbortSignal): Promise<Pull & { repository: string }> =>
  // This is the base repository that owns the PR number. `head.repo` can be a fork.
  ({ ...await ctx.commands.withSignal(signal).api(PullSchema, `pulls/${number}`), number, repository: ctx.deployment.repository })
/** Only the legacy primary namespace projects into the existing numeric worker/polling interface. */
const pullNumber = (thread: string): number | undefined => {
  const address = githubThreadAddress(thread)
  return address && !address.repository ? address.number : undefined
}
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullNumber(item.thread) ?? [])
export function primaryThread(ctx: Pick<SourceContext, 'deployment' | 'threads'>, key: string): boolean {
  if (githubThreadAddress(key)?.repository) return false
  return isPrimaryGithubThread(ctx.threads.get(key)?.meta ?? {}, ctx.deployment)
}
function primaryPull(ctx: SourceContext, pr: Pull): boolean {
  const linked = githubLocation(pr.html_url)
  return (!pr.repository || matchesGithubRepository(pr.repository, ctx.deployment))
    && (!linked || (linked.number === pr.number && linked.pr && matchesGithubRepository(linked.repository, ctx.deployment)))
    && primaryThread(ctx, threadKey(githubThread(pr.number)))
}
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => pullsOf(ticket, true).at(-1) ?? pullsOf(ticket).at(-1)
/** True when the PR was opened by the agent account from a branch in the configured repository (not a fork). */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository'>): boolean =>
  sameName(pr.user.login, deployment.github.login) && sameName(pr.head?.repo?.full_name ?? '', deployment.repository)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  if (!primaryPull(ctx, pr)) return 'PR does not belong to the configured GitHub repository'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const declared = source?.source === SOURCE ? recordedRepository(source.meta, source.url ?? source.channel?.address.url) : undefined
  const qualified = source?.source === SOURCE && source.threads[0] ? githubThreadAddress(threadKey(source.threads[0]))?.repository : undefined
  if ([declared, qualified].some(repository => repository && !matchesGithubRepository(repository, ctx.deployment))) {
    return 'PR belongs to a different repository than the ticket'
  }
  const started = source?.source === SOURCE && source.meta.isPr === true && source.meta.number === pr.number
  const opened = agentPull(pr, ctx.deployment) && ticketBranch(ticket, pr.head.ref)
  if (!started && !opened) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
  }
  const thread = threadKey(githubThread(pr.number))
  const owner = ctx.tickets.open().find(ticket => ticket.follows?.some(follow => follow.thread === thread && !follow.closed))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === thread)
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened)
  return undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const ended = pr.state === 'closed' || !!pr.merged
  if (!primaryPull(ctx, pr)) return ended
  const ref = githubThread(pr.number), thread = threadKey(ref)
  ctx.threads.patch(thread, { repository: ctx.deployment.repository })
  if (ended) closePull(ctx, pr)
  else {
    const candidates = agentPull(pr, ctx.deployment) ? ctx.tickets.open().filter(ticket => ticketBranch(ticket, pr.head.ref)) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === thread && item.closed)
    const other = ticket?.follows?.some(item => !item.closed && item.thread !== thread && githubThreadAddress(item.thread))
    if (ticket && (reopened || !other)) claimPull(ctx, ticket.id, pr)
  }
  ctx.threads.describe(thread, { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean): void {
  ctx.atomic(() => {
    const ref = githubThread(pr.number, primaryGithubScope(ctx.deployment.repository))
    ctx.tickets.bindThread(ticketId, ref, own)
    ctx.threads.patch(threadKey(ref), { repository: ctx.deployment.repository, number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pr: Pull): void {
  const ref = githubThread(pr.number), key = threadKey(ref)
  if (!ctx.tickets.open().some(ticket => ticket.follows?.some(follow => follow.thread === key && !follow.closed))) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed(ref, pr.merged ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, repository: string,
  storedRepository: (thread: string) => string | undefined = () => undefined): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && githubThreadAddress(item.thread))
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const { number, repository: qualifiedRepo } = githubThreadAddress(follow.thread)!
  const url = githubPage(qualifiedRepo ?? storedRepository(follow.thread) ?? repository, number, true)
  const identity = qualifiedRepo ? follow.thread : String(number)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', identity, channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
