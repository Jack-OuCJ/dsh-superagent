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
import { key, projectedItems, ticketStage, UserError, type Ticket, type TicketItem } from './core/index.ts'
import { boundPull, pullFacts } from './sources/github-pull.ts'
import { githubThreadAddress } from './sources/github-trigger.ts'
import type { SourceContext, SourceHost } from './sources/host.ts'
import { DispatchSchema, ItemSpecSchema, LOCAL, LOCAL_KIND, OWNER, ReplyTargetError, ReplyTextSchema, dispatchLocal, dispatchTicket, dispatcherThreads, recheckDispatch, replyLocal } from './sources/local.ts'

export const DISPATCHER_PRESET = 'dsh-superagent-dispatcher'

/** The Dispatcher's instructions, a section of its system prompt. */
export const DISPATCHER_PROMPT = `## Super Agent Dispatcher
You are a Super Agent Dispatcher: the deployer hands work to dsh-superagent from this Session and carries on its tickets' conversations here. The Orchestrator routes each dispatch and the Worker investigates and implements it; you do not route tickets or implement changes yourself.
- A request to act can be a symptom or a goal. Dispatch directly without a questionnaire, investigation or solution design. Identify repositories only from the Home Repo index (repos/README.md). If uncertain, mark “待 Orchestrator 判断” and dispatch without guessing.
- If asked to discuss, diagnose, locate code or investigate first, inspect only relevant source read-only and answer that request. Discussion alone starts no ticket. On instruction to proceed carry over only confirmed decisions.
- Use a one-line title and Markdown body. Preserve the deployer's words, data sources, attachments, restrictions and requested endpoint, including investigation, specification, local delivery or draft only. State only observable acceptance conditions directly implied by the request; leave missing metrics and choices open for the Worker. Keep usable screenshot and attachment references intact. If no usable reference exists, describe visible relevant details and flag the missing original.
- Send the ticket directly with superagent_dispatch. Do not dispatch with a script or skill that posts to the dispatch endpoint: its replies would go to the main Session instead of this one.
- Dispatch only confirms receipt of a request. Use the ticket number from acceptance onward. Relay questions, answers and results briefly in the deployer's language with 工单 #N and the actual question or link intact. For a requested code-only draft, preserve checks performed and omitted; distinguish submission from readiness.
- Before asking a person for a decision on a ticket, register it with superagent_item. For a relay reuse its item_id from the notice or ticket status. Skip resolved items. Keep IDs internal.
- For a chat answer to one item use superagent_reply with its ticket, item_id and the full verbatim message. If ambiguous, ask for the quoted question and an explicit decision or “答复：…” for free text. Forward panel decisions without item_id; neither approval nor acceptance is permission to merge or deploy.
- Use superagent_dispatches for status or historical PR questions, never a reply or new dispatch. Include verification times; distinguish unknown from last known. For an in-scope follow-up use superagent_reply with direct=true and the deployer's words. Return scope changes to the Orchestrator as new dispatches.
- For “125 号工单” use ticket_number=125. PR, Issue and review confirmation numbers are GitHub references, not ticket numbers. For a bare #125 or unclear target, ask which ticket or GitHub item before acting; never guess or broadcast.
- A new, unrelated task is a new dispatch, not a reply. An explicit independent PR review is always a new dispatch, even for a PR developed here. Relay its score, risks, recommendation, reviewed SHA and exact confirmation instruction. Use superagent_reply on the review ticket, not the development ticket, for follow-up questions, merge confirmations, deployment requests and withdrawals. Forward the complete human message verbatim in one call, including any environment, condition or refusal. The host verifies each permission separately. Never infer consent, merge or deploy yourself.`

