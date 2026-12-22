/** Normalizes GitHub issues, pull requests, comments, reviews, and CI transitions into domain Triggers. */
import { z } from 'zod'
import { key, targetsAssignment, threadKey, type ChannelRef, type Thread, type ThreadRef, type Ticket, type Trigger } from '../core/index.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'

export const SOURCE = 'github'
export interface GithubRepositoryNames { repository: string; repositoryAliases?: readonly string[]; keyRepository?: string }
/** An alias is trusted only when setup has resolved it to this repository through GitHub. */
export const matchesGithubRepository = (name: string, names: GithubRepositoryNames): boolean =>
  sameName(name, names.repository) || !!names.repositoryAliases?.some(alias => sameName(name, alias))
export function isPrimaryGithubThread(meta: Record<string, unknown>, names: GithubRepositoryNames): boolean {
  const { repository, repositoryCandidates } = meta
  if (repository === null) {
    return Array.isArray(repositoryCandidates) && repositoryCandidates.length > 0
      && repositoryCandidates.every(name => typeof name === 'string' && matchesGithubRepository(name, names))
  }
  return repository === undefined || (typeof repository === 'string' && matchesGithubRepository(repository, names))
}
/** The original repository keeps its existing Thread and Trigger IDs. Other repositories use qualified IDs. */
export interface GithubScope { repository: string; legacyKeys?: true; keyRepository?: string }
export const primaryGithubScope = (repository: string): GithubScope => ({ repository, legacyKeys: true })
export type GithubRepositories = GithubRepositoryNames & { repositories?: readonly GithubRepositoryNames[]; primaryUnavailable?: true }
/** A GitHub URL is evidence of identity, never permission to act on an unconfigured repository. */
export function githubRepositoryScope(names: GithubRepositories, repository?: string): GithubScope | undefined {
  if (repository === undefined) return names.primaryUnavailable ? undefined : primaryGithubScope(names.repository)
  const matches = [names, ...names.repositories ?? []].filter(entry => matchesGithubRepository(repository, entry))
  const target = matches[0]
  if (!target || matches.some(entry => !sameName(entry.repository, target.repository))) return undefined
  return sameName(target.repository, names.repository) ? githubRepositoryScope(names)
    : { repository: target.repository, ...(target.keyRepository ? { keyRepository: target.keyRepository } : {}) }
}
export function githubTriggerRepository(trigger: Trigger): string | undefined {
  if (trigger.source !== SOURCE) return undefined
  const ref = trigger.threads[0]
  return ref?.source === SOURCE ? githubThreadAddress(threadKey(ref))?.repository ?? recordedRepository(trigger.meta, trigger.url)
    : recordedRepository(trigger.meta, trigger.url)
}
const qualified = (id: string, scope?: GithubScope): string => scope && !scope.legacyKeys
  ? `${(scope.keyRepository ?? scope.repository).toLowerCase()}:${id}` : id
export const githubThread = (number: number, scope?: GithubScope): ThreadRef => ({ source: SOURCE, id: qualified(String(number), scope) })
export function githubThreadAddress(key: string): { repository?: string; number: number } | undefined {
  const match = /^github:(?:([\w.-]+\/[\w.-]+):)?(\d+)$/.exec(key)
  const number = Number(match?.[2])
  return Number.isSafeInteger(number) && number > 0 ? { number, ...match?.[1] ? { repository: match[1] } : {} } : undefined
}
/** GitHub reply address: issue/PR conversation, or a review thread when `url` points at a discussion comment.
 * Keep the legacy address unchanged on the primary repository so existing Channel and outbox identities still match. */
export const githubChannel = (number: number, url?: string, scope?: GithubScope): ChannelRef =>
  ({ source: SOURCE, thread: threadKey(githubThread(number, scope)), address: { number: String(number), ...(url ? { url } : {}),
    ...scope && !scope.legacyKeys ? { repository: scope.repository } : {} } })
/** The decision prompt and both transports accept the same literal confirmations. */
export const reviewConfirmation = (number: number, repo = '') => ({ zh: `确认合并 ${repo}#${number}`, en: `confirm merge ${repo}#${number}` })
export const githubPage = (repository: string, number: number, pr = false): string =>
  `https://github.com/${repository}/${pr ? 'pull' : 'issues'}/${number}`
