import { threadKey, type ChannelRef, type Ticket, type Trigger, type TriggerDisposition } from '../core/index.ts'
import { allowedSender, listedBot, type Settings } from '../policy.ts'
import { githubThreadTarget } from './github-channel.ts'
import { githubRepositoryScope, githubThread, reviewConfirmation } from './github-trigger.ts'
import type { SourceContext } from './host.ts'

/** An isolated conversation still fences both manual operations in source and intake order. */
export function afterReviewConflict(ticket: Ticket, input: Trigger): boolean {
  const review = ticket.review
  if (!review?.conflictAt) return true
  return input.at > review.conflictAt && ticket.inputs.findIndex(i => i.kind === 'trigger' && i.triggerId === input.id) >= (review.confirmationFloor ?? 0)
}

/** Recheck the pinned PR against the current repository mapping; a release may outlive its PR. */
export function reviewTarget(github: Pick<SourceContext, 'deployment' | 'threads'>, ticket: Ticket, operation: 'merge' | 'deploy') {
  const review = ticket.review, scope = review && githubRepositoryScope(github.deployment, review.repository)
  if (!review || review.invalidated || !scope) return
  const key = threadKey(githubThread(review.number, scope)), thread = github.threads.get(key)
  if (!thread || !ticket.follows?.some(f => f.thread === key && !f.own && (operation === 'deploy' || !f.closed))) return
  const target = githubThreadTarget(key, github.deployment, thread)
  if (target?.number === review.number && target.repository === scope.repository) return scope.repository
}

/** Parsed syntax is a request, never proof of authority. An empty deploy target needs resolution by policy. */
export interface ReviewIntent {
  qualified: boolean
  merge: boolean
  deploy?: string
  revoke?: 'merge' | 'deploy' | 'both'
}

/** With no PR reference this only applies when the original conversation identifies a single PR. */
export function parseReviewRevocation(text: string): ReviewIntent | undefined {
  const action = /^(?:撤销|取消|不要|不)(合并(?:确认)?|部署(?:授权)?|合并和部署)$/.exec(text.trim())?.[1]
  if (!action) return
  return { qualified: false, merge: false, revoke: action === '合并和部署' ? 'both' : action.startsWith('合并') ? 'merge' : 'deploy' }
}

