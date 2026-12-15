import type { Context } from '@deepseek-ai/cordis'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { Ticket } from '../core/index.ts'
import { ticketOfSession, workerSessionId } from '../executor/dsh.ts'
import { WORKER_PRESET } from './sessions.ts'
import type { Store } from './store.ts'

type Binding = Pick<Ticket, 'id'> & { execution?: { directory: string } }
function matches(ctx: Context, ticket: Binding, header?: SessionHeader) {
  if (!header || header.id !== workerSessionId(ticket.id) || header.agentPreset !== WORKER_PRESET || header.parentSession
    || !header.cwd || header.cwd !== ticket.execution?.directory || !ctx.workspaceRegistry.archivedSessionIds.includes(header.id)) return false
  const owners = ctx.workspaceRegistry.list().filter(w => w.sessionIds.includes(header.id))
  return owners.length === 1 && owners[0]?.path === header.cwd
}

/** Only expose the intersection of known tickets and verified archived Worker sessions. */
export async function archivedWorkers(ctx: Context, store: Store) {
  const items = []
  for (const session of ctx.workspaceRegistry.archivedSessionIds) {
    const id = ticketOfSession(session)
    const ticket = id && store.tickets.get(id)
    if (ticket && matches(ctx, ticket, (await ctx.sessionPersistence.stat(session))?.header)) {
      items.push({ ticket: ticket.id, title: ticket.title })
    }
  }
  return { items }
}

/** Read archived conversation text without resolving an Agent, loading a cwd or exposing tool/ reasoning blocks. */
export async function readArchivedWorker(ctx: Context, ticket: Binding, before?: number) {
  const id = workerSessionId(ticket.id) as SessionId
  if (!ctx.workspaceRegistry.archivedSessionIds.includes(id)) return
  const record = await ctx.sessionPersistence.stat(id)
  if (!record || !matches(ctx, ticket, record.header)) return
  await using log = await ctx.sessionPersistence.open(id, 'read')
  if (!matches(ctx, ticket, log.header)) return
  let cursor = record.eventCount ?? 0
  if (record.eventCount === undefined) {
    for (;;) {
      const { events } = await log.read(cursor, 512)
      if (!events.length) break
      cursor += events.length
    }
  }
  if (before !== undefined) cursor = Math.min(cursor, before)
  const items: { role: 'user' | 'assistant'; text: string }[] = []
  while (cursor && items.length < 30) {
    const start = Math.max(0, cursor - 128)
    const { events } = await log.read(start, cursor - start)
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!
      if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
      const message = event.type === 'user/message' ? event.data : event.data.message
      const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
      if (text) items.unshift({ role: event.type === 'user/message' ? 'user' : 'assistant', text })
      if (items.length === 30) { cursor = start + i; break }
    }
    if (items.length < 30) cursor = start
  }
  if (matches(ctx, ticket, log.header)) return { items, before: cursor || null }
}
