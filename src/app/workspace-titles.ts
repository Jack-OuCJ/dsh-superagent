import type { Context } from '@deepseek-ai/cordis'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace, WorkspaceRecord } from '@deepseek-ai/dsh-workspace'
import { basename } from 'node:path'
import type { Ticket } from '../core/index.ts'
import { ticketOfSession, workerSessionId } from '../executor/dsh.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

export interface WorkspaceTitleState {
  directory: string
  workspaceId?: string
  status: 'pending' | 'done' | 'protected' | 'unavailable'
  /** Once a numbered title was observed, the legacy default is a user edit too. */
  numbered?: boolean
  reason?: string
}

/** The suffix is an identity check, not a pattern to strip from arbitrary directory names. */
function workspaceTitle(ticket: Ticket | undefined, cwd: string): string {
  const name = basename(cwd)
  if (!ticket?.ticketNumber) return `[Agent] ${name}`
  const suffix = `-${ticket.id.slice(0, 12)}`
  const short = ticket.execution?.directory === cwd && ticket.execution.name === name && name.endsWith(suffix)
    ? name.slice(0, -suffix.length) : ''
  return `[Agent] #${ticket.ticketNumber} ${/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(short) ? short : ticket.title}`
}

/** create reuses existing paths. Never acquire an old, differently titled project just by attaching a new Worker. */
export async function registerWorkerWorkspace(ctx: Context, store: Pick<Store, 'tickets' | 'get' | 'set'>, session: string, directory: string) {
  const id = ticketOfSession(session), ticket = id ? store.tickets.get(id) : undefined
  const title = workspaceTitle(ticket, directory)
  const workspace = await ctx.workspaceRegistry.create(directory, title)
  if (ticket?.ticketNumber && !store.get(KV.workspaceTitle(ticket.id))) {
    const state = { directory, workspaceId: workspace.id }
    store.set(KV.workspaceTitle(ticket.id), workspace.title === title
      ? { ...state, status: 'pending', numbered: true }
      : { ...state, status: 'protected', reason: 'existing-title' })
  }
  return workspace
}

/** Newer hosts expose their indexed headers directly. Older hosts provide the same metadata via stat. */
type Registered = Workspace & { getSessionHeaders?(): readonly SessionHeader[] }

/** Entity.sessionIds hides unindexed members, and setTitle prunes them. Read only the registry's already-open domain. */
type Account = Pick<WorkspaceRecord, 'sessionIds' | 'title'>
interface Registration {
  item: Registered
  path?: string
  indexed?: readonly SessionId[]
  stored?: Account
}

function owners(ctx: Context) {
  const paths = new Map<string, Registration | null>(), sessions = new Map<SessionId, Registration | null>()
  let table: { get(id: string): unknown } | undefined, items: readonly Registered[]
  try { table = ctx.get('storageDomain')?.get('workspace')?.table('workspaces') } catch { /* Keep identities for retry. */ }
  try { items = ctx.workspaceRegistry.list() } catch { return undefined }
  for (const item of items) {
    const entry: Registration = { item }
    // A detached environment or a single read fault must not invalidate unrelated projects.
    try { entry.path = item.path } catch { /* The durable Worker id can still identify this pending item. */ }
    try { entry.indexed = item.sessionIds } catch { /* Defer this project. */ }
    try {
      const stored = table?.get(item.id) as Account | undefined
      if (stored && typeof stored.title === 'string' && Array.isArray(stored.sessionIds)) entry.stored = stored
    } catch { /* Never fall back to visible members as proof of ownership. */ }
    if (entry.path) paths.set(entry.path, paths.has(entry.path) ? null : entry)
    for (const id of entry.stored?.sessionIds ?? entry.indexed ?? []) sessions.set(id, sessions.has(id) ? null : entry)
  }
  return (directory: string, session: SessionId) => {
    const entry = paths.get(directory), worker = sessions.get(session)
    if (entry === undefined && worker === undefined) return undefined
    if (entry === undefined && worker && !worker.path) return worker
    if (!entry || (worker !== undefined && worker !== entry)) return null
    if (entry.stored && (entry.stored.sessionIds.length !== 1 || worker !== entry)) return null
    return entry
  }
}

interface Pending {
  id: string
  directory: string
  workspaceId: string
  session: SessionId
  original: string
  title: string
  item: Registered
}

