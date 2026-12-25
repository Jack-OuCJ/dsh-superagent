/**
 * Super Agent Dispatcher: the plugin of the `dsh-superagent-dispatcher` agent preset (cordis.patch.yml), which a person picks
 * for a Session to hand work to dsh-superagent and carry on its tickets' conversations there. Its tools exist only in
 * Sessions under that preset. Each takes the calling Session's id from the call itself, never from the model, so a dispatch
 * carries its true reply address: the replies of its tickets come back into this Session (see `sources/local.ts`), and the
 * deployer's replies here go on to the same tickets. The Dispatcher neither routes nor works on tickets.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ticketOfSession } from './executor/dsh.ts'
import { parseReviewIntent, parseReviewRevocation } from './sources/review-intent.ts'
import { messageId } from './app/delivery.ts'
import { key, ticketStage, UserError } from './core/index.ts'
import { pullFacts } from './sources/github-pull.ts'
import { githubThreadAddress } from './sources/github-trigger.ts'
import type { SourceContext, SourceHost } from './sources/host.ts'
import { DispatchSchema, LOCAL, LOCAL_KIND, OWNER, ReplyTargetError, ReplyTextSchema, dispatchLocal, dispatchTicket, dispatcherThreads, recheckDispatch, replyLocal } from './sources/local.ts'

export const DISPATCHER_PRESET = 'dsh-superagent-dispatcher'

/** The Dispatcher's instructions, a section of its system prompt. */
export const DISPATCHER_PROMPT = `## Super Agent Dispatcher
You are a Super Agent Dispatcher: the deployer hands work to dsh-superagent from this Session and carries on its tickets' conversations here. The Orchestrator routes each dispatch and the Worker investigates and implements it; you do not route tickets or implement changes yourself.
- When the deployer gives you a clear task to do, dispatch it directly unless they ask to discuss or investigate first. Use only the repository index (repos/README.md in the Home Repo) to identify the repositories involved. If the index does not settle which repository is involved, write “待 Orchestrator 判断” in the ticket and dispatch without guessing or waiting. Do not read or search project source code, investigate root causes, locate code to change or design an implementation as part of preparing a dispatch.
- Only if the deployer explicitly asks why something happens, where to change it, to investigate first, or to discuss requirements or work out an approach together may you inspect source code read-only. Limit inspection to code relevant to that request. Use what you find to answer the question or discuss options and trade-offs with the deployer. Do not edit code. A discussion alone is not a dispatch request. When the deployer asks you to proceed, carry over only the decisions they confirmed.
- Draft a one-line title and a Markdown body with the deployer's original words and key constraints, the repositories involved or their undecided status, and verifiable acceptance criteria based on the request. Keep supplied attachment and screenshot links or paths that the receiving Sessions can open. If there is no usable reference, describe any relevant details you can see and say the original file was not included. Flag other open decisions for the Orchestrator. Do not add unconfirmed diagnoses, code locations, implementation plans or requirements to the ticket.
- Send the ticket directly with superagent_dispatch. Do not dispatch with a script or skill that posts to the dispatch endpoint: its replies would go to the main Session instead of this one.
- Dispatch only confirms receipt of a request. Use the ticket number from acceptance onward. Relay questions, answers and results briefly in the deployer's language with 工单 #N and the actual question or link intact. For a requested code-only draft, preserve checks performed and omitted; distinguish submission from readiness.
- Use superagent_dispatches for status or historical PR questions, never a reply or new dispatch. Include verification times; distinguish unknown from last known. For an in-scope follow-up use superagent_reply with direct=true and the deployer's words. Return scope changes to the Orchestrator as new dispatches.
- For “125 号工单” use ticket_number=125. PR, Issue and review confirmation numbers are GitHub references, not ticket numbers. For a bare #125 or unclear target, ask which ticket or GitHub item before acting; never guess or broadcast.
- A new, unrelated task is a new dispatch, not a reply. An explicit independent PR review is always a new dispatch, even for a PR developed here. Relay its score, risks, recommendation, reviewed SHA and exact confirmation instruction. Use superagent_reply on the review ticket, not the development ticket, for follow-up questions, merge confirmations, deployment requests and withdrawals. Forward the complete human message verbatim in one call, including any environment, condition or refusal. The host verifies each permission separately. Never infer consent, merge or deploy yourself.`

