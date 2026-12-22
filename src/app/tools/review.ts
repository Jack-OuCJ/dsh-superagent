/** Independent review reports and the review Worker's only merge path. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { followupOwners, liveTicket, UserError, type Ticket } from '../../core/index.ts'
import { checkedImText } from '../../infra/text.ts'
import { afterReviewConflict, conversationReviews, parseReviewIntent, parseReviewRevocation, reviewReplyError, reviewReplyText, reviewTarget } from '../../sources/review-intent.ts'
import { ticketScopeOf, type Pull } from '../../sources/github-pull.ts'
import { reviewConfirmation } from '../../sources/github-trigger.ts'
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
  if (review.invalidated || review.published?.invalidated) throw refusal('Review invalidated; re-review required. 审查已失效，需重新审查。')
  if (input.head_sha !== pull.head.sha) throw changed(input.head_sha, pull.head.sha)
  const ambiguous = conversationReviews(host.store, origin, review.number).some(other => other.review?.repository !== review.repository)
  const confirm = reviewConfirmation(review.number, ambiguous ? review.repository : '')
  const instruction = /\p{Script=Han}/u.test(origin.text) ? `仅对该提交有效。如同意，请回复「${confirm.zh}」。`
    : `Valid only for this commit. To approve, reply “${confirm.en}”.`
  const text = checkedImText(`${review.repository}#${review.number} · \`${input.head_sha}\`\n\n${input.report}\n\n${instruction}`)
  const reply = host.engine.reply({ purpose: 'result', ticketId: ticket.id, text })
  host.engine.recordReview(ticket.id, { sha: input.head_sha, receipt: reply.id })
  return { reported: true, notification: 'source', status: reply.status }
}

type MergeHost = Pick<ExecutorToolsHost, 'engine' | 'store' | 'github'> & {
  release?: Pick<NonNullable<ExecutorToolsHost['release']>, 'beforeMerge' | 'refresh'>
}

/** Require both input order and source time: a late backfill cannot undo a later withdrawal. */
function confirmed(host: MergeHost, id: string, triggerId: string) {
  const ticket = host.store.tickets.get(id), review = ticket?.review, published = review?.published
  const repository = ticket && reviewTarget(host.github, ticket, 'merge')
  if (!ticket || !review || !published || published.invalidated || !repository || !liveTicket(ticket) || ticket.mandate.strength !== 'explicit'
    || ticketScopeOf(host.github, ticket)?.repository !== repository) throw refusal('No active independent review')
  const trigger = host.store.triggers.get(triggerId)
  const intent = trigger && parseReviewIntent(reviewReplyText(trigger, id) ?? '', review.number, review.repository)
  if (!trigger || !intent?.merge) throw refusal('Need explicit merge confirmation in the original review thread')
  const error = reviewReplyError(host.store, ticket, trigger, intent)
  if (error) throw refusal(`Invalid confirmation: ${error.message}`)
  const inputs = ticket.inputs.flatMap(item => item.kind === 'trigger' && item.human && !item.context ? [item.triggerId] : [])
  const index = inputs.indexOf(triggerId)
  if (!afterReviewConflict(ticket, trigger)
    || index < 0 || !followupOwners(trigger, host.store).includes(id) || host.store.settings().paused
    || published.consumed === triggerId || published.merged) throw refusal('Need fresh, unconsumed merge confirmation for this active review')
  for (const [i, input] of inputs.entries()) {
    if (i === index) continue
    const other = host.store.triggers.get(input)
    if (other && i < index && other.at < trigger.at) continue
    // Only an independently authenticated withdrawal of deployment leaves a prior merge instruction in force.
    if (other && i > index && other.at > trigger.at) {
      const text = reviewReplyText(other, id) ?? ''
      const withdrawal = parseReviewIntent(text, review.number, review.repository) ?? parseReviewRevocation(text)
      if (withdrawal?.revoke === 'deploy' && !withdrawal.merge && !reviewReplyError(host.store, ticket, other, withdrawal)) continue
    }
    throw refusal('Conflicting or newer input; request fresh merge confirmation')
  }
  if (intent.deploy !== undefined && !host.release) throw refusal('Cannot verify deployment authorization storage')
  return { repository, number: review.number, ...published }
}

