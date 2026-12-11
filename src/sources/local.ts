/**
 * Local Source: work the deployer dispatches from any DSH Session through `POST /orchestrator/api/triggers`, and a Channel that
 * delivers its replies into the main Session. Each dispatch is a Trigger on a new Thread, from the deployer (`owner`), addressed
 * directly to the agent.
 */
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

export const LOCAL = 'local'
/** The one actor of the local Source: whoever can reach the loopback management API, that is the deployer. */
export const OWNER = 'owner'
/** The local Source declares no health entry: it reads nothing, so it is ready whenever it is on. */
export const LOCAL_KIND = { kind: LOCAL, health: [] as readonly string[] }
export const DISPATCH_PATH = 'POST /orchestrator/api/triggers'

const ConfigSchema = z.object({}).strict()
export type LocalConfig = z.infer<typeof ConfigSchema>

/** The body of a dispatch: a title of 1–200 characters once trimmed, and a Markdown body of 1–20000 characters, not blank. */
export const DispatchSchema = z.object({
  title: z.string().trim().min(1, 'title is empty').max(200, 'title exceeds 200 characters'),
  body: z.string().max(20000, 'body exceeds 20000 characters').refine(body => body.trim().length > 0, 'body is empty'),
}).strict()
export type Dispatch = z.infer<typeof DispatchSchema>

/** The Trigger of one dispatch, on a Thread of its own (`thread`), whose replies go to the main Session. */
export function localTrigger(dispatch: Dispatch, thread: string, at: string): Trigger {
  return {
    id: key(LOCAL, thread),
    source: LOCAL,
    threads: [{ source: LOCAL, id: thread }],
    actor: { source: LOCAL, id: OWNER },
    human: true,
    addressed: 'direct',
    at,
    text: `# ${dispatch.title}\n\n${dispatch.body}`,
    channel: { source: LOCAL, thread: `${LOCAL}:${thread}`, address: { thread } },
    meta: { title: dispatch.title },
  }
}

/**
 * Takes in one dispatch as a Trigger on a new Thread and names the Thread after its title.
 * @returns The id of the Trigger, or undefined when the Engine filtered it, as it does while the Source is off.
 */
export async function dispatchLocal(ctx: Pick<SourceContext, 'receive' | 'threads'>, dispatch: Dispatch, thread = randomUUID(),
  at = new Date().toISOString()): Promise<string | undefined> {
  const trigger = localTrigger(dispatch, thread, at)
  if (await ctx.receive(trigger) === 'filtered') return undefined
  ctx.threads.describe(`${LOCAL}:${thread}`, { label: dispatch.title })
  return trigger.id
}

/** The text a reply on the local Channel reaches the main Session with: what it is, its ticket and Thread, then the message. */
export function localText(message: OutboundMessage): string {
  const ticket = message.ticketId ? ` for ticket ${message.ticketId}` : ''
  return `dsh-superagent local dispatch ${message.kind}${ticket} (thread ${message.channel.thread}):\n\n${message.text}`
}

/**
 * The local Source kind. Its Channel hands each message to `deliver`, which puts it into the main Session once per message id.
 * @param deliver - Delivers `text` into the main Session under `id`, at most once per id; throws while it cannot, so the Outbox retries.
 */
export function localKind(deliver: (id: string, text: string, summary: string) => Promise<void>): SourceKind<LocalConfig> {
  return {
    kind: LOCAL,
    title: { zh: '本机派单', en: 'Local dispatch' },
    description: {
      zh: '接收本机会话通过派单接口投递的工作；回复送到主 Session。',
      en: 'Receives work that Sessions on this machine dispatch through the dispatch endpoint; replies go to the main Session.',
    },
    schema: ConfigSchema,
    fields: [{ key: 'endpoint', type: 'fact', label: { zh: '派单接口', en: 'Dispatch endpoint' },
      hint: { zh: '只接受本机同源请求，请求头带 x-orchestrator-request: 1；请求体 {title, body}。每次派单是一个新的线程。',
        en: 'Accepts same-origin requests on this machine only, with the header x-orchestrator-request: 1; the body is {title, body}. Each dispatch is a new Thread.' } }],
    facts: () => ({ endpoint: DISPATCH_PATH }),
    health: [...LOCAL_KIND.health],
    // Every dispatch is received; the admission row below only explains it.
    scope: () => ({ listened: true, observed: false, row: LOCAL }),
    channel: {
      send: async (_host, message) => {
        await deliver(`${LOCAL}:${message.id}`, localText(message), `dsh-superagent local dispatch ${message.kind}`)
        return 'sent'
      },
      link: () => ({ url: '', label: { zh: '主 Session', en: 'Main Session' } }),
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
  const kind = localKind((id, text, summary) => sourceContext(ctx.orchestrator, LOCAL_KIND).mainSession(id, text, summary))
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'local: source kind')
}
