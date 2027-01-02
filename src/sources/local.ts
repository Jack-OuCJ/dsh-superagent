/**
 * Local Source: work the deployer dispatches from a DSH Session on this machine, and a Channel that delivers its replies. A
 * dispatch through `POST /orchestrator/api/triggers` names no Session, so its replies go to the main Session. A dispatch from
 * a Super Agent Dispatcher Session (see `../dispatcher.ts`) carries that Session as its reply address: the replies of its
 * tickets go back into it, and the deployer's replies there come in as further Triggers on the same Thread, which reach the
 * same ticket as any person's message on its Thread does. Each dispatch is a Trigger on a new Thread, from the deployer
 * (`owner`), addressed directly to the agent.
 */
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { z } from 'zod'
import { key, latestAssignment, liveTicket, ticketStage, type ChannelRef, type OutboundMessage, type Ticket, type Trigger } from '../core/index.ts'
import { family, KV } from '../kv.ts'
import { matchesDevelopmentHead } from './github-pull.ts'
import { githubRepositoryScope, githubThreadAddress } from './github-trigger.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

export const LOCAL = 'local'
/** The one actor of the local Source: whoever can reach the loopback management API, that is the deployer. */
export const OWNER = 'owner'
/** The local Source declares no health entry: it reads nothing, so it is ready whenever it is on. */
export const LOCAL_KIND = { kind: LOCAL, health: [] as readonly string[] }
export const DISPATCH_PATH = 'POST /orchestrator/api/triggers'
/** The Threads a Dispatcher Session dispatched, by the Session's id, oldest first: the Threads its replies may continue. */
export const DISPATCHER_THREADS = family<string[], [session: string]>('local-dispatcher:')

const ConfigSchema = z.object({}).strict()
export type LocalConfig = z.infer<typeof ConfigSchema>

/** The body of a dispatch: a title of 1–200 characters once trimmed, and a Markdown body of 1–20000 characters, not blank. */
export const DispatchSchema = z.object({
  title: z.string().trim().min(1, 'title is empty').max(200, 'title exceeds 200 characters'),
  body: z.string().max(20000, 'body exceeds 20000 characters').refine(body => body.trim().length > 0, 'body is empty'),
}).strict()
export type Dispatch = z.infer<typeof DispatchSchema>
/** A reply of the deployer in a Dispatcher Session: Markdown of 1–20000 characters, not blank. */
export const ReplyTextSchema = z.string().max(20000, 'text exceeds 20000 characters').refine(text => text.trim().length > 0, 'text is empty')
export const ItemSpecSchema = z.strictObject({
  key: z.string().trim().min(1).max(100).describe('A stable key per decision. Reuse only for retries.'),
  kind: z.enum(['reply', 'approval', 'manual', 'acceptance', 'choice']),
  detail: z.string().trim().min(1).max(4000).optional().describe('Background or instructions for a personal action.'),
  options: z.array(z.string().trim().min(1).max(200)).min(2).max(20).optional().describe('Distinct options, for choice only.'),
}).refine(item => item.kind === 'choice' ? !!item.options && new Set(item.options).size === item.options.length : !item.options)

/** The Channel of a Thread: replies go to the Dispatcher Session `session` when it is set, else to the main Session. */
const channelOf = (thread: string, session?: string): ChannelRef =>
  ({ source: LOCAL, thread: `${LOCAL}:${thread}`, address: session ? { thread, session } : { thread } })

/**
 * The Trigger of one dispatch, on a Thread of its own (`thread`), whose replies go to the Dispatcher Session `session`, or to
 * the main Session without one.
 */
export function localTrigger(dispatch: Dispatch, thread: string, at: string, session?: string): Trigger {
  return {
    id: key(LOCAL, thread),
    source: LOCAL,
    threads: [{ source: LOCAL, id: thread }],
    actor: { source: LOCAL, id: OWNER },
    human: true,
    addressed: 'direct',
    at,
    text: `# ${dispatch.title}\n\n${dispatch.body}`,
    channel: channelOf(thread, session),
    meta: session ? { title: dispatch.title, dispatcher: session } : { title: dispatch.title },
  }
}

