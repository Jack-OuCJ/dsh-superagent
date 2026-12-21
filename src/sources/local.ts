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
import { z } from 'zod'
import { key, liveTicket, ticketStage, type ChannelRef, type OutboundMessage, type Ticket, type Trigger } from '../core/index.ts'
import { family } from '../kv.ts'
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
  thread: string = randomUUID(), at = new Date().toISOString(), session?: string): Promise<string | undefined> {
  const trigger = localTrigger(dispatch, thread, at, session)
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
function ownThreads(ctx: Pick<SourceContext, 'state' | 'triggers'>, session: string): string[] {
  return (ctx.state.get(DISPATCHER_THREADS(session)) ?? [])
    .filter(thread => ctx.triggers.get(key(LOCAL, thread))?.channel?.address.session === session)
}

/** One dispatch of a Dispatcher Session: its Thread, title, first Trigger and the tickets that follow its Thread. */
export interface DispatcherThread {
  thread: string
  title: string
  trigger_id: string
  tickets: { ticket_id: string; title: string; state: 'open' | 'ended'; stage?: 'handoff'; question?: string }[]
}
/** The tickets that follow a Thread, or that it started, each once. */
function threadTickets(ctx: Pick<SourceContext, 'threads' | 'tickets'>, thread: string): Ticket[] {
  const ids = new Set(ctx.threads.get(`${LOCAL}:${thread}`)?.subscriptions ?? [])
  for (const ticket of ctx.tickets.open()) if (ticket.origin.triggerId === key(LOCAL, thread)) ids.add(ticket.id)
  return [...ids].flatMap(id => ctx.tickets.get(id) ?? [])
}
/** The dispatches of Dispatcher Session `session`, newest first, with the tickets each reached. */
export function dispatcherThreads(ctx: Pick<SourceContext, 'threads' | 'tickets' | 'state' | 'triggers'>, session: string): DispatcherThread[] {
  return ownThreads(ctx, session).toReversed().map(thread => ({
    thread: `${LOCAL}:${thread}`,
    title: String(ctx.threads.get(`${LOCAL}:${thread}`)?.meta.label ?? ''),
    trigger_id: key(LOCAL, thread),
    tickets: threadTickets(ctx, thread).map(ticket => {
      const stage = ticketStage(ticket)
      return { ticket_id: ticket.id, title: ticket.title, state: liveTicket(ticket) ? 'open' as const : 'ended' as const,
        ...stage.stage === 'person' && stage.action === 'handoff' ? { stage: 'handoff' as const } : {},
        ...ticket.attention ? { question: ticket.attention.question } : {} }
    }),
  }))
}

/** A reply whose target is not one of the Session's dispatches, or is not named while several could be meant. */
export class ReplyTargetError extends Error {}
/**
 * The Thread a reply in Dispatcher Session `session` continues: the one `thread` names, or the one ticket `ticket_id`
 * follows, among the Session's own dispatches; without either, its only dispatch. Never another Session's Thread, and never
 * a guess between several.
 * @throws ReplyTargetError when the target is not the Session's, does not match, or is ambiguous.
 */
export function replyThread(ctx: Pick<SourceContext, 'threads' | 'tickets' | 'state' | 'triggers'>, session: string,
  target: { thread?: string | undefined; ticket_id?: string | undefined }): string {
  const own = ownThreads(ctx, session)
  const named = target.thread?.trim().replace(/^local:/, '')
  if (named !== undefined && !own.includes(named)) throw new ReplyTargetError(`Thread ${target.thread} is not a dispatch of this Session`)
  const candidates = named !== undefined ? [named] : own
  const matches = target.ticket_id === undefined ? candidates
    : candidates.filter(thread => threadTickets(ctx, thread).some(ticket => ticket.id === target.ticket_id))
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

/**
 * Takes in the deployer's reply in Dispatcher Session `session` as a Trigger on the Thread `replyThread` picks, which reaches
 * every ticket that follows it, as a person's message on their Thread does, a ticket a person stopped excepted. One that
 * reaches no ticket goes to the main Session as a new request on the Thread. A reply for ticket `ticket_id` on a Thread that
 * several tickets follow says which one it is for, so the others' workers can hand it back.
 * @returns The Trigger's id and Thread, and the tickets it reached, or undefined when the Engine filtered it, as it does
 * while the Source is off.
 * @throws ReplyTargetError as `replyThread` does.
 */
export async function replyLocal(ctx: Pick<SourceContext, 'receive' | 'threads' | 'tickets' | 'state' | 'triggers'>, session: string,
  text: string, target: { thread?: string | undefined; ticket_id?: string | undefined }, id: string = randomUUID(), at = new Date().toISOString(), reviewReceipt?: string):
  Promise<{ trigger_id: string; thread: string; reached: string[] } | undefined> {
  const thread = replyThread(ctx, session, target)
  const shared = target.ticket_id !== undefined && threadTickets(ctx, thread).length > 1
  const trigger = localReply(shared ? `For ticket ${target.ticket_id}:\n\n${text}` : text, thread, session, at, id)
  if (shared) trigger.meta.targetTicket = target.ticket_id
  if (reviewReceipt) {
    trigger.id = key(LOCAL, session, 'review-confirmation', id)
    trigger.meta.reviewReceipt = reviewReceipt
  }
  if (await ctx.receive(trigger) === 'filtered') return undefined
  return { trigger_id: trigger.id, thread: `${LOCAL}:${thread}`, reached: ctx.triggers.reached(trigger.id) }
}

/** The text a reply on the local Channel reaches the main Session with: what it is, its ticket and Thread, then the message. */
export function localText(message: OutboundMessage): string {
  const ticket = message.ticketId ? ` for ticket ${message.ticketId}` : ''
  const session = message.channel.address.session
  const gone = session ? `; its Dispatcher Session ${session} no longer exists` : ''
  return `dsh-superagent local dispatch ${message.kind}${ticket} (thread ${message.channel.thread}${gone}):\n\n${message.text}`
}
/** The text a reply on the local Channel reaches its Dispatcher Session with, with how to answer it. */
export function dispatcherText(message: OutboundMessage, title?: string): string {
  const ticket = message.ticketId ? ` ${message.ticketId}` : ''
  const named = title ? ` “${title}”` : ''
  return `dsh-superagent ticket${ticket} ${message.kind} on thread ${message.channel.thread}${named}:\n\n${message.text}\n\n`
    + `Answer it on this thread with superagent_reply (thread ${message.channel.thread}).`
}

/** Where the local Channel delivers: the main Session, a Dispatcher Session, and the label of a Thread. */
export interface LocalDelivery {
  /** Delivers `text` into the main Session under `id`, at most once per id; throws while it cannot, so the Outbox retries. */
  main(id: string, text: string, summary: string): Promise<void>
  /** Delivers into Session `session` as `SourceContext.session` does, answering false when the Session does not exist. */
  session(session: string, id: string, text: string, summary: string, wake: boolean): Promise<boolean>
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
        if (session && await deliver.session(session, id, dispatcherText(message, deliver.label?.(message.channel.thread)),
          `dsh-superagent ticket ${message.kind}`, message.kind !== 'acknowledgement')) return 'sent'
        if (session && message.sourceOnly) return 'gone'
        await deliver.main(id, localText(message), `dsh-superagent local dispatch ${message.kind}`)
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
    label: thread => { const label = source().threads.get(thread)?.meta.label; return typeof label === 'string' ? label : undefined },
  })
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'local: source kind')
}
