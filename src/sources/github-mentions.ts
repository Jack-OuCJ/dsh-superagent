/** Repository-scoped GitHub mention inbox. These records never enter the Trigger, Ticket, or reply pipeline. */
import { z } from 'zod'
import { key } from '../core/index.ts'
import { GithubRepositorySchema } from '../deployment.ts'
import { CliError, validItems, type Commands } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { CommentSchema, githubAddress, githubPage, mentions, UserSchema } from './github-trigger.ts'
import type { SourceContext } from './host.ts'
import { cursorAt } from './poll.ts'

export const MentionRepositoriesSchema = z.array(z.strictObject({ repository: GithubRepositorySchema })).max(20).default([])
const Notification = z.looseObject({
  reason: z.literal('mention'), repository: z.looseObject({ full_name: z.string() }),
  subject: z.looseObject({ type: z.enum(['Issue', 'PullRequest']), url: z.string() }),
})
const Topic = z.looseObject({ number: z.number(), title: z.string(), body: z.string().nullish(), user: UserSchema,
  created_at: z.string(), updated_at: z.string().nullish(), html_url: z.string() })
const ANCHOR = { conversation: 'issuecomment-', inline: 'discussion_r', review: 'pullrequestreview-' }
type Kind = 'body' | keyof typeof ANCHOR
export interface GithubMention {
  id: string; repository: string; number: number; isPr: boolean; kind: Kind; author: string; title: string; text: string; url: string; at: string
}
export interface MentionInbox { since: string; interval: number; items: GithubMention[] }
interface MentionConfig { repository: string; mentionRepositories: { repository: string }[] }
/** Adding a repository turns on the read-only inbox for the primary and all listed repositories. */
export function mentionRepositories(config: MentionConfig, primary = config.repository): string[] {
  if (!config.mentionRepositories.length) return []
  return [...new Set([primary, ...config.mentionRepositories.map(row => row.repository)].filter(Boolean).map(repo => repo.toLowerCase()))]
}
export const newestMention = (a: GithubMention, b: GithubMention) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id)
const RETAIN = 100

type Reads = ReturnType<Commands['mentionReads']>
async function notified(read: Reads, repository: string, since: string) {
  const path = `notifications?all=true&per_page=50&since=${encodeURIComponent(since)}`
  const raw = await read.included(path)
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  const headers = raw.slice(0, split)
  const interval = Math.max(60, Number(/^x-poll-interval:\s*(\d+)/im.exec(headers)?.[1]) || 60)
  const list = /rel="next"/.test(headers)
    ? await read.pages(Notification, path)
    : validItems(Notification, z.array(z.unknown()).parse(JSON.parse(raw.slice(split).trim())))
  const refs = new Map<number, boolean>()
  for (const item of list) {
    if (!sameName(repository, item.repository.full_name)) continue
    const address = githubAddress(item.subject.url, repository)
    if (!address || address.pr !== (item.subject.type === 'PullRequest') || !Number.isSafeInteger(address.number) || address.number < 1) continue
    refs.set(address.number, address.pr)
  }
  return { refs, interval }
}

async function readTopic(read: Reads, repository: string, number: number, isPr: boolean, since: string, login: string,
  save: (item: GithubMention) => void, active: () => boolean): Promise<void> {
  const page = githubPage(repository, number, isPr)
  const topic = await read.one(Topic, `${isPr ? 'pulls' : 'issues'}/${number}`)
  const address = githubAddress(topic.html_url, repository)
  if (topic.number !== number || address?.number !== number || address.pr !== isPr) return
  const add = (item: { body?: string | null | undefined; user: { login: string } }, kind: Kind, id: number, at: string) => {
    if (!active() || !Number.isFinite(Date.parse(at)) || Date.parse(at) < Date.parse(since)
      || sameName(item.user.login, login) || !mentions(item.body ?? '', login)) return
    // A topic's updated_at also changes when someone comments; do not give unchanged text a new ID.
    const body = item.body ?? '', time = new Date(at).toISOString()
    const stamp = kind === 'body' ? key(body) : time
    const url = kind === 'body' ? page : `${page}#${ANCHOR[kind]}${id}`
    save({ id: key('github-mention', repository, String(number), kind, String(id), stamp), repository, number, isPr, kind,
      author: item.user.login, title: topic.title, text: body.slice(0, 1_000), url, at: time })
  }
  add(topic, 'body', number, topic.updated_at ?? topic.created_at)
  const query = `?per_page=100&since=${encodeURIComponent(since)}`
  const paths = { conversation: `issues/${number}/comments${query}`, inline: `pulls/${number}/comments${query}`, review: `pulls/${number}/reviews?per_page=100` }
  for (const kind of isPr ? ['conversation', 'inline', 'review'] as const : ['conversation'] as const) {
    if (!active()) return
    for (const comment of await read.pages(CommentSchema, paths[kind])) {
      add(comment, kind, comment.id, comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? '')
    }
  }
}

/** Poll all repositories concurrently with separate durable cursors. Failed reads replay only their repository. */
export async function pollMentionInboxes(ctx: Pick<SourceContext, 'commands' | 'deployment' | 'state'>, repositories: string[],
  started: string, active: (repository: string) => boolean, signal?: AbortSignal) {
  return Promise.all(repositories.map(async repository => {
    const name = KV.github.mentionInbox(repository)
    const previous = ctx.state.get(name)
    const stored = previous ?? { since: cursorAt(started), interval: 60, items: [] }
    const running = () => !signal?.aborted && active(repository)
    if (!running()) return { interval: stored.interval, failures: [], count: 0 }
    // Persist the first baseline before going to GitHub, so a first-poll outage cannot skip the beginning.
    if (!previous) ctx.state.set(name, stored)
    const items = new Map(stored.items.map(item => [item.id, item]))
    const failures: string[] = []
    let interval = stored.interval
    try {
      const read = ctx.commands.withSignal(signal).mentionReads(repository)
      const listed = await notified(read, repository, stored.since)
      interval = listed.interval
      for (const [number, isPr] of listed.refs) {
        if (!running()) break
        try {
          await readTopic(read, repository, number, isPr, stored.since, ctx.deployment.github.login,
            item => { if (!items.has(item.id)) items.set(item.id, item) }, running)
        } catch (error) {
          if (!(error instanceof CliError && error.code === 410)) failures.push(`${repository}#${number}: ${String(error)}`)
        }
      }
    } catch (error) { failures.push(`${repository}: ${String(error)}`) }
    const count = items.size - stored.items.length
    // The settings transaction may have removed and re-added this repository while a read was in flight.
    if (running() && ctx.state.get(name)?.since === stored.since) ctx.state.set(name, { interval, since: failures.length ? stored.since : [stored.since, cursorAt(started)].sort().at(-1)!,
      items: [...items.values()].sort(newestMention).slice(0, RETAIN) })
    return { interval, failures, count }
  }))
}