type GithubAddress = { number: number; pr: boolean; discussion?: number }
/** Parses a web or API address that carries a verifiable repository and number. */
export function githubLocation(url: unknown): (GithubAddress & { repository: string }) | undefined {
  if (typeof url !== 'string') return undefined
  const match = /^https:\/\/(?:api\.github\.com\/repos|github\.com)\/([\w.-]+\/[\w.-]+)\/(issues|pulls?)\/(\d+)\/?(?:\?[^#\s]*)?(?:#discussion_r(\d+)|#[\w-]*)?$/i.exec(url)
  if (!match) return undefined
  return { repository: match[1]!, number: Number(match[3]), pr: match[2]!.toLowerCase() !== 'issues',
    ...match[4] ? { discussion: Number(match[4]) } : {} }
}
/** Parses a web or API URL for an Issue, PR, or review comment in `repository`; returns undefined for other URLs or repositories. */
export function githubAddress(url: string, repository: string): GithubAddress | undefined {
  const location = githubLocation(url)
  if (!location) return undefined
  const { repository: named, ...address } = location
  return sameName(named, repository) ? address : undefined
}
/** Old records have no repository field; use their original GitHub URL, not the current configuration. */
export function recordedRepository(meta: Record<string, unknown>, url: unknown = meta.url): string | undefined {
  if (typeof meta.repository === 'string' && meta.repository) return meta.repository
  return meta.repository === null ? undefined : githubLocation(url)?.repository
}
/** GitHub returns a deleted account as `null` and displays it as `ghost`. */
export const UserSchema = z.looseObject({ login: z.string(), type: z.string().optional() }).nullable()
  .transform(user => user ?? { login: 'ghost', type: 'User' })
/**
 * A GitHub comment or review; a review carries `state` and `commit_id`, and an inline review comment carries its file,
 * line, diff hunk, and `in_reply_to_id` (the root comment ID of its review thread).
 */
export const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: UserSchema, html_url: z.string().nullish(),
  created_at: z.string().nullish(), updated_at: z.string().nullish(), submitted_at: z.string().nullish(),
  state: z.string().nullish(), commit_id: z.string().nullish(),
  path: z.string().nullish(), line: z.number().nullish(), original_line: z.number().nullish(), diff_hunk: z.string().nullish(),
  in_reply_to_id: z.number().nullish(),
})
export type GithubComment = z.infer<typeof CommentSchema>
/** An Issue as `issues/<number>` returns it; GitHub sets `pull_request` when the number is a pull request. */
export const IssueSchema = CommentSchema.extend({
  number: z.number(), title: z.string(), state: z.string(), created_at: z.string(), html_url: z.string(),
  pull_request: z.looseObject({ url: z.string() }).nullish(),
})
export type GithubIssue = z.infer<typeof IssueSchema>
type Opened = Pick<GithubIssue, 'number' | 'title' | 'body' | 'user' | 'created_at' | 'html_url'>
export interface PullRef { number: number; isPr: boolean; url?: string; prAuthor?: string }
/**
 * True when GitHub reports the account as a regular user rather than a bot or GitHub App.
 * Review bots running under ordinary user accounts count as human here; the prompts identify which accounts are automated.
 */
export const isHumanLogin = (user: { login: string; type?: string }): boolean =>
  !/\[bot\]$/.test(user.login) && (!user.type || user.type === 'User')
/** Formats an inline review comment's file:line and the trailing lines of its diff hunk, which GitHub ends at the commented line. */
export function reviewPlace(comment: GithubComment): string {
  const line = comment.line ?? comment.original_line
  const hunk = (comment.diff_hunk ?? '').split('\n').slice(-3).join('\n')
  return [`${comment.path}${line != null ? `:${line}` : ''}`, hunk].filter(Boolean).join('\n')
}
function commentText(comment: GithubComment, kind: 'conversation' | 'inline' | 'review'): string {
  const decided = kind === 'review' && comment.state && comment.state !== 'COMMENTED'
  const decision = decided ? `${comment.state} review of commit ${comment.commit_id ?? 'unknown'}` : ''
  const place = kind === 'inline' && comment.path ? reviewPlace(comment) : ''
  return [decision, place, comment.body ?? ''].filter(Boolean).join('\n\n')
}
export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text)
const author = (user: { login: string; type?: string }, agent: string) =>
  ({ actor: { source: SOURCE, id: user.login }, human: isHumanLogin(user) && !sameName(user.login, agent) })