/** The Trigger of the deployer's reply `text` in Dispatcher Session `session` on its Thread `thread`, unique by `id`. */
export function localReply(text: string, thread: string, session: string, at: string, id: string): Trigger {
  return {
    id: key(LOCAL, thread, id),
    source: LOCAL,
    threads: [{ source: LOCAL, id: thread }],
    actor: { source: LOCAL, id: OWNER },
    human: true,
    addressed: 'direct',
    at,
    text,
    channel: channelOf(thread, session),
    meta: { dispatcher: session },
  }
}

/** Adds Thread `thread` to, or with `remove` takes it off, the dispatches Dispatcher Session `session` lists. */
function index(ctx: Pick<SourceContext, 'state' | 'atomic'>, session: string, thread: string, remove = false): void {
  ctx.atomic(() => {
    const threads = (ctx.state.get(DISPATCHER_THREADS(session)) ?? []).filter(item => item !== thread)
    ctx.state.set(DISPATCHER_THREADS(session), remove ? threads : [...threads, thread])
  })
}
/**
 * Takes in one dispatch as a Trigger on a new Thread and names the Thread after its title. A dispatch from Dispatcher Session
 * `session` records the Thread among the Session's first, so a Trigger whose replies go back to the Session is always one
 * it can continue; a Thread recorded for a Trigger that was never stored is not the Session's (see `ownThreads`).
 * @returns The id of the Trigger, or undefined when the Engine filtered it, as it does while the Source is off.
 */
export async function dispatchLocal(ctx: Pick<SourceContext, 'receive' | 'threads' | 'state' | 'atomic'>, dispatch: Dispatch,
  thread: string = randomUUID(), at = new Date().toISOString(), session?: string, predecessor?: string): Promise<string | undefined> {
  const trigger = localTrigger(dispatch, thread, at, session)
  if (session && predecessor) {
    trigger.meta.successorOf = predecessor
    trigger.text = `Successor of ticket ${predecessor}. New request; verify the current baseline. No prior permissions carry over.\n\n${trigger.text}`
  }
  if (session) index(ctx, session, thread)
  if (await ctx.receive(trigger) === 'filtered') {
    if (session) index(ctx, session, thread, true)
    return undefined
  }
  ctx.threads.describe(`${LOCAL}:${thread}`, { label: dispatch.title })
  if (session) ctx.threads.patch(`${LOCAL}:${thread}`, { dispatcher: session })
  return trigger.id
}
/** The Threads Dispatcher Session `session` dispatched, oldest first: those it recorded whose first Trigger names it as the reply address. */
export function ownThreads(ctx: Pick<SourceContext, 'state' | 'triggers'>, session: string): string[] {
  return (ctx.state.get(DISPATCHER_THREADS(session)) ?? []).filter(thread => {
    const origin = ctx.triggers.get(key(LOCAL, thread))
    return origin?.channel?.thread === `${LOCAL}:${thread}` && dispatcherOf(origin) === session
  })
}

/** Use the persisted reply address, never a supplied Session or a subscription by itself. */
export function dispatcherOf(trigger?: Trigger) {
  const channel = trigger?.channel
  if (trigger?.source === LOCAL && channel?.source === LOCAL && trigger.human && trigger.actor.id === OWNER
    && trigger.meta.dispatcher === channel.address.session) return channel.address.session
}