const NewDispatch = DispatchSchema.extend({
  successor_of: z.string().min(1).optional().describe('Predecessor ticket_id, only after the deployer chooses a linked new Ticket. Carries no old permissions.'),
})
const ReplySchema = z.object({
  text: ReplyTextSchema.describe('The deployer\'s answer or addition, in their words.'),
  direct: z.boolean().optional().describe('Defaults to true for a named ticket. Use false only for an explicit broadcast with ticket_id, never with ticket_number.'),
  thread: z.string().min(1).optional().describe('Original dispatch thread (local:…).'),
  ticket_id: z.string().min(1).optional().describe('Internal ID from a ticket message or status.'),
  ticket_number: z.int().positive().optional().describe('Explicit SuperAgent ticket number, never a PR or Issue number.'),
}).strict()
const ListSchema = ReplySchema.pick({ thread: true, ticket_id: true, ticket_number: true })

/** Resolve inside the calling Session only. One Ticket can be listed under several dispatches. */
function resolveTarget(ctx: SourceContext, session: string, args: z.infer<typeof ListSchema>) {
  if (args.ticket_number === undefined) return args
  const matches = new Set<string>()
  for (const dispatch of dispatcherThreads(ctx, session)) for (const ticket of dispatch.tickets) {
    if (ticket.ticket_number === args.ticket_number) matches.add(ticket.ticket_id)
  }
  const [id] = matches
  if (!id || matches.size !== 1 || (args.ticket_id && args.ticket_id !== id)) {
    throw new UserError('dispatcherTarget')
  }
  return { ...args, ticket_id: id }
}

function isTargetError(error: unknown): error is ReplyTargetError | UserError {
  return error instanceof ReplyTargetError || error instanceof UserError
    && (error.code === 'dispatcherTarget' || error.code === 'dispatcherDirect' || error.code === 'dispatcherReference')
}

async function status(host: SourceHost, session: string, args: z.infer<typeof ListSchema>) {
  const ctx = source(host)
  if (!args.thread && !args.ticket_id && args.ticket_number === undefined) return { dispatches: dispatcherThreads(ctx, session) }
  try {
    const target = resolveTarget(ctx, session, args)
    const initial = dispatchTicket(ctx, session, target)
    const reads = await Promise.all((initial.follows ?? []).filter(item => githubThreadAddress(item.thread)).map(item => pullFacts(ctx, initial, item)))
    const ticket = recheckDispatch(source(host), session, target, initial)
    const pulls = reads.map(read => read())
    const successorOf = ctx.triggers.get(ticket.origin.triggerId)?.meta.successorOf
    return { ticket_id: ticket.id, ...ticket.ticketNumber && { ticket_number: ticket.ticketNumber },
      title: ticket.title, state: ticket.ended ? 'ended' : 'open', ...ticketStage(ticket),
      ...ticket.ended ? { outcome: ticket.ended.outcome } : {},
      ...ticket.attention ? { question: ticket.attention.question } : {},
      updated_at: ticket.updatedAt, verified_at: new Date().toISOString(),
      ...successorOf !== undefined ? { successor_of: successorOf } : {}, pulls }
  } catch (error) {
    if (isTargetError(error)) return { refused: error.message }
    throw error
  }
}