/** Builds a trigger for a comment or review; text is empty for a bodyless comment or a `COMMENTED` review without a body. */
export function commentTrigger(comment: GithubComment, ref: PullRef, kind: 'conversation' | 'inline' | 'review', agent: string, scope?: GithubScope): Trigger {
  const at = comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? new Date().toISOString()
  const version = comment.updated_at ?? comment.submitted_at ?? ''
  const thread = githubThread(ref.number, scope)
  // A renamed repository changes comment URLs, not the comment. Keep the older primary ID formula intact.
  const id = key('github-comment', ...(scope && !scope.legacyKeys ? [threadKey(thread), kind] : [comment.html_url ?? threadKey(thread)]),
    String(comment.id), version)
  return { id, source: SOURCE, threads: [thread], ...author(comment.user, agent), at,
    text: commentText(comment, kind),
    ...(mentions(comment.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(ref.number, comment.html_url ?? undefined, scope),
    ...(comment.html_url ?? ref.url ? { url: comment.html_url ?? ref.url } : {}),
    meta: { number: ref.number, isPr: ref.isPr, ...(scope ? { repository: scope.repository } : {}),
      ...(ref.prAuthor ? { prAuthor: ref.prAuthor } : {}), commentId: comment.id, kind,
      ...comment.path ? { path: comment.path, line: comment.line ?? comment.original_line ?? null } : {},
      ...comment.in_reply_to_id ? { inReplyTo: comment.in_reply_to_id } : {} } }
}
/**
 * Builds the trigger for a newly opened Issue's title and body.
 * The ID is the same as when Issue bodies were stored previously, so already-stored bodies are not ingested again.
 */
export function issueTrigger(issue: Opened, agent: string, scope?: GithubScope): Trigger {
  const body = issue.body ?? '', thread = githubThread(issue.number, scope)
  return { id: key('github-issue', thread.id), source: SOURCE,
    threads: [thread], ...author(issue.user, agent), at: issue.created_at,
    text: `${issue.title}\n\n${body}`,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(issue.number, issue.html_url, scope), url: issue.html_url,
    meta: { number: issue.number, isPr: false, kind: 'issue', ...scope ? { repository: scope.repository } : {} } }
}
/**
 * Builds the trigger for a newly opened PR's title and description.
 * PR and Issue numbers share one sequence in GitHub and never collide, so this reuses `issueTrigger`'s `github-issue` ID format.
 */
export function pullTrigger(pull: Opened, agent: string, scope?: GithubScope): Trigger {
  const trigger = issueTrigger(pull, agent, scope)
  return { ...trigger, meta: { ...trigger.meta, isPr: true, prAuthor: pull.user.login, kind: 'pull' } }
}
/** Builds a trigger for a default-branch CI transition; default-branch CI has no person to reply to, so it has no `channel`. */
export function branchCiTrigger(branch: string, sha: string, revision: number, summary: string, url: string, scope?: GithubScope): Trigger {
  return { id: key('github-ci', qualified(`branch:${branch}`, scope), String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: qualified(`ci:${branch}`, scope) }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, url, meta: { ci: true, branch, sha, revision, ...scope ? { repository: scope.repository } : {} } }
}
export function ciTrigger(pr: { number: number; html_url: string; user: { login: string }; head?: { sha: string } },
  revision: number, summary: string, scope?: GithubScope): Trigger {
  const thread = githubThread(pr.number, scope)
  return { id: key('github-ci', thread.id, String(revision)), source: SOURCE, threads: [thread],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, channel: githubChannel(pr.number, undefined, scope), url: pr.html_url,
    meta: { number: pr.number, isPr: true, prAuthor: pr.user.login, ci: true, revision,
      ...pr.head ? { sha: pr.head.sha } : {}, ...scope ? { repository: scope.repository } : {} } }
}

/** Re-read the Source's latest head just before delivery, even for single-repository tickets without a plan. */
export function currentPullCi(ticket: Ticket, trigger: Trigger | undefined, threads?: { get(key: string): Thread | undefined }): boolean {
  if (trigger?.source !== SOURCE || trigger.meta.ci !== true || trigger.meta.branch !== undefined) return true
  const thread = threadKey(trigger.threads[0]!)
  const latest = threads?.get(thread)
  const item = ticket.acceptance?.items.find(entry => entry.pull?.thread === thread)
  const { sha, repository } = trigger.meta
  // A legacy CI without a commit or an Assignment remains history, not a reason to wake today's Worker.
  return !!trigger.assignmentIds && targetsAssignment(ticket, trigger)
    && typeof sha === 'string' && !!sha && latest?.meta.headSha === sha && typeof repository === 'string' && latest.meta.repository === repository
    && latest.subscriptions.includes(ticket.id) && !ticket.follows?.some(follow => follow.thread === thread && follow.closed)
    && (!item || (item.status !== 'replaced' && item.pull?.state === 'open' && item.pull.sha === sha))
}
