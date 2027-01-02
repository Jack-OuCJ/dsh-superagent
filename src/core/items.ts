import { key } from './ids.ts'
import { deliveriesMet, holdsAutomatic, latestAssignment, waitsForPerson, type ItemSpec, type Ticket, type TicketItem } from './model.ts'

/** Read older tickets without rewriting them. Their existing notification ID stays valid. */
export function ticketItems(ticket: Ticket): TicketItem[] {
  const items = [...ticket.items ?? []]
  for (const attention of [ticket.deferredAttention, ticket.attention]) {
    if (attention && !items.some(item => item.id === attention.id)) {
      items.push({ id: attention.id, kind: 'reply', question: attention.question, worker: true,
        ...attention.triggerId && { triggerId: attention.triggerId } })
    }
  }
  return items
}

/** Pin the question during uncertain delivery, even if the report that raised it has since changed. */
export function projectedItems(ticket: Ticket, hasBoundPull = false) {
  const items = ticketItems(ticket)
  if (ticket.ended) return items
  for (const { item } of ticket.answering ?? []) if (!items.some(other => other.id === item.id)) items.push(item)
  const assignment = latestAssignment(ticket), report = assignment?.report
  const add = (reason: string, version: string, question: string, detail?: string, kind: TicketItem['kind'] = 'reply') => {
    const id = key('reason', ticket.id, reason, version)
    if (!items.some(item => item.id === id)) items.push({ id, kind, question, ...detail && { detail } })
  }
  if (ticket.delivery) add('delivery', ticket.delivery.at, '消息未送达，如何处理？', ticket.delivery.error)
  if (ticket.acceptance?.status === 'decision') {
    const decisions = ticket.acceptance.items.filter(item => item.status === 'decision').map(item => item.id)
    add('plan', JSON.stringify([ticket.acceptance.revision, decisions]), '交付项未完成，如何处理？', decisions.join('、'))
  }
  if (!report) return items
  const version = key(assignment.id, report.at, report.summary)
  // A draft handoff is for that draft itself. Closing it completes the handoff, not unrelated questions or failures.
  const closed = !!ticket.follows?.length && ticket.follows.every(f => f.closed)
  if (holdsAutomatic(report.state) && waitsForPerson(ticket) && !report.itemId && !(ticket.attention && !ticket.items)
    && !(closed && report.state === 'handoff')) {
    const questions = { blocked: '工单受阻，如何继续？', failed: '执行失败，如何处理？', handoff: '草稿已交付，下一步怎么处理？' }
    add(report.state, version, questions[report.state], report.summary)
  }
  const heldCompletion = !ticket.follows?.length && items.length > 0
  if (report.state === 'ready' && deliveriesMet(ticket) && !ticket.review && !hasBoundPull && !closed && !heldCompletion
    && !items.some(item => item.kind === 'acceptance' && (!item.resolvedAt || item.resolvedAt >= report.at))) {
    add('ready', version, '是否验收本次交付？', report.summary, 'acceptance')
  }
  return items
}

export function askItem(ticket: Ticket, question: string, spec: ItemSpec | undefined, at: string, by: 'worker' | 'dispatcher', trigger?: string): TicketItem {
  const items = ticket.items = ticketItems(ticket)
  // Old callers have no decision key. Preserve exact replay only, never fuzzy-match wording.
  const id = spec ? key('item', ticket.id, by, spec.key) : key('legacy-question', ticket.id, trigger ?? '', question)
  const existing = items.find(item => item.id === id || !spec && item.worker && !item.createdAt
    && item.triggerId === trigger && item.question === question)
  const kind = spec?.kind ?? 'reply'
  if (existing) {
    if (existing.resolvedAt || existing.question !== question || existing.kind !== kind || existing.detail !== spec?.detail || existing.triggerId !== trigger
      || JSON.stringify(existing.options) !== JSON.stringify(spec?.options)) throw new Error('Decision key already used; check the ticket history')
    return existing
  }
  const item: TicketItem = { id, kind, question, createdAt: at, ...by === 'worker' && { worker: true }, ...trigger && { triggerId: trigger },
    ...spec?.detail && { detail: spec.detail }, ...spec?.options && { options: spec.options } }
  items.push(item)
  return item
}

export function resolveItem(ticket: Ticket, id: string, at: string, result?: string, digest?: string) {
  const pending = ticket.answering?.find(entry => entry.item.id === id)
  if (pending?.digest !== digest) throw new Error('答复正在投递，请刷新后重试')
  const items = ticket.items = ticketItems(ticket)
  const item = items.find(item => item.id === id) ?? pending?.item ?? (result !== undefined ? projectedItems(ticket).find(item => item.id === id) : undefined)
  if (!item || item.resolvedAt) throw new Error('Unknown or resolved ticket item')
  if (!items.includes(item)) items.push(item)
  if (pending) ticket.answering = ticket.answering!.filter(entry => entry !== pending)
  item.resolvedAt = at
  if (result === undefined) item.withdrawn = true
  else item.result = result
  if (ticket.deferredAttention?.id === id) delete ticket.deferredAttention
  if (ticket.attention?.id === id) {
    if (ticket.deferredAttention) ticket.attention = ticket.deferredAttention
    else delete ticket.attention
    delete ticket.deferredAttention
    const assignment = latestAssignment(ticket)
    if (assignment && !ticket.attention) delete assignment.questionHandoff
  }
  return item
}