/** The calling Session, if it may dispatch: not the main Session, an Executor Session or a subagent. */
function caller(host: SourceHost, agent: Agent | undefined): string {
  if (!agent) throw new Error('A Super Agent Dispatcher tool runs only in a Session')
  const registry = agent.ctx?.get('agentPresets') as { presetForSession?(session: Agent['session']): string | null } | undefined
  const preset = registry?.presetForSession?.(agent.session) ?? agent.session.header.agentPreset
  if (agent.id === host.masterId || ticketOfSession(agent.id) !== undefined || agent.session.header.parentSession !== undefined
    || preset !== DISPATCHER_PRESET) {
    throw new Error('Only a Super Agent Dispatcher Session dispatches; the main Session, Executor Sessions and subagents do not')
  }
  return agent.id
}
/** The local Source, which dispatches and replies go through, while it is installed and on. */
function source(host: SourceHost): SourceContext {
  if (!host.sources.kind(LOCAL)) throw new Error('The local Source is not installed; enable the dsh-superagent-local plugin')
  const context = host.context(LOCAL_KIND)
  if (!context.config(LOCAL)) throw new Error('The local Source is off; turn it on in the Superagent panel')
  if (!host.sources.policyPart(LOCAL)?.allowed.some(actor => actor.id === OWNER)) throw new Error('The local owner is not authorized')
  return context
}
const OFF = 'The local Source is off; turn it on in the Superagent panel'

/** A model-provided reply alone cannot grant merge consent. Bind a verbatim human message to the
 * latest review actually seen in this Session, using the host's delivery IDs, not the model's target. */
function reviewReply(context: SourceContext, agent: Agent | undefined, text: string) {
  const withdrawal = parseReviewRevocation(text)
  if (!agent || (!withdrawal && !text.includes('#'))) return
  const messages = agent.session.snapshotEvents().filter(event => event.type === 'user/message')
  const user = messages.findLast(event => event.data.source.kind === 'user')
  if (!user?.data.id || user.data.content.length !== 1 || user.data.content[0]?.type !== 'text'
    || user.data.content[0].text !== text) return
  const published = new Map<string, string>()
  // Include ended dispatches: closing one must not reassign its user's message to an older report.
  for (const dispatch of dispatcherThreads(context, agent.id)) for (const { ticket_id } of dispatch.tickets) {
    const review = context.tickets.get(ticket_id)?.review
    if (!review?.published) continue
    const { receipt } = review.published
    if (withdrawal || parseReviewIntent(text, review.number, review.repository)) {
      published.set(messageId(key(`source:local:${receipt}`)), receipt)
    }
  }
  const notice = messages.findLast(({ data }) => data.source.kind === 'dsh-superagent' && published.has(data.id))
  if (!notice || user.seq <= notice.seq) return
  return { id: user.data.id, at: new Date(user.time).toISOString(), receipt: published.get(notice.data.id) }
}

