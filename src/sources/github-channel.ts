/** GitHub outbound channel: posts issue/PR comments and review thread replies under the agent account. */
import { z } from 'zod'
import { threadKey, type ChannelRef, type OutboundMessage, type Thread } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { githubAddress, githubLocation, githubPage, githubRepositoryScope, githubThreadAddress, SOURCE } from './github-trigger.ts'

type RepositoryNames = Parameters<typeof githubRepositoryScope>[0]
interface GithubTarget { repository: string; number?: number; branch?: string }

export function githubNumber(value: unknown): number | undefined {
  const number = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)) ? Number(value) : NaN
  return Number.isSafeInteger(number) && number > 0 ? number : undefined
}
const sameRepository = (names: RepositoryNames, repository: string, declared: unknown): boolean =>
  typeof declared === 'string' && !!declared && githubRepositoryScope(names, declared)?.repository === repository

/** A retained URL may corroborate a Thread's identity, but does not grant access to any repository. */
export function githubUrlMatches(names: RepositoryNames, target: GithubTarget, url: unknown, isPr?: unknown): boolean {
  const location = githubLocation(url)
  if (location) return location.number === target.number && sameRepository(names, target.repository, location.repository)
    && (typeof isPr !== 'boolean' || location.pr === isPr)
    && (typeof url !== 'string' || !/#discussion_r/i.test(url) || (location.pr && githubNumber(location.discussion) !== undefined))
  if (typeof url !== 'string' || !/^https?:\/\/(?:api\.)?github\.com(?:[/:?#]|$)/i.test(url)) return true
  // A branch-CI Trigger has no issue/PR number; its commit link still has a repository.
  const commit = target.branch && /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/commit\/[0-9a-f]+\/?$/i.exec(url)
  return !!commit && sameRepository(names, target.repository, commit[1])
}

export function githubRecordMatches(names: RepositoryNames, target: GithubTarget, meta: Record<string, unknown>): boolean {
  const { repository, repositoryCandidates, number, branch, url, isPr } = meta
  if (repository === null) {
    // Only GitHub-verified aliases of the same configured repository can resolve a historical name conflict.
    if (!Array.isArray(repositoryCandidates) || !repositoryCandidates.length
      || repositoryCandidates.some(candidate => !sameRepository(names, target.repository, candidate))) return false
  } else if (repository !== undefined && !sameRepository(names, target.repository, repository)) return false
  return (number === undefined || (target.number !== undefined && githubNumber(number) === target.number))
    && (branch === undefined || branch === target.branch) && githubUrlMatches(names, target, url, isPr)
}

/** Resolve a persisted Thread key before checking any repository claims attached to it. Bare keys are primary only. */
export function githubThreadTarget(key: string, names: RepositoryNames, thread?: Thread): GithubTarget | undefined {
  const issue = githubThreadAddress(key)
  const ci = issue ? null : /^github:(?:([\w.-]+\/[\w.-]+):)?ci:(.+)$/.exec(key)
  if (!issue && !ci) return undefined
  const scope = githubRepositoryScope(names, issue?.repository ?? ci?.[1])
  if (!scope) return undefined
  // Use the persisted namespace of a verified rename. Other aliases may corroborate URLs but cannot create new Threads.
  const namespace = scope.legacyKeys ? '' : `${(scope.keyRepository ?? scope.repository).toLowerCase()}:`
  if (key !== `${SOURCE}:${namespace}${issue ? issue.number : `ci:${ci![2]}`}`) return undefined
  const target: GithubTarget = { repository: scope.repository, ...issue ? { number: issue.number } : { branch: ci![2]! } }
  if (thread && (thread.key !== key || threadKey(thread.ref) !== key || !githubRecordMatches(names, target, thread.meta))) return undefined
  return target
}

/** Validate the outbound address against its configured Thread, including old primary-repository URLs and aliases. */
export function githubChannelRepository(channel: ChannelRef, names: RepositoryNames, thread?: Thread): string | undefined {
  const number = githubNumber(channel.address.number)
  if (channel.source !== SOURCE || number === undefined) return undefined
  const target = githubThreadTarget(channel.thread, names, thread)
  if (!target || target.number !== number || !githubRecordMatches(names, target, channel.address)) return undefined
  return target.repository
}

const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), in_reply_to_id: z.number().nullish(), user: z.looseObject({ login: z.string() }).nullish(),
  pull_request_url: z.string().nullish(), html_url: z.string().nullish(),
})
/** True when an issue is permanently deleted (410) or locked (403); 404 is retried because it can indicate temporary permission loss on a private repo. */
const gone = (error: unknown): boolean => error instanceof CliError
  && (error.code === 410 || (error.code === 403 && /locked/i.test(error.message)))
const missing = (error: unknown): boolean => error instanceof CliError && (error.code === 404 || error.code === 410)
/** Posts a comment or review-thread reply with an embedded HTML marker so retries do not create duplicate comments. */
export async function sendGithub(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { deployment } = host.commands
  const number = githubNumber(message.channel.address.number)
  const repository = githubChannelRepository(message.channel, deployment)
  if (!repository || number === undefined) return 'gone'
  const commands = host.commands.forRepository(repository)
  const { github } = deployment
  try {
    // Retained trigger URLs also route replies queued before thread-aware delivery, including verified aliases.
    const address = githubLocation(message.channel.address.url)
    let rootId: number | undefined
    if (address?.pr && address.discussion) {
      // Fall back to a top-level PR comment if the target inline review comment was deleted.
      const source = await commands.api(CommentSchema, `pulls/comments/${address.discussion}`)
        .catch((error: unknown) => { if (missing(error)) return undefined; throw error })
      // A discussion ID on another PR in the same repository must not be used with this PR number.
      if (source && (source.id !== address.discussion || [source.pull_request_url, source.html_url]
        .some(url => !githubUrlMatches(deployment, { number, repository }, url, true)))) return 'gone'
      rootId = source ? githubNumber(source.in_reply_to_id ?? source.id) : undefined
      if (source && rootId === undefined) return 'gone'
    }
    const path = rootId === undefined ? `issues/${number}/comments` : `pulls/${number}/comments`
    const marker = `<!-- dsh-superagent:${message.id} -->`
    const mine = (comment: z.infer<typeof CommentSchema>) => sameName(comment.user?.login ?? '', github.login)
      && (rootId === undefined || comment.in_reply_to_id === rootId) && (comment.body ?? '').includes(marker)
    if ((await commands.pages(CommentSchema, path)).some(mine)) return 'sent'
    const target = rootId === undefined ? path : `${path}/${rootId}/replies`
    await commands.api(z.unknown(), target, '--method', 'POST', '-f', `body=${message.text}\n\n${marker}`)
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}
export function githubLink(address: Record<string, string>, links: ChannelLinks): ChannelLink {
  const number = address.number ?? ''
  const repository = address.repository ?? githubLocation(address.url)?.repository ?? links.repository
  const review = !!repository && !!githubAddress(address.url ?? '', repository)?.discussion
  return { url: address.url ?? (repository ? githubPage(repository, Number(number)) : ''),
    label: review ? { zh: `GitHub #${number} 的 review 讨论`, en: `Review discussion on GitHub #${number}` }
      : { zh: `GitHub #${number}`, en: `GitHub #${number}` } }
}
