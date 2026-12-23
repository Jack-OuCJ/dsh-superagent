import { useState } from 'react'
import type { DispatcherTicket } from '../app/api.ts'
import type { T } from './text.ts'
import styles from './dispatcher-rows.css?raw'

type Props = {
  tickets: readonly DispatcherTicket[]
  t: T
  openSession: (id: string) => void
  canOpen: (id: string) => boolean
}

// The header owns expansion for the lifetime of one Dispatcher, including while closed.
export function useDispatcherExpansion() {
  const [history, setHistory] = useState(false)
  const [expanded, setExpanded] = useState<string[]>([])
  const toggle = (id: string) => setExpanded(ids => ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id])
  return { history, toggleHistory: () => setHistory(value => !value), expanded, toggle }
}

export function DispatcherRows({ tickets, t, openSession, canOpen, history, toggleHistory, expanded, toggle }:
  Props & ReturnType<typeof useDispatcherExpansion>) {
  if (!tickets.length) return <p>{t('dispatchEmpty')}</p>
  const groups = Object.groupBy(tickets, ticket => ticket.stage === 'working' && ticket.action === 'queued' ? 'idle' : ticket.stage)
  const labels = { person: t('dispatchPerson'), working: t('stage.working'), idle: t('dispatchWaiting'), ended: t('ticketFilter.ended') }
  return <div className="dt-dispatch-rows">
    <style>{styles}</style>
    {(['person', 'working', 'idle', 'ended'] as const).map(group => {
      const rows = groups[group]
      if (!rows) return null
      const heading = <>{labels[group]} <span>{rows.length}</span></>
      return <section key={group} data-group={group}>
        <h3>{group === 'ended'
          ? <button type="button" aria-expanded={history} onClick={toggleHistory}>{heading}</button>
          : heading}</h3>
        {(group !== 'ended' || history) && rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).map(ticket =>
          <TicketRow key={ticket.id} ticket={ticket} t={t} canOpen={canOpen} openSession={openSession}
            expanded={expanded.includes(ticket.id)} toggle={() => toggle(ticket.id)} />)}
      </section>
    })}
  </div>
}

type RowProps = Omit<Props, 'tickets'> & { ticket: DispatcherTicket; expanded: boolean; toggle: () => void }

function TicketRow({ ticket, t, canOpen, openSession, expanded, toggle }: RowProps) {
  const { title, progress, sessionId } = ticket
  const { todos, previous } = progress && progress !== 'unavailable' ? progress : { todos: [], previous: false }
  const done = todos.filter(item => item.status === 'completed').length
  const current = ticket.stage === 'working' && !ticket.action && !expanded && !previous
    ? todos.find(item => item.status === 'in_progress')?.content : undefined
  const heading = <><span>{title}</span> <span className="dt-dispatch-state">{status(ticket, t)}</span></>
  return <article>
    <div className="dt-dispatch-line">
      {todos.length > 0
        ? <button type="button" aria-expanded={expanded} onClick={toggle}>{heading}</button>
        : <div>{heading}</div>}
      {sessionId && canOpen(sessionId) && <button type="button" aria-label={t('dispatchOpen', { title })}
        onClick={() => openSession(sessionId)}>↗</button>}
    </div>
    {todos.length > 0 && <div className="dt-dispatch-meter">
      <progress value={done} max={todos.length} aria-label={title} />
      <span>{done}/{todos.length}</span> <span>{Math.floor(done * 100 / todos.length)}%</span>
      {previous && <span>{t('dispatchPrevious')}</span>}
    </div>}
    {progress === 'unavailable' && <p>{t('dispatchUnavailable')}</p>}
    {ticket.stage === 'person' && ticket.action === 'review' && <p>{t('dispatchReviewHint')}</p>}
    {ticket.reason && <p>{ticket.reason}</p>}
    {current && <p>{current}</p>}
    {expanded && todos.length > 0 && <ol>{todos.map((item, index) =>
      <li key={index} data-status={item.status}><span>{t(`dispatchTodo.${item.status}`)}</span> {item.content}</li>)}</ol>}
  </article>
}

function status(ticket: DispatcherTicket, t: T) {
  switch (ticket.stage) {
    case 'ended': return ticket.outcome ? t(`outcome.${ticket.outcome}`) : t('ticketFilter.ended')
    case 'working': return t(ticket.action === 'queued' ? 'stage.queued' : 'stage.working')
    case 'idle': return t('dispatchIdle')
    case 'person':
      switch (ticket.action) {
        case 'answer': return t(ticket.reason ? 'dispatchAnswer' : 'dispatchDecision')
        case 'blocked': return t('dispatchBlocked')
        case 'failed': return t('dispatchFailure')
        case 'handoff': return t('dispatchHandoff')
        default: return t(`stage.${ticket.action}`)
      }
  }
}
