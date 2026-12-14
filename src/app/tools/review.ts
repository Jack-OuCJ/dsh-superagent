/** Independent review reports and the review Worker's only merge path. */
import { z } from 'zod'
import { followupOwners, liveTicket, threadKey, UserError, type Ticket, type Trigger } from '../../core/index.ts'
import { checkedImText } from '../../infra/text.ts'
import { allowedSender, listedBot } from '../../policy.ts'
import { ticketScopeOf, type Pull } from '../../sources/github-pull.ts'
import { githubRepositoryScope, reviewConfirmation } from '../../sources/github-trigger.ts'
import type { ExecutorToolsHost } from './executor.ts'
import { tool } from './tool.ts'

const Sha = z.string().regex(/^[0-9a-f]{40}$/)
export const ReviewSchema = z.object({
  head_sha: Sha,
  report: z.string().trim().min(1).max(2000).describe('Decision summary for the requester: score, danger, gates, findings and recommendation. Leave room for the SHA and confirmation instruction.'),
}).strict()
const refusal = (reason: string) => new UserError('notAdmissible', { reason })
const changed = (previous: string, current: string) => refusal(`PR updated (${previous} → ${current}). Score invalid; re-review required. PR 已更新，原评分作废，需重新审查。`)

/** Queue only the decision summary as a result, in the same transaction as the complete internal report. */
export function publishReview(host: ExecutorToolsHost, ticket: Ticket, pull: Pull | undefined, input: z.infer<typeof ReviewSchema>) {
  const review = ticket.review
  const origin = host.github.triggers.get(ticket.origin.triggerId)
  if (!review || !origin?.channel || !['local', 'feishu'].includes(origin.source) || pull?.number !== review.number
    || pull.state !== 'open' || pull.merged || pull.draft || !liveTicket(ticket)) throw refusal('Review requires its open, non-draft PR and original channel')
  if (input.head_sha !== pull.head.sha) throw changed(input.head_sha, pull.head.sha)
  const ambiguous = conversationReviews(host, origin, review.number).some(other => other.review?.repository !== review.repository)
  const confirm = reviewConfirmation(review.number, ambiguous ? review.repository : '')
  const instruction = /\p{Script=Han}/u.test(origin.text) ? `仅对该提交有效。如同意，请回复「${confirm.zh}」。`
    : `Valid only for this commit. To approve, reply “${confirm.en}”.`
  const text = checkedImText(`${review.repository}#${review.number} · \`${input.head_sha}\`\n\n${input.report}\n\n${instruction}`)
  const reply = host.engine.reply({ purpose: 'result', ticketId: ticket.id, text })
  host.engine.recordReview(ticket.id, { sha: input.head_sha, receipt: reply.id })
  return { reported: true, notification: 'source', status: reply.status }
}

/** Retain closed reports: a withdrawal or close must never make old consent usable. */
function conversationReviews(host: ExecutorToolsHost, origin: Trigger, number: number) {
  return host.store.tickets.reviews(number).filter(other => {
    if (!other.review?.published) return false
    const source = host.github.triggers.get(other.origin.triggerId)
    return source?.source === origin.source && source.actor.id === origin.actor.id && (origin.source === 'local'
      ? source.meta.dispatcher === origin.meta.dispatcher : threadKey(source.threads[0]!) === threadKey(origin.threads[0]!))
  })
}

/** On a shared topic a new review supersedes the previous one, never a different repository's same-number PR. */
function addressesReview(host: ExecutorToolsHost, ticket: Ticket, origin: Trigger, reply: Trigger) {
  const review = ticket.review!
  const text = reply.meta.targetTicket === ticket.id ? reply.text.slice(`For ticket ${ticket.id}:\n\n`.length) : reply.text
  const matches = (repo?: string) => Object.values(reviewConfirmation(review.number, repo))
    .some(value => value.toLowerCase() === text.trim().toLowerCase())
  const qualified = matches(review.repository)
  if (!qualified && !matches()) return false
  const local = origin.source === 'local'
  if (local && (reply.meta.dispatcher !== origin.meta.dispatcher || reply.meta.reviewReceipt !== review.published?.receipt)) return false
  const candidates = conversationReviews(host, origin, review.number).filter(other => !qualified || other.review?.repository === review.repository)
  if (candidates.some(other => other.review?.repository !== review.repository)) {
    throw refusal(`Ambiguous confirmation; request a fresh reply naming the repository: ${reviewConfirmation(review.number, review.repository).zh}`)
  }
  return candidates[0]?.id === ticket.id
}

