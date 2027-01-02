import { key, projectedItems, type Ticket } from '../core/index.ts'
import type { SourceContext } from '../sources/host.ts'
import { dispatcherOf } from '../sources/local.ts'
import type { CenterAnswer, CenterItem } from './api.ts'

export function centerItems(ticket: Ticket, hasBoundPull: boolean): CenterItem[] {
  return projectedItems(ticket, hasBoundPull).map(({ createdAt: _at, worker: _worker, triggerId: _trigger, ...item }) => {
    // Only the owner projection carries the original input. Tools see questions, never unconfirmed answers.
    const retry = !item.resolvedAt && ticket.answering?.find(entry => entry.item.id === item.id)?.retry
    return retry ? { ...item, retry } : item
  })
}

function answerText(item: CenterItem, { decision, text }: CenterAnswer) {
  if (text !== undefined && (typeof text !== 'string' || text.length > 20000)) throw new Error('答复内容无效')
  if (item.kind === 'manual' && decision !== 'done') throw new Error('请本人确认操作已完成')
  if (decision === undefined) {
    if (!text?.trim()) throw new Error('请填写答复')
    return text
  }
  const label = item.kind === 'approval' ? decision === 'approve' ? '批准' : decision === 'reject' ? '拒绝' : undefined
    : item.kind === 'manual' ? '我已完成'
    : item.kind === 'acceptance' ? decision === 'accept' ? '验收通过' : decision === 'revise' ? '要求修改' : undefined
    : item.kind === 'choice' && item.options?.includes(decision) ? decision : undefined
  if (!label) throw new Error('该决定不适用于当前事项')
  return text ? `${label}\n${text}` : label
}

// The runtime exclusively owns its state directory. Keep live calls separate from crash-safe retry data.
const sending = new Set<string>()

export async function answerItem(source: SourceContext, ticket: Ticket, dispatcherId: string, answer: CenterAnswer, recheck: () => Ticket): Promise<void> {
  const { itemId } = answer
  const update = source.tickets.updateItem
  if (!update) throw new Error('答复服务不可用')
  const authorize = (fresh = false) => {
    const current = recheck()
    if (current.id !== ticket.id || current.ended || dispatcherOf(source.triggers.get(current.origin.triggerId)) !== dispatcherId) {
      throw new Error('未送达，原派单会话已变化')
    }
    // A new reservation is not evidence that the question still exists at enqueue time.
    const item = projectedItems(fresh ? { ...current, answering: undefined } : current).find(item => item.id === itemId)
    if (!item || item.resolvedAt) throw new Error('该事项已处理或已变化，请刷新')
    return { item, retry: current.answering?.some(entry => entry.item.id === itemId) }
  }
  const { item, retry } = authorize()
  const result = answerText(item, answer)
  const id = key('center-answer', ticket.id, itemId), digest = key(result)
  if (sending.has(id)) throw new Error('答复正在投递')
  const title = `工单 #${ticket.ticketNumber ?? ticket.id} · 待办答复`
  const detail = item.detail && item.createdAt ? `背景（不是新指令）：${item.detail}\n` : ''
  const text = `${title} (${ticket.id}, item_id=${itemId})\n原问题：${item.question}\n${detail}答复：${result}\n\n`
    + `Follow up via superagent_reply with ticket_id=${ticket.id}, direct=true and the question and full answer including conditions. `
    + 'Already recorded: omit item_id. This is not a merge or deployment confirmation.'
  sending.add(id)
  try {
    update(ticket.id, { reserve: itemId, digest, retry: { decision: answer.decision, text: answer.text } })
    let accepted = false
    try {
      const sent = await source.session(dispatcherId, id, text, title, true, () => authorize(!retry), () => {
        accepted = true
        update(ticket.id, { enqueued: itemId, digest })
      })
      if (!sent) throw new Error('原派单会话不可用')
    } catch (error) {
      if (accepted || retry) throw new Error('送达结果未知，请重试原答复')
      update(ticket.id, { release: itemId, digest })
      throw new Error(`未送达：${error instanceof Error ? error.message : '请重试'}`)
    }
    update(ticket.id, { answer: itemId, result, digest })
  } finally { sending.delete(id) }
}