/** One dispatch of a Dispatcher Session: its Thread, title, first Trigger and the tickets that follow its Thread. */
export interface DispatcherThread {
  thread: string
  title: string
  trigger_id: string
  tickets: { ticket_id: string; ticket_number?: number; title: string; state: 'open' | 'ended'; stage?: 'handoff'; question?: string }[]
}
/** The tickets that follow a Thread, or that it started, each once. */
function threadTickets(ctx: Pick<SourceContext, 'threads' | 'tickets' | 'triggers'>, thread: string, session: string,
  options: { id?: string; openByOrigin?: Map<string, Ticket[]> } = {}): Ticket[] {
  const local = ctx.threads.get(`${LOCAL}:${thread}`), origin = key(LOCAL, thread)
  const subscribed = new Set(local?.subscriptions)
  const ids = new Set<string>()
  if (options.id) ids.add(options.id)
  else {
    for (const id of subscribed) ids.add(id)
    const open = options.openByOrigin ? options.openByOrigin.get(origin) ?? [] : ctx.tickets.open()
    for (const ticket of open) if (ticket.origin.triggerId === origin) ids.add(ticket.id)
  }
  return [...ids].flatMap(id => ctx.tickets.get(id) ?? []).filter(ticket => !local?.context?.includes(ticket.id)
    && (subscribed.has(ticket.id) || (liveTicket(ticket) && ticket.origin.triggerId === origin))
    && dispatcherOf(ctx.triggers.get(ticket.origin.triggerId)) === session)
}
/** The dispatches of Dispatcher Session `session`, newest first, with the tickets each reached. */
export function dispatcherThreads(ctx: Pick<SourceContext, 'threads' | 'tickets' | 'state' | 'triggers'>, session: string): DispatcherThread[] {
  const threads = ownThreads(ctx, session)
  if (!threads.length) return []
  const openByOrigin = Map.groupBy(ctx.tickets.open(), ticket => ticket.origin.triggerId)
  return threads.toReversed().map(thread => ({
    thread: `${LOCAL}:${thread}`,
    title: String(ctx.threads.get(`${LOCAL}:${thread}`)?.meta.label ?? ''),
    trigger_id: key(LOCAL, thread),
    tickets: threadTickets(ctx, thread, session, { openByOrigin }).map(ticket => {
      const stage = ticketStage(ticket)
      return { ticket_id: ticket.id, ...ticket.ticketNumber && { ticket_number: ticket.ticketNumber },
        title: ticket.title, state: liveTicket(ticket) ? 'open' as const : 'ended' as const,
        ...stage.stage === 'person' && stage.action === 'handoff' ? { stage: 'handoff' as const } : {},
        ...ticket.attention ? { question: ticket.attention.question } : {} }
    }),
  }))
}

/** A reply whose target is not one of the Session's dispatches, or is not named while several could be meant. */
export class ReplyTargetError extends Error {
  constructor(message: string, readonly successorOf?: string) { super(message) }
}

function intactWorkspace(ctx: Pick<SourceContext, 'state'>, ticket: Ticket) {
  if (!ticket.execution || (ticket.ended && ctx.state.get(KV.cleanup.removed(ticket.id)) === ticket.ended.at)) return false
  return workspaceExists(ticket)
}
function workspaceExists(ticket: Ticket) {
  try { return !!ticket.execution && lstatSync(ticket.execution.directory).isDirectory() } catch { return false }
}

type RepositoryAccess = Pick<SourceContext, 'configured' | 'config' | 'deployment'>
function repositoryAvailable(ctx: RepositoryAccess, ticket: Ticket) {
  const name = ticket.execution?.repository
  return !name || (ctx.configured() && !!ctx.config('github') && !!githubRepositoryScope(ctx.deployment, name))
}

/** Replaced PRs stay readable as history, but only current deliveries gate further work. */
function activePulls(ticket: Ticket) {
  const replaced = new Set(ticket.acceptance?.items.filter(item => item.status === 'replaced').map(item => item.pull?.thread))
  return ticket.follows?.filter(item => !item.closed && !replaced.has(item.thread) && githubThreadAddress(item.thread)) ?? []
}