/** Require both input order and source time: a late backfill cannot undo a later withdrawal. */
function confirmed(host: ExecutorToolsHost, id: string, triggerId: string) {
  const ticket = host.store.tickets.get(id), review = ticket?.review, published = review?.published
  const repository = review && githubRepositoryScope(host.github.deployment, review.repository)?.repository
  if (!ticket || !review || !published || published.invalidated || !repository || !liveTicket(ticket) || ticket.mandate.strength !== 'explicit'
    || !ticket.follows?.some(follow => !follow.own && !follow.closed)
    || ticketScopeOf(host.github, ticket)?.repository !== repository) throw refusal('No active independent review')
  const origin = host.github.triggers.get(ticket.origin.triggerId), trigger = host.github.triggers.get(triggerId)
  const receipt = host.store.receipts.get(published.receipt), settings = host.store.settings()
  const inputs = ticket.inputs.flatMap(item => item.kind === 'trigger' && item.human && !item.context ? [item.triggerId] : [])
  if (!origin || !trigger?.human || trigger.source !== origin.source || trigger.actor.id !== origin.actor.id
    || threadKey(trigger.threads[0]!) !== threadKey(origin.threads[0]!) || !followupOwners(trigger, host.store).includes(id)
    || receipt?.status !== 'sent' || !receipt.sentAt || !(Date.parse(trigger.at) > Date.parse(receipt.sentAt))
    || inputs.at(-1) !== triggerId || published.consumed === triggerId || published.merged
    || inputs.some(other => other !== triggerId && (host.github.triggers.get(other)?.at ?? '') >= trigger.at)
    || settings.paused || !allowedSender(settings, trigger.actor) || listedBot(settings, trigger.actor)
    || !addressesReview(host, ticket, origin, trigger)) {
    throw refusal('Need fresh explicit merge confirmation from the requester in the original review thread')
  }
  return { repository, number: review.number, ...published }
}

const Head = z.object({ headRefOid: Sha, state: z.string(), isDraft: z.boolean(), mergeStateStatus: z.string(),
  statusCheckRollup: z.array(z.unknown()), mergeCommit: z.object({ oid: Sha }).nullish() })

export const reviewMergeTool = (host: ExecutorToolsHost, id: string) => tool({
  name: 'orchestrator_review_merge',
  description: 'Independent review only. Verify original request, repository allowlist and full diff with pr-review, without reading development sessions or posting on GitHub. Publish with orchestrator_report ready, pr_number and review; the host delivers only the scored decision report and SHA to the original thread. Wait for the requester’s explicit confirmation; scores never authorize merging. This tool checks the reply, head and CI before squash. On refusal report why via human_action. Record the verified merge commit with ready without review; only the host sends the terminal notice.',
  schema: z.object({ trigger_id: z.string().min(1).describe('The human confirmation reply, not the review request.') }).strict(),
  execute: async ({ trigger_id }, signal) => {
    const { repository, number, sha, receipt } = confirmed(host, id, trigger_id)
    const commands = host.github.commands.forRepository(repository).withSignal(signal)
    const target = [String(number), '--repo', repository]
    const read = async () => Head.parse(await commands.gh(['pr', 'view', ...target, '--json', Object.keys(Head.shape).join(',')]))
    const checkHead = (head: string) => {
      if (head === sha) return
      host.engine.recordReview(id, { receipt, invalidated: true })
      throw changed(sha, head)
    }
    const pr = await read()
    checkHead(pr.headRefOid)
    if (pr.state !== 'OPEN' || pr.isDraft || pr.mergeStateStatus !== 'CLEAN') throw refusal('PR is not open, ready and clean')
    if (pr.statusCheckRollup.length) await commands.run(commands.deployment.github.cli, ['pr', 'checks', ...target])
    host.store.atomic(() => {
      const current = confirmed(host, id, trigger_id)
      if (current.repository !== repository || current.receipt !== receipt) throw refusal('Review changed during preflight')
      host.engine.recordReview(id, { receipt, consumed: trigger_id })
    })
    try {
      await commands.run(commands.deployment.github.cli, ['pr', 'merge', ...target, '--squash', '--match-head-commit', sha])
    } catch (error) {
      const latest = await read().catch(() => undefined)
      if (latest) checkHead(latest.headRefOid)
      throw error
    }
    const result = await read()
    checkHead(result.headRefOid)
    if (result.state !== 'MERGED' || !result.mergeCommit) throw refusal('Merge not verified; check GitHub before taking further action')
    host.engine.recordReview(id, { receipt, merged: result.mergeCommit.oid })
    return { merged: true, head_sha: sha, merge_commit: result.mergeCommit.oid }
  },
})
