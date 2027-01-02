import { useId, useLayoutEffect, useRef } from 'react'
import type { CenterItem, CenterTicket } from '../app/api.ts'
import { caller } from './api.ts'
import type { CenterState } from './center-state.ts'
import { Icon } from './controls.tsx'
import { DispatcherReason } from './dispatcher-reason.tsx'
import { messages } from './provider.tsx'
import type { T } from './text.ts'

type Props = { item: CenterItem; ticket: CenterTicket; view: CenterState; destination: string; t: T }

function originalDecision(item: CenterItem, t: T) {
  const decision = item.retry?.decision
  if (!decision || item.kind === 'choice') return decision
  switch (decision) {
    case 'approve': return t('dispatchApprove')
    case 'reject': return t('dispatchReject')
    case 'accept': return t('dispatchAccept')
    case 'revise': return t('dispatchRevise')
    case 'done': return t('dispatchDone')
    default: return decision
  }
}

export function ItemRow({ item, ticket, destination, view, t }: Props) {
  const key = JSON.stringify([ticket.id, item.id])
  const busy = view.busy.includes(key)
  const manual = item.kind === 'manual'
  const editing = !manual && !item.retry && view.editing === key
  const draft = view.drafts.get(key) ?? ''
  const text = editing && draft.trim() ? draft : undefined
  const question = useId(), recipient = useId()
  const trigger = useRef<HTMLButtonElement>(null), input = useRef<HTMLTextAreaElement>(null)
  const focusInput = useRef(false)
  useLayoutEffect(() => {
    if (editing && focusInput.current) {
      focusInput.current = false
      input.current?.focus()
      input.current?.setSelectionRange(draft.length, draft.length)
    }
  }, [editing])
  const toggle = () => {
    focusInput.current = !editing
    view.update({ editing: editing ? undefined : key })
    if (editing) trigger.current?.focus()
  }
  const change = (value: string) => {
    const drafts = new Map(view.read().drafts)
    if (value) drafts.set(key, value)
    else drafts.delete(key)
    view.update({ drafts })
  }
  const label = ticket.ticketNumber == null ? ticket.title : `#${ticket.ticketNumber}`
  const target = [label, item.question, item.detail].filter(Boolean).join(' · ')
  const send = (decision?: string) => !item.retry && !editing && draft ? toggle() : view.run(key, target, async () => {
    const result = await caller(() => messages(t))('POST center/:id/answer', {
      id: ticket.id, body: { itemId: item.id, ...(item.retry ?? { decision, text }) },
    })
    if (!result?.delivered) throw new Error(t('dispatchNotDelivered'))
    if (view.owner === view.read().owner) {
      change('')
      if (view.read().editing === key) view.update({ editing: undefined })
    }
    return { text: `${target} · ${t('dispatchDelivered')}`, dispatcherId: ticket.dispatcherId }
  })
  const reply = t(editing ? 'dispatchHideReply' : draft ? 'dispatchContinue' : 'dispatchReply')
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ ↵' : 'Ctrl ↵'
  return <div className="dt-question" role="group" aria-labelledby={question} aria-busy={busy} onKeyDown={event => {
    if (!editing || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); toggle() }
    if (event.target === input.current && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault(); event.stopPropagation()
      if (text && !busy) void send()
    }
  }}>
    <div id={question}><DispatcherReason text={item.question} t={t} {...view.reasonsFor(key)} />
      {item.detail && (manual || item.retry || view.expanded.includes(ticket.id)
        || ticket.items.some(other => other.id !== item.id && other.question === item.question)) && <p>{item.detail}</p>}
    </div>
    {item.retry ? <div className="dt-retry">
      <strong>{t('dispatchUncertain')}</strong>
      <p>{originalDecision(item, t)}</p><p>{item.retry.text}</p>
      <button type="button" className="dt-choice" aria-describedby={question} disabled={busy} onClick={() => send()}>{t('dispatchRetryAnswer')}</button>
    </div> : <div className="dt-question-actions">
      {item.kind === 'approval' && <>
        <button type="button" aria-describedby={question} disabled={busy} className="dt-choice dt-primary" onClick={() => send('approve')}>{t('dispatchApprove')}</button>
        <button type="button" aria-describedby={question} disabled={busy} className="dt-choice" onClick={() => send('reject')}>{t('dispatchReject')}</button>
      </>}
      {item.kind === 'choice' && !editing && item.options?.map(option =>
        <button type="button" key={option} aria-describedby={question} disabled={busy} className="dt-choice" onClick={() => send(option)}>{option}</button>)}
      {item.kind === 'acceptance' && <>
        <button type="button" aria-describedby={question} disabled={busy} className="dt-choice dt-primary" onClick={() => send('accept')}>{t('dispatchAccept')}</button>
        <button type="button" aria-describedby={question} disabled={busy} className="dt-choice" onClick={() => send('revise')}>{t('dispatchRevise')}</button>
      </>}
      {manual ? <button type="button" aria-describedby={question} disabled={busy} className="dt-choice" onClick={() => send('done')}>{t('dispatchDone')}</button>
        : <button ref={trigger} type="button" className="dt-reply" aria-expanded={editing} data-draft={!!draft}
        aria-label={`${reply}${t('labelSeparator')}${item.question}`} aria-describedby={question} title={reply} onClick={toggle}>
        <Icon name={editing ? 'close' : 'message'} />
      </button>}
    </div>}
    {editing && <div className="dt-reply-box">
      <textarea ref={input} rows={2} aria-labelledby={question} aria-describedby={recipient} placeholder={t('dispatchPlaceholder')}
        value={draft} disabled={busy} onChange={event => change(event.target.value)} />
      <div><Icon name="message" size={14} /><small title={destination} id={recipient}>{destination}</small><kbd aria-hidden>{shortcut}</kbd>
        <button type="button" disabled={!text || busy} className="dt-send" title={`${t('dispatchSend')} (${shortcut})`}
          aria-label={t('dispatchSend')} aria-describedby={question} onClick={() => send()}>
          <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" /></svg>
        </button>
      </div>
    </div>}
  </div>
}
