/** Source message link resolution and candidate card assembly for the main Session. */
import { threadKey, type Candidate, type Ticket, type Trigger } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { githubLocation, githubRepositoryScope, githubThread, githubTriggerRepository, isPrimaryGithubThread,
  matchesGithubRepository, recordedRepository, type GithubRepositories } from '../sources/github-trigger.ts'
import type { Commands } from '../infra/commands.ts'
import { readFeishuLink } from '../sources/feishu-read.ts'
import { feishuRef, feishuSettings } from '../sources/feishu.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { triggerMessage } from '../executor/dsh.ts'
import { relatedTickets, ticketCard, triggerCard } from './cards.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'

export interface LinkHost {
  readonly store: Pick<Store, 'settings' | 'triggers' | 'threads' | 'tickets'>
  readonly links: TextCache
  readonly commands: Commands
  readonly sources: SourceRegistry
  readonly lifetime: AbortSignal
  githubNames?(): GithubRepositories | undefined
}

/** Resolves and caches a trigger's external message URL, falling back to a readable resource path when lookup fails. */
export async function sourceLink(host: LinkHost, trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }> {
  if (trigger.url) return { source_url: trigger.url }
  const ref = feishuRef(trigger)
  if (!ref) return {}
  const cacheKey = `${ref.chatId}:${ref.messageId}`
  const cached = host.links.get(cacheKey)
  if (cached) return { source_url: cached }
  let url: string
  try {
    const timeout = AbortSignal.timeout(feishuSettings(host.sources).linkTimeoutMs)
    url = await readFeishuLink(host.commands.withSignal(AbortSignal.any([signal ?? host.lifetime, timeout])), ref)
  } catch {
    host.lifetime.throwIfAborted()
    signal?.throwIfAborted()
    // Optional link enrichment may fail independently of the retained source message.
    return { source_url_read: `feishu/${trigger.id}/message` }
  }
  host.links.set(cacheKey, url)
  return { source_url: url }
}

export function repliedTo({ store, sources }: { store: Pick<Store, 'triggers'>; sources: Pick<SourceRegistry, 'repliesTo'> },
  trigger: Trigger): Trigger | undefined {
  const parent = sources.repliesTo(trigger)
  return parent === undefined ? undefined : store.triggers.get(parent)
}
/** Resolve explicit GitHub references without falling back to a same-number Thread in an unrelated repository. */
export function findReferences({ store, sources }: Pick<LinkHost, 'store' | 'sources'>, value: string,
  repository?: string, primary?: GithubRepositories) {
  const named = sources.find(value)
  const slug = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(value)
  // PR subpages and URLs at the end of a sentence still reference the conversation, not an API reply address.
  const page = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(?=$|[/?#.,;!])/i.exec(value)
  const match = slug ?? page
  const location = githubLocation(value) ?? (match && { repository: match[1]!, number: Number(match[2]) })
  const defaultRepo = repository ?? primary?.repository
  if (!location && !defaultRepo) return named
  const ref = location || (/^#?\d+$/.test(value) && { repository: defaultRepo!, number: Number(value.replace(/^#/, '')) })
  if (!ref || !Number.isSafeInteger(ref.number) || ref.number < 1) return named
  const exact = threadKey(githubThread(ref.number, ref))
  const bare = threadKey(githubThread(ref.number))
  const legacy = store.threads.get(bare)
  const configured = store.settings().sources.github?.config.repository
  const owner = (legacy && recordedRepository(legacy.meta)) ?? primary?.repository ?? (typeof configured === 'string' ? configured : undefined)
  const matches = legacy?.meta.repository === null
    ? primary && isPrimaryGithubThread(legacy.meta, primary) && matchesGithubRepository(ref.repository, primary)
    : owner && (sameName(owner, ref.repository)
      || (primary && matchesGithubRepository(owner, primary) && matchesGithubRepository(ref.repository, primary)))
  const current = primary && githubRepositoryScope(primary, ref.repository)
  const canonical = current && !current.legacyKeys ? threadKey(githubThread(ref.number, current)) : undefined
  return { terms: named.terms, threads: store.threads.get(exact) ? [exact]
    : canonical && store.threads.get(canonical) ? [canonical] : matches ? [bare] : [] }
}
/** Finds tickets subscribed to threads referenced in `trigger.text` (such as `#12` or URLs) that are not already in `known`. */
function referencedTickets(host: LinkHost, trigger: Trigger, known: readonly Ticket[]): Ticket[] {
  const repository = githubTriggerRepository(trigger)
  const primary = host.githubNames?.()
  const threads = (trigger.text.match(/https?:\/\/[^\s)>\]]+|[\w.-]+\/[\w.-]+#\d+|#\d+/g) ?? [])
    .flatMap(reference => findReferences(host, reference, repository, primary).threads)
  const ids = new Set(threads.flatMap(thread => host.store.threads.get(thread)?.subscriptions ?? []))
  // A review tracks the PR's lifecycle without subscribing to development comments.
  if (threads.length) for (const ticket of host.store.tickets.open()) {
    if (ticket.review && ticket.follows?.some(follow => threads.includes(follow.thread))) ids.add(ticket.id)
  }
  for (const ticket of known) ids.delete(ticket.id)
  return [...ids].flatMap(id => host.store.tickets.get(id) ?? []).slice(0, 4)
}
/** Builds the main Session's candidate card with routing metadata, handback history, and related or referenced tickets. */
export async function candidateCard(host: LinkHost, candidate: Candidate) {
  const primary = candidate.triggers.at(-1)!
  const settings = host.store.settings()
  const delivered = host.store.triggers.disposition(primary.id)?.fanout ?? []
  const referenced = referencedTickets(host, primary, candidate.tickets)
  // Triggers that a worker Session handed back as outside its ticket's scope, with the worker's reason.
  const handedBack = candidate.triggers.flatMap(trigger => (host.store.triggers.disposition(trigger.id)?.handbacks ?? [])
    .map(item => ({ trigger_id: trigger.id, ticket_id: item.ticketId, reason: item.reason })))
  // Format the primary trigger like a worker input (including the message it replies to) and summarize earlier batch triggers as cards.
  const others = candidate.triggers.filter(trigger => trigger.id !== primary.id)
  return { ...triggerMessage(primary, await sourceLink(host, primary), undefined, repliedTo(host, primary)), strength: candidate.strength,
    mode: settings.eval.mode, ...others.length ? { batch: others.map(trigger => triggerCard(trigger)) } : {},
    ...handedBack.length ? { handed_back: handedBack } : {}, ...relatedTickets(candidate.tickets),
    ...(delivered.length ? { delivered_to: delivered } : {}), ...(referenced.length ? { referenced_tickets: referenced.map(ticketCard) } : {}),
    next_action: candidate.strength === 'explicit' ? 'Route it with orchestrator_route as dispatch says: accept, attach, stop or ignore.'
      : 'Ignore it with orchestrator_route if the card shows it touches no enabled rule; else assess it with orchestrator_eval, orchestrator_eval_read, then orchestrator_eval_decide.' }
}