/** Synchronous routing cannot verify a PR head. Require the Dispatcher continuation path instead. */
export function needsBaselineCheck(ctx: RepositoryAccess, ticket: Ticket) {
  return !repositoryAvailable(ctx, ticket) || !!latestAssignment(ticket)?.startedAt && !workspaceExists(ticket)
    || activePulls(ticket).length > 0
}
/**
 * The Thread a reply in Dispatcher Session `session` continues: the one `thread` names, or the one ticket `ticket_id`
 * follows, among the Session's own dispatches; without either, its only dispatch. Never another Session's Thread, and never
 * a guess between several.
 * @throws ReplyTargetError when the target is not the Session's, does not match, or is ambiguous.
 */
export function replyThread(ctx: Pick<SourceContext, 'threads' | 'tickets' | 'state' | 'triggers'>, session: string,
  target: { thread?: string; ticket_id?: string; direct?: boolean }): string {
  const own = ownThreads(ctx, session)
  if (target.direct && target.ticket_id && !target.thread) {
    const ticket = ctx.tickets.get(target.ticket_id)
    const origin = ticket && ctx.triggers.get(ticket.origin.triggerId)
    const thread = origin?.channel?.address.thread
    if (ticket && thread && dispatcherOf(origin) === session && own.includes(thread)
      && !ctx.threads.get(`${LOCAL}:${thread}`)?.context?.includes(ticket.id)) return thread
    throw new ReplyTargetError(`Ticket ${target.ticket_id} follows no dispatch of this Session`)
  }
  const named = target.thread?.trim().replace(/^local:/, '')
  if (named !== undefined && !own.includes(named)) throw new ReplyTargetError(`Thread ${target.thread} is not a dispatch of this Session`)
  const candidates = named !== undefined ? [named] : own
  const matches = target.ticket_id === undefined ? candidates
    : candidates.filter(thread => threadTickets(ctx, thread, session, { id: target.ticket_id }).length)
  if (target.ticket_id !== undefined && !matches.length) {
    throw new ReplyTargetError(named !== undefined ? `Ticket ${target.ticket_id} does not follow thread ${target.thread}`
      : `Ticket ${target.ticket_id} follows no dispatch of this Session`)
  }
  if (!matches.length) throw new ReplyTargetError('This Session has dispatched nothing to reply to')
  if (matches.length > 1) {
    throw new ReplyTargetError(`This Session has ${matches.length} dispatches; name the thread or ticket_id the reply is for: `
      + matches.toReversed().map(thread => `${LOCAL}:${thread} (${String(ctx.threads.get(`${LOCAL}:${thread}`)?.meta.label ?? '')})`).join(', '))
  }
  return matches[0]!
}

/** A subscription alone does not entitle a Dispatcher to inspect a different conversation's Ticket. */
export function dispatchTicket(ctx: Pick<SourceContext, 'threads' | 'tickets' | 'state' | 'triggers'>, session: string, target: { thread?: string; ticket_id?: string }) {
  const thread = replyThread(ctx, session, { ...target, direct: true })
  const tickets = threadTickets(ctx, thread, session, { id: target.ticket_id })
  const ticket = tickets.length === 1 ? tickets[0] : undefined
  if (!ticket) {
    throw new ReplyTargetError('Name one ticket_id from this Dispatcher Session')
  }
  return ticket
}

/** Both reads and continuations must still address the same Ticket and PRs after remote checks. */
export function recheckDispatch(ctx: SourceContext, session: string, target: { thread?: string; ticket_id?: string }, initial: Ticket) {
  const ticket = dispatchTicket(ctx, session, target)
  if (ticket.id !== initial.id || JSON.stringify(ticket.follows) !== JSON.stringify(initial.follows)) {
    throw new ReplyTargetError('The ticket or its PRs changed during verification; read again')
  }
  return ticket
}