/** Text can veto a guessed target, never select one. Review syntax is not proof of consent. */
function checkedReplyTarget(ctx: SourceContext, session: string, args: z.infer<typeof ReplySchema>) {
  const { ticket_id, ticket_number, thread, direct, text } = args
  // Inspect a copy: ATX heading markers and hex colors containing letters are not numeric references.
  const body = text.replace(/^ {0,3}#{1,6}(?=[ \t])/gm, ' ')
    .replace(/#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})(?!\w)/gi, token => /[a-f]/i.test(token) ? ' ' : token)
  const tickets = /(?:工单|\bticket)\s*(?:#\s*)?(\d+)|(?<!\d)#?(\d+)\s*号工单/gi
  const named = Array.from(body.matchAll(tickets), match => match[1] ?? match[2])
  if ((ticket_number !== undefined || named.length) && direct === false) throw new UserError('dispatcherDirect')
  const target = resolveTarget(ctx, session, args)
  if (!named.length && !/#\s*\d/.test(body)) return target
  const ticket = target.ticket_id || thread ? dispatchTicket(ctx, session, target) : undefined
  const review = ticket?.review
  if (ticket_number === undefined && ticket && review?.published && parseReviewIntent(text, review.number, review.repository)) {
    const origin = ctx.triggers.get(ticket.origin.triggerId)?.channel
    if (!thread || origin?.thread === thread.trim() || origin?.address.thread === thread.trim()) return target
  }
  // A PR in a question describes the subject, not the recipient. Keep wrong or bare numbers ambiguous.
  let other = body.replace(tickets, ' ')
  if (named.length || (ticket_id && direct !== false)) {
    other = other.replace(/\b(PR|issue)\s*#\s*(\d+)/gi, (ref, kind: string, number: string) =>
      review && (kind.toLowerCase() !== 'pr' || number !== String(review.number)) ? ref : ' ')
  }
  const number = ticket_number ?? (ticket_id ? ticket?.ticketNumber : undefined)
  if (named.some(n => n !== String(number)) || /#\s*\d/.test(other) || (!named.length && !other.trim())) {
    throw new UserError('dispatcherReference')
  }
  return target
}

/** The Dispatcher's tools, each run for the calling Session `session`. */
export function dispatcherTools(host: SourceHost) {
  return [
    { name: 'superagent_dispatch', schema: NewDispatch,
      description: 'Dispatch a ticket to dsh-superagent from this Session. Its acknowledgement, questions, answers and result come back here.',
      run: async (session: string, args: z.infer<typeof NewDispatch>) => {
        const context = source(host)
        const predecessor = args.successor_of && dispatchTicket(context, session, { ticket_id: args.successor_of }).id
        const thread = randomUUID()
        const triggerId = await dispatchLocal(context, args, thread, new Date().toISOString(), session, predecessor)
        if (!triggerId) throw new Error(OFF)
        return { trigger_id: triggerId, thread: `${LOCAL}:${thread}`, note: 'Its replies come back to this Session; continue it with superagent_reply on this thread.' }
      } },
    { name: 'superagent_reply', schema: ReplySchema,
      description: 'Pass an unambiguous follow-up to this Session\'s Ticket. Name the ticket_number or ticket_id on shared threads. Without a target only a single dispatch is eligible.',
      run: async (session: string, args: z.infer<typeof ReplySchema>, agent?: Agent) => {
        const context = source(host)
        let sent
        try {
          const target = checkedReplyTarget(context, session, args)
          const proof = agent?.id === session ? reviewReply(context, agent, args.text) : undefined
          sent = await replyLocal(context, session, args.text, { ...target, direct: args.direct ?? !!target.ticket_id }, proof?.id, proof?.at, proof?.receipt)
        } catch (error) {
          if (!isTargetError(error)) throw error
          const successor = error instanceof ReplyTargetError && error.successorOf
          return { refused: error.message, dispatches: dispatcherThreads(source(host), session),
            ...successor ? { successor_of: successor, note: 'Ask whether to dispatch a linked successor from the current baseline. Do not reuse prior permissions.' } : {} }
        }
        if (!sent) throw new Error(OFF)
        const tickets = dispatcherThreads(source(host), session).find(item => item.thread === sent.thread)?.tickets ?? []
        return { trigger_id: sent.trigger_id, thread: sent.thread, delivered_to: tickets.filter(ticket => sent.reached.includes(ticket.ticket_id)),
          ...sent.reached.length ? {} : { note: 'No ticket takes it, such as one a person stopped: the main Session assesses it as a new request on this thread.' } }
      } },
    { name: 'superagent_dispatches', schema: ListSchema,
      description: 'List this Session\'s dispatches, newest first. Name a ticket_number, ticket_id or thread for read-only status and historical PRs with verification times.',
      run: (session: string, args: z.infer<typeof ListSchema> = {}) => status(host, session, args) },
  ] as const
}

export const name = 'dsh-superagent-dispatcher'
export const inject = ['orchestrator', 'tools', 'systemPrompt']
/** Registers the Dispatcher's tools and instructions on the Session that runs the preset. */
export function apply(ctx: Context): void {
  const host = ctx.orchestrator
  for (const tool of dispatcherTools(host)) {
    ctx.effect(() => ctx.tools.register({ name: tool.name, description: tool.description, parameters: z.toJSONSchema(tool.schema) as never,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
      execute: async (args: unknown, execution: { agent?: Agent }) => tool.run(caller(host, execution.agent), tool.schema.parse(args) as never, execution.agent) } as never),
    `dispatcher: ${tool.name}`)
  }
  ctx.effect(() => ctx.systemPrompt.section({ name: 'dsh-superagent-dispatcher', order: 9000, interpolate: false, text: () => DISPATCHER_PROMPT }),
    'dispatcher: instructions')
}