/** Commit every target identity before the first host write. No host write participates in a Store transaction. */
export async function alignWorkspaceTitles(ctx: Context, store: Store, preset: string, signal: AbortSignal) {
  const counts = { renamed: 0, compliant: 0, protected: 0, unavailable: 0, failed: 0, pending: 0 }
  const tickets = store.tickets.list(), byDirectory = Map.groupBy(tickets, ticket => ticket.execution?.directory)
  const pending: Pending[] = [], lookup = owners(ctx)
  store.atomic(() => {
    for (const ticket of tickets) {
      const directory = ticket.execution?.directory
      if (!directory) { counts.unavailable++; continue }
      const session = workerSessionId(ticket.id) as SessionId
      const key = KV.workspaceTitle(ticket.id), previous = store.get(key)
      if (previous?.status === 'protected') { counts.protected++; continue }
      const defer = (reason: string, workspaceId = previous?.workspaceId) => {
        counts.failed++
        if (previous?.status === 'done') return
        store.set(key, { directory: previous?.directory ?? directory, workspaceId, numbered: previous?.numbered, status: 'pending', reason })
        counts.pending++
      }
      if (!lookup) { defer('registry'); continue }
      const registration = lookup(directory, session), item = registration?.item
      if (registration === undefined) {
        if (previous?.status === 'pending') store.set(key, { ...previous, status: 'unavailable' })
        counts.unavailable++; continue
      }
      const workspaceId = previous?.workspaceId ?? item?.id
      const protect = (reason: string) => {
        store.set(key, { directory, workspaceId, status: 'protected', reason })
        counts.protected++
      }
      if (!item || !workspaceId || byDirectory.get(directory)?.length !== 1 || !ticket.ticketNumber) { protect('ambiguous-owner'); continue }
      if (workspaceId !== item.id || previous && previous.directory !== directory) { protect('replaced'); continue }
      if (!registration?.stored || !registration.path || !registration.indexed) { defer('account', workspaceId); continue }
      let original: string
      try { original = item.title } catch { defer('read-title', workspaceId); continue }
      if (registration.stored.title !== original) { defer('account', workspaceId); continue }
      const title = workspaceTitle(ticket, directory)
      if (original !== title && (previous?.numbered || original !== `[Agent] ${basename(directory)}`)) {
        protect('custom-title'); continue
      }
      if (previous?.status === 'done') {
        if (registration.indexed.length === 1 && registration.indexed[0] === session) counts.compliant++
        else counts.unavailable++
        continue
      }
      store.set(key, { directory, workspaceId, status: 'pending', numbered: original === title })
      pending.push({ id: ticket.id, directory, workspaceId, session, original, title, item })
    }
  })
  counts.pending += pending.length
  for (const { id, directory, workspaceId, session, original, title, item } of pending) {
    if (signal.aborted) break
    const key = KV.workspaceTitle(id)
    let attempted: Workspace | undefined, numbered = original === title
    const record = (status: WorkspaceTitleState['status'], reason?: string) => {
      store.set(key, { directory, workspaceId, status, reason, numbered: status === 'done' || numbered })
      if (status !== 'pending') counts.pending--
      if (status === 'protected') counts.protected++
    }
    try {
      const header = item.getSessionHeaders ? item.getSessionHeaders()[0] : (await ctx.sessionPersistence.stat(session, { signal }))?.header
      if (signal.aborted) break
      if (!header) { record('pending', 'missing-header'); continue }
      if (header.id !== session || header.parentSession || header.cwd !== directory || header.agentPreset !== preset) {
        record('protected', 'not-worker'); continue
      }
      // No await between the final ownership/title check and submitting the host write.
      const lookup = owners(ctx)
      if (!lookup) { record('pending', 'registry'); counts.failed++; continue }
      const registration = lookup(directory, session), current = registration?.item
      if (!current || current.id !== workspaceId || current.title !== original || store.tickets.get(id)?.execution?.directory !== directory) {
        record('protected', 'changed'); continue
      }
      if (!registration?.stored || registration.stored.title !== original || !registration.path || !registration.indexed) {
        record('pending', 'account'); counts.failed++; continue
      }
      if (registration.indexed.length !== 1 || registration.indexed[0] !== session) { record('pending', 'missing-index'); continue }
      // Some hosts expose queued edits before publishing the new title. setTitle itself is unconditional.
      if ('hasPendingWrites' in current && current.hasPendingWrites) { record('pending', 'busy'); continue }
      if (original !== title) {
        attempted = current
        await current.setTitle(title)
      }
      record('done')
      if (original === title) counts.compliant++
      else counts.renamed++
    } catch {
      if (attempted) {
        // A rejected write may have committed. A user can restore the legacy name before we retry.
        try { numbered = attempted.title === title } catch { /* No observation; verify again on restart. */ }
      } else if (signal.aborted) break
      record('pending', 'host-error')
      counts.failed++
    }
  }
  return counts
}