/**
 * Direct replies only reach the named Ticket. Legacy replies still fan out among active development Tickets in the
 * same Session, with a routing header so the others can hand them back. A stopped Ticket can never resume: its legacy
 * reply goes to the main Session as a new request. Never enqueue a new request on behalf of an ambiguous reply.
 * @returns The Trigger's id and Thread, and the tickets it reached, or undefined when the Engine filtered it, as it does
 * while the Source is off.
 * @throws ReplyTargetError as `replyThread` does.
 */
export async function replyLocal(ctx: SourceContext, session: string,
  text: string, target: { thread?: string; ticket_id?: string; direct?: boolean }, id: string = randomUUID(), at = new Date().toISOString(), reviewReceipt?: string,
  verify?: (ticket: Ticket) => { itemId: string; message: string }):
  Promise<{ trigger_id: string; thread: string; reached: string[] } | undefined> {
  const thread = replyThread(ctx, session, target)
  const tickets = threadTickets(ctx, thread, session, { id: target.direct ? target.ticket_id : undefined })
  if (tickets.length > 1 && !target.ticket_id) throw new ReplyTargetError('Several tickets follow this thread; name a ticket_id')
  const selected = tickets.find(ticket => !target.ticket_id || ticket.id === target.ticket_id)
  if (selected?.review && selected.ended && !reviewReceipt) {
    throw new ReplyTargetError('This independent review ended; start a separate dispatch for new work.')
  }
  if (selected && !selected.review) {
    const check = (ticket: Ticket) => {
      if (!ctx.config(LOCAL) || ticket.mandate.strength !== 'explicit' || !ctx.tickets.mayContinue?.(ticket)) {
        throw new ReplyTargetError('Processing paused or the Mandate is no longer authorized')
      }
      if ((ticket.ended || latestAssignment(ticket)?.startedAt) && !intactWorkspace(ctx, ticket)) {
        throw new ReplyTargetError('Workspace removed or incomplete; cannot resume this Ticket.', ticket.id)
      }
      if ((ticket.ended && (ticket.ended.by !== 'human' || target.direct)) || !repositoryAvailable(ctx, ticket)) {
        throw new ReplyTargetError('No verified development baseline to resume.', ticket.id)
      }
    }
    check(selected)
    const pulls = activePulls(selected)
    if (!selected.ended && pulls.length) {
      const matched = await Promise.all(pulls.map(follow => matchesDevelopmentHead(ctx, selected, follow)))
      const current = recheckDispatch(ctx, session, target, selected)
      check(current)
      if (!matched.every(matches => matches()) || current.updatedAt !== selected.updatedAt) {
        throw new ReplyTargetError('Development baseline changed or could not be verified.', selected.id)
      }
    }
  }
  const subscriptions = ctx.threads.get(`${LOCAL}:${thread}`)?.subscriptions ?? []
  // Baseline reads can race a stop or new subscription. Broadcast only to a still-active, unchanged audience.
  const direct = target.direct || !!selected?.ended || !!selected?.review || subscriptions.some(id => {
    if (id === selected?.id) return false
    const other = ctx.tickets.get(id)
    return !other || !tickets.some(ticket => ticket.id === id) || other.ended || other.review
      || ticketStage(other).stage === 'person' || needsBaselineCheck(ctx, other) || !ctx.tickets.mayContinue?.(other)
  })
  const shared = !direct && tickets.length > 1
  const trigger = localReply(shared ? `For ticket ${target.ticket_id}:\n\n${text}` : text, thread, session, at, id)
  if (direct) {
    if (!selected || !subscriptions.includes(selected.id)) throw new ReplyTargetError('Name one subscribed ticket_id from this Dispatcher Session')
    trigger.recipientTicketId = selected.id
  }
  if (shared) trigger.meta.targetTicket = target.ticket_id
  if (reviewReceipt) {
    trigger.id = key(LOCAL, session, 'review-confirmation', id)
    trigger.meta.reviewReceipt = reviewReceipt
  }
  if (verify) {
    // After any baseline checks, commit the answer and the single direct Trigger together. The local runtime receives synchronously.
    ctx.atomic(() => {
      if (!selected || !direct || !ctx.tickets.updateItem || reviewReceipt) throw new ReplyTargetError('Invalid answer target')
      const { itemId, message } = verify(selected)
      trigger.id = key(LOCAL, session, 'item-answer', message)
      if (ctx.triggers.get(trigger.id)) throw new ReplyTargetError('This answer was already processed')
      if (ctx.tickets.get(selected.id)?.answering?.some(entry => entry.item.id === itemId)) throw new ReplyTargetError('This answer is being delivered')
      ctx.tickets.updateItem(selected.id, { answer: itemId, result: text })
      if (ctx.receive(trigger) !== 'stored' || !ctx.triggers.reached(trigger.id).includes(selected.id)) throw new ReplyTargetError('Answer did not reach this ticket')
    })
  } else if (await ctx.receive(trigger) === 'filtered') return undefined
  return { trigger_id: trigger.id, thread: `${LOCAL}:${thread}`, reached: ctx.triggers.reached(trigger.id) }
}

