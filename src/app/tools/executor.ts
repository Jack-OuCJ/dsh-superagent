/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { AcceptanceUpdateSchema } from '../acceptance-schema.ts'
import { checksFullPlan, prepareAcceptance } from '../acceptance.ts'
import { UserError, followupOwners, key, liveTicket, threadKey, visibleAcceptance, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { checkedImText, IM_WORDS, sameName } from '../../infra/text.ts'
import { chooseExecutionRepository, claimPull, readPull, settleClosedPull, threadInScope, ticketScopeOf, type Pull } from '../../sources/github-pull.ts'
import { githubThreadAddress, SOURCE } from '../../sources/github-trigger.ts'
import type { SourceContext } from '../../sources/host.ts'
import { ItemSpecSchema } from '../../sources/local.ts'
import { legacyCorrection, pendingConfirmation, registerPendingPull } from '../../watchdog/pull.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'
import { publishReview, reviewMergeTool, ReviewSchema } from './review.ts'
import { WorkflowProgress } from '../workflow-progress.ts'

export interface ExecutorToolsHost {
  permitted?(ticket: Ticket): boolean
  verifyDelivery?(execution: NonNullable<Ticket['execution']>, signal: AbortSignal, repository: string, artifact?: { artifact: string; fingerprint: string }): Promise<void>
  readonly release?: { completed?(id: string): import('../release-ledger.ts').Release | undefined; beforeMerge(ticketId: string, triggerId: string): void; refresh(): void }
  reported?(ticket: Ticket, changed?: boolean): void
  readonly engine: Pick<EngineForExecutor, 'report' | 'recordPullCreation' | 'recordAcceptance' | 'recordReview' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext' | 'executionRepository'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic' | 'receipts' | 'settings' | 'triggers' | 'threads'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
}

function executionScope(ctx: Pick<SourceContext, 'deployment' | 'threads' | 'triggers'>, ticket: Ticket) {
  const scope = ticketScopeOf(ctx, ticket)
  if (!scope) throw new Error('The ticket has no configured GitHub execution repository')
  return scope
}
function executionGithub(ctx: SourceContext, ticket: Ticket): SourceContext {
  const scope = executionScope(ctx, ticket)
  return { ...ctx, repositoryScope: scope, commands: scope.legacyKeys ? ctx.commands : ctx.commands.forRepository(scope.repository) }
}
/**
 * The execution repository a worker reports, resolved among the configured ones: `{ repository }` to record, undefined standing
 * for the primary repository, or undefined when the ticket already works there. A ticket from GitHub keeps its origin's, and
 * a ticket that follows a pull request keeps the repository it follows it in.
 * @throws when `requested` is not a configured repository, or the ticket cannot move to it.
 */
function repositoryChange(ctx: SourceContext, ticket: Ticket, requested: string): { repository: string | undefined } | undefined {
  const origin = ctx.triggers.get(ticket.origin.triggerId), ref = origin?.threads[0]
  const chosen = chooseExecutionRepository(ctx.deployment, origin, ref && ctx.threads.get(threadKey(ref)), requested)
  if ('refused' in chosen) throw new Error(chosen.refused)
  const current = ticketScopeOf(ctx, ticket)
  const next = ticketScopeOf(ctx, withRepository(ticket, chosen.repository))
  if (current && next && sameName(current.repository, next.repository)) return undefined
  if (ticket.review) throw new UserError('notAdmissible', { reason: 'The review repository is fixed at acceptance' })
  const followed = ticket.follows?.find(item => githubThreadAddress(item.thread))
  if (followed) throw new Error(`The ticket already follows ${followed.thread}, so it stays in ${current?.repository ?? 'its repository'}`)
  return { repository: chosen.repository }
}
function withRepository(ticket: Ticket, repository: string | undefined): Ticket {
  if (!ticket.execution) return ticket
  const { repository: _old, ...execution } = ticket.execution
  return { ...ticket, execution: repository ? { ...execution, repository } : execution }
}
const HandoffSchema = z.strictObject({
  trigger_id: z.string().min(1).describe('Original Dispatcher request or follow-up explicitly asking to stop at a code-only draft.'),
  verified: z.string().trim().min(1).max(500).describe('Short public description of actual checks and results.'),
  unverified: z.string().trim().min(1).max(500).describe('Short public description of checks not performed.'),
})

/** The host, not a second model turn, addresses and formats the one requested draft receipt. */
function draftReceipt(host: ExecutorToolsHost, ticket: Ticket, pull: Pull | undefined, input: z.infer<typeof HandoffSchema>) {
  const origin = host.store.triggers.get(ticket.origin.triggerId), request = host.store.triggers.get(input.trigger_id)
  const channel = origin?.channel
  if (ticket.review || ticket.mandate.strength !== 'explicit' || channel?.source !== 'local' || !channel.address.session
    || !request?.human || request.channel?.thread !== channel.thread || request.channel.address.session !== channel.address.session
    || (request.meta.targetTicket && request.meta.targetTicket !== ticket.id)
    || (request.id !== origin?.id && !followupOwners(request, host.store).includes(ticket.id))) {
    throw new UserError('handoffSource')
  }
  if (ticket.inputs.some(input => input.kind === 'trigger' && input.human && !input.context
    && (ticket.undelivered.includes(input.id) || input.readAt === null))) {
    throw new UserError('handoffUnread')
  }
  if (pull?.state !== 'open' || !pull.draft || pull.merged) throw new UserError('handoffPull')
  const link = `[PR #${pull.number}](${pull.html_url})`
  const text = /\p{Script=Han}/u.test(request.text)
    ? `已按约提交草稿 ${link}，仅供查看代码。已验证：${input.verified}。未验证：${input.unverified}。`
    : `Draft ${link} submitted for code inspection only. Verified: ${input.verified}. Not verified: ${input.unverified}.`
  return { id: key('draft-handoff', ticket.id, request.id), channel, ticketId: ticket.id, kind: 'reply' as const,
    sourceOnly: true as const, draftUrl: pull.html_url, text: checkedImText(text) }
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  const debug = ticket.execution?.workflowDebug && !ticket.review && !ticket.releaseId
  return [
    ...ticket.review ? [reviewMergeTool(host, ticketId)] : [],
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key that trigger/<id> shows as thread, such as feishu:<chat>:<root>, github:<number>, or github:<owner>/<repo>:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread for context only. A GitHub thread must be in the ticket\'s execution repository.',
      schema: z.object({
        thread: z.string().describe('The exact thread key, such as github:<number> or github:<owner>/<repo>:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        if (ticket.review) throw new UserError('notAdmissible', { reason: 'Independent reviews cannot follow threads for context' })
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const source = args.thread.slice(0, at)
        if (source === SOURCE) {
          const { deployment, threads, triggers } = host.github
          const scope = executionScope({ deployment, threads, triggers }, host.store.tickets.get(ticketId) ?? ticket)
          if (!threadInScope({ deployment, threads, repositoryScope: scope }, args.thread)) {
            throw new Error('GitHub thread belongs to a different repository than the ticket')
          }
        }
        const followed = host.engine.followForContext(ticketId, { source, id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back work beyond this ticket or for another one once per message. queued=false if another ticket still decides it or this ticket never did (e.g. bots).',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report status. Use handoff with pr_number and checks only for an explicitly requested Dispatcher code-only draft.'
        + (ticket.review ? '' : ' Register pending_pull before PR creation. Never replay uncertain writes.'),
      schema: z.object({
        state: z.enum(['progress', 'handoff', 'ready', 'blocked', 'failed', 'dropped']),
        ...debug ? { workflow: WorkflowProgress.optional().describe('For authorized workflow Debug only: attach the current stage to existing reports. Record an implementation decision and reason when made; no extra calls. Omit after revocation.') } : {},
        handoff: HandoffSchema.optional(),
        ...ticket.review ? {} : { pending_pull: z.string().regex(/^[0-9a-f]{40}$/).optional()
          .describe('Before creation: branch SHA. For planned PRs add acceptance.item; repeat the item with pr_number.') },
        acceptance: AcceptanceUpdateSchema.optional().describe('Explicit development only. Per item: canonical owner/name + pr_number or registered local name + relative artifact path + SHA-256. Omit outer repository. Seal complete lists (implicit on ready). Verify exact SHA and item revision. For confirmed changes put the full verbatim follow-up in change.requirement with trigger and prior revision. Re-read before writes; notify affected delegates.'),
        summary: z.string().min(1),
        ...ticket.review ? { review: ReviewSchema.optional().describe('Publish an independent review with state=ready and pr_number. Keep the full report and JSON in summary.') } : {},
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One short question needing a person, also during progress.'),
        item: ItemSpecSchema.optional().describe('Pair with each Dispatcher human_action. Separate keys stay pending through null, ready and handoff. Use manual for a personal action; read ticket/<id> for answers.'),
        withdraw_item_id: z.string().min(1).optional().describe('Dispatcher ticket only: withdraw this obsolete question instead of asking one.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(host.github.deployment.githubVerificationPending
          ? 'Unavailable until GitHub setup verifies the account and repository.'
          : ticket.review ? 'The assigned review_pr_number.' : `Source PR or PR by ${host.github.deployment.github.login} on DSH_SUPERAGENT_BRANCH in acceptance.item.repository or the execution repository.`),
        repository: z.string().trim().min(1).optional().describe('Outside GitHub, report a different configured owner/name before or with pr_number to set DSH_SUPERAGENT_GITHUB_REPOSITORY. Fixed for reviews and bound PRs.'),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        if ((args.state === 'handoff') !== !!args.handoff || (args.handoff && (args.human_action || args.reply_to_trigger_id || args.question_for_trigger_id))) {
          throw new UserError('handoffFields')
        }
        if ((args.acceptance || current.acceptance) && (args.repository || args.handoff)) throw new UserError('notAdmissible', { reason: 'Delivery items cannot change execution repository or draft handoff' })
        if (args.pending_pull && (args.state !== 'progress' || args.pr_number || args.human_action || args.reply_to_trigger_id || args.question_for_trigger_id)) {
          throw new UserError('notAdmissible', { reason: 'Register pending_pull with progress before PR creation' })
        }
        const prepared = await prepareAcceptance(host, current, args.acceptance, args.pr_number, args.state === 'ready', signal, !!args.pending_pull)
        const change = args.repository !== undefined ? repositoryChange(host.github, current, args.repository) : undefined
        const target = change ? withRepository(current, change.repository) : current
        const correction = prepared?.binding && await legacyCorrection(host, current, prepared.binding, signal)
        let { github, pull } = prepared?.binding ?? {}
        if (!prepared && args.pr_number != null) {
          github = executionGithub(host.github, target)
          pull = await readPull(github, args.pr_number, signal)
        }
        // Record the repository, claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and the receipt or relay commits with its report.
        return host.store.atomic(() => {
          if (!prepared && host.store.tickets.get(ticketId)?.acceptance) throw new UserError('notAdmissible', { reason: 'Delivery plan changed; re-read the ticket' })
          const update = args.acceptance
          if (!args.pr_number && host.store.tickets.get(ticketId)?.pendingPull && (checksFullPlan(update, args.state === 'ready')
            || update?.item || update?.change || update?.integrationRequired !== undefined)) {
            throw new UserError('notAdmissible', { reason: 'Verify the pending PR with pr_number before changing or accepting the plan' })
          }
          const confirm = args.pr_number ? pendingConfirmation(host, current, github, pull, correction) : undefined
          const acceptance = prepared?.commit()
          if (confirm && acceptance) {
            const fact = acceptance.items.find(item => item.id === args.acceptance?.item?.id)?.pull
            if (!pull || !fact || fact.repository !== pull.repository || fact.number !== pull.number || fact.sha !== pull.head.sha || fact.state !== 'open') {
              throw new UserError('notAdmissible', { reason: 'Delivery differs from the pending PR' })
            }
          }
          const receipt = args.handoff && draftReceipt(host, host.store.tickets.get(ticketId)!, pull, args.handoff)
          // A retry cannot bind a second PR, even if both drafts use the ticket branch.
          const previous = receipt && host.store.receipts.get(receipt.id)
          if (previous && previous.draftUrl !== receipt?.draftUrl) throw new UserError('handoffPull')
          // The ticket may have followed a PR while the PR was read: check the move again.
          const moved = args.repository !== undefined ? repositoryChange(host.github, host.store.tickets.get(ticketId) ?? current, args.repository) : undefined
          if (moved && host.store.tickets.get(ticketId)?.pendingPull) throw new UserError('notAdmissible', { reason: 'Verify pending PR before switching repositories' })
          if (moved) host.engine.executionRepository(ticketId, moved.repository)
          const pending = typeof args.pending_pull === 'string' ? registerPendingPull(host, host.store.tickets.get(ticketId)!, args.pending_pull, prepared?.delivery) : undefined
          const refused = !prepared && github && pull && claimPull(github, ticketId, pull)
          if (refused) throw new Error(refused)
          confirm?.()
          if (previous) return { reported: true, notification: 'source', status: previous.status, reused: true }
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...args.item && { item: args.item }, ...args.withdraw_item_id && { withdraw: args.withdraw_item_id },
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          // Closing a followed PR may end the assignment, so commit the report first.
          if (prepared) {
            for (const read of prepared.reads) settleClosedPull(read.github, read.pull)
          } else if (github && pull) settleClosedPull(github, pull)
          host.reported?.(updated, !!args.acceptance?.change)
          if (receipt) {
            host.github.notify(receipt)
            return { reported: true, notification: 'source', status: host.store.replyStatus(receipt.id) }
          }
          if (args.review) {
            if (args.state !== 'ready' || report.answers) throw new UserError('notReady')
            return publishReview(host, updated, pull, ReviewSchema.parse(args.review))
          }
          // The PR watcher, not another result relay, announces a successful reviewed merge.
          const terminal = updated.review?.published?.merged && args.state === 'ready' && !report.answers
          const relay = terminal ? undefined : reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          const repository = args.repository !== undefined ? { repository: ticketScopeOf(host.github, updated)?.repository ?? '' } : {}
          return { reported: true, notification, ...repository, ...pending && { pending_pull: pending }, ...acceptance && { acceptance: visibleAcceptance(updated) ?? acceptance }, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