/** Match the entire reply around exactly one PR reference; do not search prose for consent. */
export function parseReviewIntent(text: string, number: number, repository: string): ReviewIntent | undefined {
  const ref = /^([^#]*)#([0-9]+)([^#]*)$/.exec(text.trim())
  if (!ref || ref[2] !== String(number)) return
  const qualified = ref[1]!.toLowerCase().endsWith(repository.toLowerCase())
  const before = (qualified ? ref[1]!.slice(0, -repository.length) : ref[1]!).trim(), after = ref[3]!.trim()
  const withdrawal = (!before || !after) && parseReviewRevocation(before || after)
  if (withdrawal) return { ...withdrawal, qualified }
  const merge = /^(?:确认合并|confirm merge)$/i.test(before)
  let clause: string
  if (merge) {
    if (!after) return { qualified, merge }
    if (/^[，,；;]\s*不部署$/.test(after)) return { qualified, merge, revoke: 'deploy' }
    const joined = /^(?:并|and\s+|[，,；;]\s*(?:合并后)?)(.+)$/i.exec(after)
    if (!joined) return
    clause = joined[1]!.trim()
  } else if (!before) {
    clause = after.replace(/^(?:我自己合并[，,；;]\s*)?合并后/, '').trim()
  } else if (before === '部署' || /^deploy$/i.test(before)) {
    clause = `${before} ${after}`.trim()
  } else return
  if (/^(?:部署|deploy)$/i.test(clause)) return { qualified, merge, deploy: '' }
  // Keep target syntax bounded: an identifier or a single Chinese environment name, not a trailing question or condition.
  const deploy = /^(?:部署\s*到\s*|deploy\s+to\s+)([\p{Script=Han}\w.-]{1,64})$/iu.exec(clause)?.[1]
  if (!deploy || /[或与和]|环境.+/.test(deploy)) return
  if (/^[a-z0-9](?:[\w.-]*[a-z0-9])?$/i.test(deploy) || deploy.endsWith('环境')) return { qualified, merge, deploy }
}

/** Only replyLocal may supply a routing header. Never strip text from a human message. */
export function reviewReplyText(reply: Trigger, ticketId: string): string | undefined {
  if (reply.meta.targetTicket === undefined) return reply.text
  const prefix = `For ticket ${ticketId}:\n\n`
  if (reply.source === 'local' && reply.meta.targetTicket === ticketId && reply.text.startsWith(prefix)) return reply.text.slice(prefix.length)
}

interface ReviewRecords {
  tickets: { reviews(number: number): Ticket[]; list(): Ticket[] }
  triggers: { get(id: string): Trigger | undefined; disposition(id: string): TriggerDisposition | undefined }
  receipts: { get(id: string): { ticketId?: string; channel: ChannelRef; status: string; sentAt?: string } | undefined }
  settings(): Settings
}

/** Newest ticket first, including ended reviews. Closing one cannot reactivate old consent. */
export function conversationReviews(store: Pick<ReviewRecords, 'tickets' | 'triggers'>, origin: Trigger, number?: number): Ticket[] {
  const tickets = number === undefined ? store.tickets.list() : store.tickets.reviews(number)
  return tickets.filter(other => {
    if (!other.review?.published) return false
    const source = store.triggers.get(other.origin.triggerId)
    return source?.source === origin.source && source.actor.id === origin.actor.id && (origin.source === 'local'
      ? source.meta.dispatcher === origin.meta.dispatcher : threadKey(source.threads[0]!) === threadKey(origin.threads[0]!))
  })
}

/** Common proof for independent permissions. The caller checks the operation's own lifecycle and revocations. */
export function reviewReplyError(store: ReviewRecords, ticket: Ticket, reply: Trigger, intent: ReviewIntent) {
  const review = ticket.review, origin = store.triggers.get(ticket.origin.triggerId)
  if (!review?.published || !origin?.human || !origin.channel || !['local', 'feishu'].includes(origin.source)) return { code: 'no_report', message: 'Missing original review report' } as const
  const settings = store.settings(), input = store.triggers.disposition(reply.id)
  if (!input || input.filtered || !reply.human || reply.source !== origin.source || reply.actor.source !== origin.source
    || reply.actor.id !== origin.actor.id || !allowedSender(settings, reply.actor) || listedBot(settings, reply.actor)) return { code: 'wrong_requester', message: 'Ineligible sender or wrong requester' } as const
  if (threadKey(reply.threads[0]!) !== threadKey(origin.threads[0]!) || reply.channel?.thread !== origin.channel.thread) return { code: 'wrong_channel', message: 'Wrong review thread' } as const
  const receipt = store.receipts.get(review.published.receipt)
  if (receipt?.ticketId !== ticket.id || receipt.channel.thread !== origin.channel.thread || receipt.status !== 'sent' || !receipt.sentAt
    || !(Date.parse(reply.at) > Date.parse(receipt.sentAt)) || input.at < receipt.sentAt) return { code: 'premature', message: 'Missing report delivery or premature reply' } as const
  if (origin.source === 'local' && (!origin.meta.dispatcher || reply.meta.dispatcher !== origin.meta.dispatcher
    || receipt.channel.address.session !== origin.meta.dispatcher || reply.channel.address.session !== origin.meta.dispatcher
    || reply.meta.reviewReceipt !== review.published.receipt)) return { code: 'no_receipt', message: 'Missing Dispatcher proof for this report' } as const
  const text = reviewReplyText(reply, ticket.id) ?? ''
  const numbered = parseReviewIntent(text, review.number, review.repository)
  const parsed = numbered ?? parseReviewRevocation(text)
  if (!parsed || parsed.qualified !== intent.qualified || parsed.merge !== intent.merge || parsed.deploy !== intent.deploy
    || parsed.revoke !== intent.revoke) return { code: 'invalid_reply', message: 'Reply does not address this review' } as const
  const candidates = conversationReviews(store, origin, numbered ? review.number : undefined)
    .filter(other => !intent.qualified || other.review?.repository === review.repository)
  if (candidates.some(other => other.review?.repository !== review.repository || other.review.number !== review.number)) {
    return { code: 'ambiguous', message: `Ambiguous confirmation; name the repository and PR: ${reviewConfirmation(review.number, review.repository).zh}` } as const
  }
  if (candidates[0]?.id !== ticket.id) return { code: 'superseded', message: 'Superseded review report' } as const
}