/** The text a reply on the local Channel reaches the main Session with: what it is, its ticket and Thread, then the message. */
export function localText(message: OutboundMessage, summary?: string): string {
  const ticket = message.ticketId ? ` for ticket ${message.ticketId}` : ''
  const named = summary ? ` “${summary}”` : ''
  const session = message.channel.address.session
  const gone = session ? `; its Dispatcher Session ${session} no longer exists` : ''
  return `dsh-superagent local dispatch ${message.kind}${ticket}${named} (thread ${message.channel.thread}${gone}):\n\n${message.text}`
}
/** The text a reply on the local Channel reaches its Dispatcher Session with, with how to answer it. */
export function dispatcherText(message: OutboundMessage, title?: string, itemId?: string): string {
  const ticket = message.ticketId ? ` ${message.ticketId}` : ''
  const named = title ? ` “${title}”` : ''
  return `dsh-superagent ticket${ticket} ${message.kind} on thread ${message.channel.thread}${named}:\n\n${message.text}\n\n`
    + (itemId ? `Relay existing item_id=${itemId} with superagent_item. ` : '')
    + `Answer it on this thread with superagent_reply (thread ${message.channel.thread}).`
}

/** Where the local Channel delivers: the main Session, a Dispatcher Session, and the label of a Thread. */
export interface LocalDelivery {
  /** Delivers `text` into the main Session under `id`, at most once per id; throws while it cannot, so the Outbox retries. */
  main(id: string, text: string, summary: string): Promise<void>
  /** Delivers into Session `session` as `SourceContext.session` does, answering false when the Session does not exist. */
  session(session: string, id: string, text: string, summary: string, wake: boolean): Promise<boolean>
  /** Read the committed ticket at delivery time, including for pending pre-upgrade messages. */
  ticket?(id: string, session?: string): Pick<Ticket, 'ticketNumber' | 'title' | 'origin' | 'items' | 'attention'> | undefined
  /** The label of Thread `key`, if it has one. */
  label?(key: string): string | undefined
}
/**
 * The local Source kind. Its Channel hands each message to its Dispatcher Session, once per message id: an acknowledgement
 * into its history, any other message as a notice that wakes it. Without one, or once that Session no longer exists, the
 * message goes into the main Session instead.
 */