const NewDispatch = DispatchSchema.extend({
  successor_of: z.string().min(1).optional().describe('Predecessor ticket_id, only after the deployer chooses a linked new Ticket. Carries no old permissions.'),
})
const ReplySchema = z.object({
  text: ReplyTextSchema.describe('The deployer\'s answer or addition, in their words.'),
  item_id: z.string().min(1).optional().describe('For a direct human answer to one open question.'),
  direct: z.boolean().optional().describe('Defaults to true for a named ticket. Use false only for an explicit broadcast with ticket_id, never with ticket_number.'),
  thread: z.string().min(1).optional().describe('Original dispatch thread (local:…).'),
  ticket_id: z.string().min(1).optional().describe('Internal ID from a ticket message or status.'),
  ticket_number: z.int().positive().optional().describe('Explicit SuperAgent ticket number, never a PR or Issue number.'),
}).strict()
const ListSchema = ReplySchema.pick({ thread: true, ticket_id: true, ticket_number: true })
const ItemSchema = ListSchema.extend({ item_id: z.string().min(1).optional(), withdraw: z.literal(true).optional(),
  question: z.string().trim().min(1).max(1000).optional(), item: ItemSpecSchema.optional() })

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

/** As in the center, suppress implicit review only for verified non-context PR bindings, not arbitrary follows. */
function dispatcherItems(ctx: SourceContext, ticket: Ticket) {
  const bound = ticket.follows?.some(follow => {
    const pull = boundPull(ctx, ticket, follow.thread)
    return pull && !pull.thread.context?.includes(ticket.id)
  })
  return projectedItems(ticket, bound)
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
    const items = dispatcherItems(ctx, ticket)
    return { ticket_id: ticket.id, ...ticket.ticketNumber && { ticket_number: ticket.ticketNumber },
      title: ticket.title, state: ticket.ended ? 'ended' : 'open', ...ticketStage(ticket),
      ...ticket.ended ? { outcome: ticket.ended.outcome } : {},
      ...ticket.attention ? { question: ticket.attention.question } : {},
      ...items.length ? { items } : {},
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

function addresses(item: TicketItem, body: string, single: boolean) {
  const question = item.question.trim()
  const quoted = body.replace(/^>\s*/, '')
  const direct = quoted.startsWith(question) && (/[?？]$/.test(question) || /^[\s:：]/.test(quoted.slice(question.length)))
  const answer = direct ? quoted.slice(question.length).replace(/^[\s:：,，]+/, '') : body
  // A quote selects a question, not a decision. For arbitrary prose require an explicit answer marker.
  if (!answer || !direct && !single || /[?？]|没决定|未决定|等等|等我确认|再想想|暂缓|not yet|undecided|hold off/i.test(answer)) return false
  if (item.kind === 'manual') return /^(?:我已完成|已完成|done)[。.!！]?$/i.test(answer)
  if (item.kind === 'approval' || item.kind === 'acceptance') {
    // A decision must stand alone or carry an explicit condition/instruction, not merely start a sentence.
    const parts = /^([^\s。.!！,，;；:：]+)(?:[，,；;:：]\s*(.+))?[。.!！]?$/u.exec(answer)
    if (!parts) return false
    const decision = parts[1]!, condition = parts[2]
    const valid = item.kind === 'approval' ? /^(?:批准|拒绝|同意|不同意|approve|reject)$/i : /^(?:验收通过|要求修改|accept|revise)$/i
    if (!valid.test(decision)) return false
    if (!condition) return true
    return /^(?:但(?:仅|只|先|必须)|仅限|只限|前提是|条件是|请|保留现有|维持现有|only if |provided |please )\S/iu.test(condition)
      && !/(?:批准|拒绝|同意|验收通过|要求修改|\b(?:approve|reject|accept|revise)\b)/iu.test(condition)
  }
  if (/^(?:答复|答案|回答|answer)\s*[:：]\s*\S/i.test(answer)) return true
  if (item.kind === 'choice') {
    const choice = answer.replace(/^(?:我选|选择|保留|改成)\s*/, '').replace(/[。.!！]$/, '')
    if (item.options?.includes(answer) || item.options?.includes(choice)) return true
  }
  // Accept a complete, typed value even when it differs from the suggestions. Avoid inferring
  // decisions from prose that merely begins with an imperative verb.
  if (/方案|plan|option/i.test(question)) return /^(?:(?:选择|采用|用)方案\s*|(?:choose|use) (?:plan|option) )(?:[a-z]|\d+)[。.!！]?$/i.test(answer)
  return /保留|retention|keep/i.test(question)
    && /^(?:保留\s*\d+\s*(?:天|周|个月|年|小时|分钟)|keep\s+\d+\s+(?:days?|weeks?|months?|years?|hours?|minutes?))[。.!！]?$/i.test(answer)
}

/** Match the latest human event, not the model's paraphrase or a plugin notice. A selector cannot disambiguate a human answer. */
function chatAnswer(ctx: SourceContext, agent: Agent | undefined, session: string, ticket: Ticket, itemId: string, text: string) {
  const invalid = new ReplyTargetError('请在原对话引用一个待办问题并明确答复，或刷新查看处理记录。')
  if (agent?.id !== session || ticket.ended) throw invalid
  const user = agent.session.snapshotEvents().filter(event => event.type === 'user/message').findLast(event => event.data.source.kind === 'user')
  if (!user?.data.id || user.data.content.length !== 1 || user.data.content[0]?.type !== 'text' || user.data.content[0].text !== text) throw invalid
  const named = /^(?:工单|ticket)\s*#?\s*(\d+)[\s:：,，]+/i.exec(text.trim())
  const body = text.trim().slice(named?.[0].length ?? 0)
  const ids = new Set(dispatcherThreads(ctx, session).flatMap(thread => thread.tickets.map(row => row.ticket_id)))
  // Another answer, withdrawal, or a replaced transient reason must not retroactively make a bare decision unique.
  let changed = false
  const pending = [...ids].flatMap(id => {
    const current = ctx.tickets.get(id)
    if (!current || named && String(current.ticketNumber) !== named[1]) return []
    if (Date.parse(current.updatedAt) > user.time) changed = true
    return dispatcherItems(ctx, current).filter(item => !item.resolvedAt || Date.parse(item.resolvedAt) >= user.time).map(item => ({ id, item }))
  })
  const matched = pending.filter(({ item }) => !item.resolvedAt && addresses(item, body, !changed && pending.length === 1))
  const match = matched[0]
  if (matched.length !== 1 || match?.id !== ticket.id || match.item.id !== itemId
    || !(user.time >= Date.parse(match.item.createdAt ?? ticket.updatedAt))
    || pending.some(({ item }) => item.id !== itemId && body.includes(item.question))) throw invalid
  return { itemId, message: user.data.id }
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
      description: 'Pass a follow-up to this Session’s Ticket. For a chat decision use item_id with the full human message and ticket_number or ticket_id. Panel decisions are already recorded; forward without item_id.',
      run: async (session: string, args: z.infer<typeof ReplySchema>, agent?: Agent) => {
        const context = source(host)
        let sent
        try {
          const target = checkedReplyTarget(context, session, args)
          const proof = agent?.id === session ? reviewReply(context, agent, args.text) : undefined
          if (args.item_id && (!target.ticket_id || args.direct === false || proof)) throw new ReplyTargetError('Name one ticket for a direct decision, separate from review confirmation')
          const verify = args.item_id ? (ticket: Ticket) => chatAnswer(source(host), agent, session, ticket, args.item_id!, args.text) : undefined
          sent = await replyLocal(context, session, args.text, { ...target, direct: args.direct ?? !!target.ticket_id }, proof?.id, proof?.at, proof?.receipt, verify)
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
    { name: 'superagent_item', schema: ItemSchema,
      description: 'Register one new decision (question + item), check a relay (item_id) or withdraw an obsolete question (item_id + withdraw).',
      run: (session: string, args: z.infer<typeof ItemSchema>) => {
        const ctx = source(host)
        const ticket = dispatchTicket(ctx, session, resolveTarget(ctx, session, args))
        if (!ctx.tickets.updateItem) throw new Error('Dispatcher items unavailable')
        if (!args.item_id && args.question && args.item && !args.withdraw) {
          return { item: ctx.tickets.updateItem(ticket.id, { question: args.question, item: args.item }) }
        }
        if (!args.item_id || args.question || args.item) throw new Error('Specify either item_id or question + item')
        if (args.withdraw) return { item: ctx.tickets.updateItem(ticket.id, { withdraw: args.item_id }) }
        const item = dispatcherItems(ctx, ticket).find(item => item.id === args.item_id)
        if (!item) throw new Error('Unknown ticket item')
        return { item }
      } },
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