const Head = z.object({ headRefOid: Sha, state: z.string(), isDraft: z.boolean(), mergeStateStatus: z.string(),
  statusCheckRollup: z.array(z.unknown()), mergeCommit: z.object({ oid: Sha }).nullish() })

export const reviewMergeTool = (host: MergeHost, id: string) => tool({
  name: 'orchestrator_review_merge',
  description: 'Independent review only. Verify original request, repository allowlist and full diff with pr-review, without reading development sessions or posting on GitHub. Publish with orchestrator_report ready, pr_number and review; the host delivers only the scored decision report and SHA to the original thread. Wait for the requester’s explicit merge confirmation; scores never authorize merging. Pass the original trigger even when it also requests deployment. This tool checks the reply, head and CI before squash. The host handles deployment separately; the reviewer never deploys. On refusal report why via human_action. Record the verified merge commit with ready without review; only the host sends the terminal notice.',
  schema: z.object({ trigger_id: z.string().min(1).describe('The human confirmation reply, not the review request.') }).strict(),
  execute: async ({ trigger_id }, signal) => {
    const { repository, number, sha, receipt } = confirmed(host, id, trigger_id)
    host.release?.beforeMerge(id, trigger_id)
    const remote = host.github.commands.forRepository(repository), commands = remote.withSignal(signal)
    const target = [String(number), '--repo', repository]
    const read = async (client: typeof commands) => Head.parse(await client.gh(['pr', 'view', ...target, '--json', Object.keys(Head.shape).join(',')]))
    const checkHead = (head: string) => {
      if (head === sha) return
      host.engine.recordReview(id, { receipt, invalidated: true })
      throw changed(sha, head)
    }
    const unverified = () => refusal('Merge not verified; check GitHub, do not retry the merge')
    const verified = (result: z.infer<typeof Head>) => {
      if (result.state !== 'MERGED' || !result.mergeCommit) throw unverified()
      host.engine.recordReview(id, { receipt, merged: result.mergeCommit.oid })
      return { merged: true, head_sha: sha, merge_commit: result.mergeCommit.oid }
    }
    const preflight = async () => {
      const pr = await read(commands)
      checkHead(pr.headRefOid)
      if (pr.state !== 'MERGED' && (pr.state !== 'OPEN' || pr.isDraft || pr.mergeStateStatus !== 'CLEAN')) {
        throw refusal('PR is not open, ready and clean')
      }
      return pr
    }
    let pr = await preflight()
    if (pr.state === 'OPEN' && pr.statusCheckRollup.length) {
      const checks = pr.statusCheckRollup
      await commands.run(commands.deployment.github.cli, ['pr', 'checks', ...target])
      pr = await preflight()
      if (pr.state === 'OPEN' && !isDeepStrictEqual(pr.statusCheckRollup, checks)) throw refusal('PR checks changed during preflight')
    }
    if (pr.state === 'MERGED') {
      try { return verified(pr) } finally { host.release?.refresh() }
    }
    host.store.atomic(() => {
      const current = confirmed(host, id, trigger_id)
      if (current.repository !== repository || current.number !== number || current.sha !== sha || current.receipt !== receipt) {
        throw refusal('Review changed during preflight')
      }
      host.engine.recordReview(id, { receipt, consumed: trigger_id })
    })
    let failure: unknown
    try {
      await commands.run(commands.deployment.github.cli, ['pr', 'merge', ...target, '--squash', '--match-head-commit', sha])
    } catch (error) { failure = error }
    // A lost response or cancelled tool does not tell us whether GitHub committed the squash.
    // Read once with the host's lifetime, not the cancelled call's signal. Never retry the write.
    try {
      const result = await read(remote.withSignal(AbortSignal.timeout(10_000))).catch(() => { throw unverified() })
      checkHead(result.headRefOid)
      if (failure && result.state !== 'MERGED') throw failure
      return verified(result)
    } finally { host.release?.refresh() }
  },
})