export function localKind(deliver: LocalDelivery): SourceKind<LocalConfig> {
  return {
    kind: LOCAL,
    title: { zh: '本机派单', en: 'Local dispatch' },
    description: {
      zh: '接收本机会话投递的工作。从 Super Agent Dispatcher 会话派的单，回复回到该会话；其他派单的回复送到主 Session。',
      en: 'Receives work that Sessions on this machine dispatch. Replies to a dispatch from a Super Agent Dispatcher Session go back to that Session; other replies go to the main Session.',
    },
    schema: ConfigSchema,
    fields: [{ key: 'endpoint', type: 'fact', label: { zh: '派单接口', en: 'Dispatch endpoint' },
      hint: { zh: '只接受本机同源请求，请求头带 x-orchestrator-request: 1；请求体 {title, body}。每次派单是一个新的线程，回复送到主 Session。',
        en: 'Accepts same-origin requests on this machine only, with the header x-orchestrator-request: 1; the body is {title, body}. Each dispatch is a new Thread, whose replies go to the main Session.' } }],
    facts: () => ({ endpoint: DISPATCH_PATH }),
    health: [...LOCAL_KIND.health],
    // Every dispatch is received; the admission row below only explains it.
    scope: () => ({ listened: true, observed: false, row: LOCAL }),
    channel: {
      send: async (_host, message) => {
        const id = `${LOCAL}:${message.id}`, session = message.channel.address.session
        const ticket = message.ticketId ? deliver.ticket?.(message.ticketId, session) : undefined
        const created = ticket && message.kind === 'acknowledgement' && message.id === key('ack', ticket.origin.triggerId)
        const summary = ticket?.ticketNumber ? `${created ? '已创建' : ''}工单 #${ticket.ticketNumber} · ${ticket.title}` : undefined
        const questions = ticket?.items ?? (ticket?.attention ? [ticket.attention] : [])
        const item = message.kind === 'reply' && questions.find(item => key('attention-reply', item.id) === message.id)
        if (session && await deliver.session(session, id, dispatcherText(message, summary ?? deliver.label?.(message.channel.thread), item ? item.id : undefined),
          summary ?? `dsh-superagent ticket ${message.kind}`, message.kind !== 'acknowledgement')) return 'sent'
        if (session && message.sourceOnly) return 'gone'
        await deliver.main(id, localText(message, summary), summary ?? `dsh-superagent local dispatch ${message.kind}`)
        return 'sent'
      },
      link: address => ({ url: '', label: address.session ? { zh: 'Dispatcher 会话', en: 'Dispatcher Session' } : { zh: '主 Session', en: 'Main Session' } }),
    },
    policy: {
      schema: z.object({
        allowed: z.array(z.object({ id: z.literal(OWNER), name: z.string().trim().max(100).optional() }).strict()).max(1)
          .default([{ id: OWNER }]),
      }).strict(),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的身份', en: 'Who may originate work' },
        hint: { zh: '本机派单的发送者总是 owner，即部署者本人；移除它后，派单不再是明确的请求。', en: 'The sender of a local dispatch is always owner, the deployer; without it, a dispatch is no longer an explicit request.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '身份', en: 'Identity' }, pattern: OWNER },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
      explicit: { zh: '每次派单都直接发给智能体；名单里有 owner 时，派单是明确的请求。', en: 'Every dispatch addresses the agent directly; while owner is on the list, a dispatch is an explicit request.' },
      // The only sender is listed or not, and always addresses the agent, so no admission cell applies.
      rows: () => [{ id: LOCAL, label: { zh: '本机派单', en: 'Local dispatch' }, note: { zh: '直接派单', en: 'Direct' },
        cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: false } }],
    },
  }
}

export const name = 'dsh-superagent-local'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  const source = () => sourceContext(ctx.orchestrator, LOCAL_KIND)
  const kind = localKind({
    main: (id, text, summary) => source().mainSession(id, text, summary),
    session: (session, id, text, summary, wake) => source().session(session, id, text, summary, wake),
    ticket: (id, session) => {
      const context = source(), ticket = context.tickets.get(id)
      if (session && ticket && dispatcherOf(context.triggers.get(ticket.origin.triggerId)) !== session) return
      return ticket
    },
    label: thread => { const label = source().threads.get(thread)?.meta.label; return typeof label === 'string' ? label : undefined },
  })
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'local: source kind')
}
