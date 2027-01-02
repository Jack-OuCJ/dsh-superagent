import { key, ticketStage, type Ticket } from '../core/index.ts'
import { ticketOfSession } from '../executor/dsh.ts'
import type { SourceContext } from '../sources/host.ts'
import { DISPATCHER_THREADS, dispatcherOf, dispatchLocal, LOCAL } from '../sources/local.ts'
import type { ApiResponse, CenterTarget, CenterTicket, DispatcherDetail } from './api.ts'
import { centerItems } from './center-items.ts'
import { CenterPulls } from './center-pulls.ts'
import { verifyOwner } from './owner-presence.ts'
import type { HttpHost } from './http.ts'
import type { DispatcherProgress } from './views/dispatcher.ts'

/** The current chat is deliberately absent. Both directions of the original dispatch must agree. */
function owner(source: SourceContext, triggerId: string, ticketId: string, index?: Map<string, Set<string>>) {
  const trigger = source.triggers.get(triggerId), session = dispatcherOf(trigger)
  const thread = trigger?.channel?.address.thread
  if (!session || !thread || trigger?.actor.source !== LOCAL || trigger.channel?.thread !== `${LOCAL}:${thread}`) return
  if (!(index ? index.get(session)?.has(thread) : source.state.get(DISPATCHER_THREADS(session))?.includes(thread))) return
  const first = key(LOCAL, thread)
  if (triggerId !== first) {
    const dispatch = source.triggers.get(first)
    if (dispatcherOf(dispatch) !== session || dispatch?.channel?.thread !== trigger.channel.thread) return
  }
  const record = source.threads.get(trigger.channel.thread)
  if (record && !record.context?.includes(ticketId)) return session
}

function dispatchIndex(source: SourceContext) {
  const index = new Map<string, Set<string>>()
  for (const name of source.state.keys(DISPATCHER_THREADS)) {
    index.set(name.slice(DISPATCHER_THREADS.prefix.length), new Set(source.state.get(name)))
  }
  return index
}

interface CenterEntry {
  id: string; triggerId: string; dispatcherId: string; open: boolean; pending: number; row?: CenterTicket
}

/** Owner-scoped dispatch projection and action lookup for one HTTP registration. */
export class TicketCenter {
  readonly pulls = new CenterPulls(verifyOwner)
  constructor(private readonly runtime: HttpHost, private readonly progress: DispatcherProgress) {}

  get github() { return this.runtime.context({ kind: 'github', health: ['github'] }) }

  private eligible(id: string) {
    return /^[a-z0-9_-]{1,256}$/i.test(id) && id !== this.runtime.masterId && ticketOfSession(id) === undefined
  }

  async read(source: SourceContext, detail: DispatcherDetail, signal: AbortSignal): Promise<ApiResponse<'GET center'>> {
    // One indexed query for all dispatches, including unsubscribed history. The snapshot only contains
    // keys for ended Tickets unless requested; counts never need to open a Worker or refresh a PR.
    const index = dispatchIndex(source)
    const threads = [...index.values()].flatMap(ids => [...ids].map(thread => `${LOCAL}:${thread}`))
    const records = this.runtime.store.read.originatingTickets(threads, detail === '1')
    const sessions = new Map<string, boolean | undefined>()
    const rows: CenterEntry[] = []
    const github = this.github
    for (const { id, triggerId, ticket } of records) {
      signal.throwIfAborted()
      const dispatcherId = owner(source, triggerId, id, index)
      if (!dispatcherId || !this.eligible(dispatcherId)) continue
      if (!sessions.has(dispatcherId)) sessions.set(dispatcherId, await this.progress.isDispatcher(dispatcherId, signal))
      if (!sessions.get(dispatcherId)) continue
      const entry: CenterEntry = { id, triggerId, dispatcherId, open: !!ticket && !ticket.ended, pending: 0 }
      rows.push(entry)
      if (!ticket) continue
      const pulls = await this.pulls.panelList(github, ticket, detail !== '0' && !ticket.ended)
      const items = centerItems(ticket, pulls.length > 0)
      if (entry.open) entry.pending = pulls.filter(pull => pull.actionable).length + items.filter(item => !item.resolvedAt && !item.withdrawn).length
      if (detail === '0') continue
      const row = await this.progress.row(ticket, ticketStage(ticket), signal)
      const description = source.triggers.get(triggerId)?.text.replace(/^# [^\n]+\n\n/, '').trim().slice(0, 500)
      entry.row = { ...row, dispatcherId, description, items, pulls }
    }
    signal.throwIfAborted()
    // A Thread can become context-only, or the main Session can change, during the asynchronous reads.
    const current = dispatchIndex(source)
    const tickets: CenterTicket[] = []
    let total = 0, open = 0, person = 0
    for (const entry of rows) {
      if (!this.eligible(entry.dispatcherId) || owner(source, entry.triggerId, entry.id, current) !== entry.dispatcherId) continue
      total++
      if (entry.open) open++
      person += entry.pending
      if (entry.row) tickets.push(entry.row)
    }
    tickets.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const partial = [...sessions.values()].includes(undefined)
    return { open, total, person, ...partial && { partial }, ...detail !== '0' && { tickets } }
  }

  /** Hold no stale Ticket over I/O. The caller also rechecks the owner Peer and enabled local Source. */
  async target(source: SourceContext, id: string, signal: AbortSignal, authorize: (dispatcher: string) => void) {
    const origin = source.tickets.get(id)?.origin.triggerId
    const dispatcherId = origin && owner(source, origin, id)
    if (!dispatcherId || !this.eligible(dispatcherId) || !await this.progress.isDispatcher(dispatcherId, signal)) return
    const recheck = () => {
      authorize(dispatcherId)
      const ticket = source.tickets.get(id)
      if (!ticket || ticket.ended || ticket.origin.triggerId !== origin || owner(source, origin, id) !== dispatcherId
        || !this.eligible(dispatcherId) || !source.tickets.mayContinue?.(ticket)) {
        throw new Error('工单状态或权限已变更，请刷新后重试')
      }
      return ticket
    }
    return { dispatcherId, recheck, ticket: recheck() }
  }

  /** Review is a separate local dispatch, never a confirmation or a reply to a development Ticket. */
  async review(source: SourceContext, dispatcherId: string, ticket: Ticket, target: CenterTarget, recheck: () => Ticket) {
    const pulls = await this.pulls.list(this.github, ticket, true)
    const pull = pulls.find(pr => pr.repository === target.repository && pr.number === target.number)
    const current = recheck()
    if (!pull?.actionable || pull.state !== 'open' || JSON.stringify(ticket.follows) !== JSON.stringify(current.follows)
      || JSON.stringify(ticket.acceptance) !== JSON.stringify(current.acceptance)) throw new Error('请刷新并选择仍然开放的关联 PR')
    const triggerId = await dispatchLocal(source, { title: `独立审查 ${pull.repository} PR #${pull.number}`,
      body: `请独立审查 ${pull.url} 并返回审查结果。本次只授权审查，不授权合入或部署。` }, undefined, undefined, dispatcherId)
    if (!triggerId) throw new Error('未能发起审查，请检查本机派单设置')
    return { triggerId }
  }
}
