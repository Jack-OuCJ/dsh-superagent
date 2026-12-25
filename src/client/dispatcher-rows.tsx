import { useLayoutEffect, useRef, useState } from 'react'
import type { DispatcherTicket } from '../app/api.ts'
import type { T } from './text.ts'
import { Icon } from './controls.tsx'
import { ActivityIcon, ProgressRing, StepIcon } from './dispatcher-icons.tsx'
import { DispatcherReason } from './dispatcher-reason.tsx'
import styles from './dispatcher-rows.css?raw'

type Props = {
  tickets: readonly DispatcherTicket[]
  t: T
  openSession: (id: string) => void
  canOpen: (id: string) => boolean
}

function useRowExpansion() {
  const [expanded, setExpanded] = useState<string[]>([])
  return (id: string) => ({
    expanded: expanded.includes(id),
    toggle: () => setExpanded(ids => ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id]),
  })
}

// The header owns expansion for the lifetime of one Dispatcher, including while closed.
export function useDispatcherExpansion() {
  const [history, setHistory] = useState(false)
  const steps = useRowExpansion(), reasons = useRowExpansion()
  return { history, setHistory, steps, reasons }
}

export function DispatcherRows({ tickets, endedCount, t, openSession, canOpen, history, setHistory, steps, reasons }:
  Props & { endedCount?: number } & ReturnType<typeof useDispatcherExpansion>) {
  if (!tickets.length && !endedCount) return <p>{t('dispatchEmpty')}</p>
  const groups = Object.groupBy(tickets, ticket => ticket.stage === 'working' && ticket.action === 'queued' ? 'idle' : ticket.stage)
  const labels = { person: t('dispatchPerson'), working: t('stage.working'), idle: t('dispatchWaiting'), ended: t('ticketFilter.ended') }
  return <div className="dt-dispatch-rows">
    <style>{styles}</style>
    {(['person', 'working', 'idle', 'ended'] as const).map(group => {
      const rows = groups[group] ?? []
      const count = group === 'ended' ? endedCount ?? rows.length : rows.length
      if (!count) return null
      const heading = <>{group === 'working' && <ActivityIcon />}{labels[group]} <span>{count}</span></>
      return <section key={group} data-group={group}>
        <h3>{group === 'ended'
          ? <button type="button" aria-expanded={history} onClick={() => setHistory(value => !value)}>
              <Icon name="history" />{heading}<Icon name={history ? 'chevron-down' : 'chevron-right'} />
            </button>
          : heading}</h3>
        {group === 'ended' && history && !rows.length && <p role="status">{t('dispatchLoading')}</p>}
        {(group !== 'ended' || history) && rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).map(ticket =>
          <TicketRow key={ticket.id} ticket={ticket} t={t} canOpen={canOpen} openSession={openSession}
            steps={steps(ticket.id)} reason={reasons(ticket.id)} />)}
      </section>
    })}
  </div>
}

type Expansion = { expanded: boolean; toggle: () => void }
type RowProps = Omit<Props, 'tickets'> & { ticket: DispatcherTicket; steps: Expansion; reason: Expansion }

function TicketRow({ ticket, t, canOpen, openSession, steps, reason }: RowProps) {
  const { expanded, toggle } = steps
  const { title, progress, sessionId } = ticket
  const { todos, previous } = progress && progress !== 'unavailable' ? progress : { todos: [], previous: false }
  const done = todos.filter(item => item.status === 'completed').length
  const current = ticket.stage === 'working' && !ticket.action && !expanded && !previous
    ? todos.find(item => item.status === 'in_progress')?.content : undefined
  const state = status(ticket, t)
  const label = ticket.ticketNumber == null ? title : `#${ticket.ticketNumber} ${title}`
  const ended = ticket.stage === 'ended'
  const success = ended && (ticket.outcome === 'merged' || ticket.outcome === 'completed')
  const hasSteps = todos.length > 0
  const canJump = sessionId && canOpen(sessionId)
  const heading = useRef<HTMLSpanElement>(null)
  const [overflow, setOverflow] = useState(false)
  const expandable = hasSteps || overflow || expanded
  useLayoutEffect(() => {
    const element = heading.current
    if (!element || hasSteps || expanded) return
    const measure = () => setOverflow(element.scrollHeight > element.clientHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [label, canJump, hasSteps, expanded, expandable])
  const content = <>
    <span className="dt-dispatch-heading" ref={heading}>
      {ticket.ticketNumber != null && <span className="dt-dispatch-number">#{ticket.ticketNumber}</span>}{title}
    </span>
    {(state || expandable) && <span className="dt-dispatch-meter">
      {success && <span className="dt-dispatch-success"><StepIcon status="completed" /></span>}
      {state && <> <span className="dt-dispatch-state">{state}</span></>}
      {hasSteps && <>
        {!ended && <><ProgressRing done={done} total={todos.length} /><strong>{Math.floor(done * 100 / todos.length)}%</strong></>}
        <span> · </span><span>{t('dispatchSteps', { done, total: todos.length })}</span>
        {previous && <span>{t('dispatchPrevious')}</span>}
      </>}
      {expandable && <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />}
    </span>}
  </>
  return <article>
    <div className="dt-dispatch-line">
      {expandable ? <button type="button" aria-expanded={expanded} onClick={toggle}>{content}</button> : content}
      {hasSteps && !ended && <progress className="dt-dispatch-sr" value={done} max={todos.length} aria-label={label} />}
      {sessionId && canJump && <button type="button" title={t('dispatchOpen', { title: label })} aria-label={t('dispatchOpen', { title: label })}
        onClick={() => openSession(sessionId)}><Icon name="external" /></button>}
    </div>
    {progress === 'unavailable' && <p>{t('dispatchUnavailable')}</p>}
    {ticket.stage === 'person' && ticket.action === 'review' && <p>{t('dispatchReviewHint')}</p>}
    {ticket.reason && <DispatcherReason text={ticket.reason} t={t} {...reason} />}
    {current && <p>{current}</p>}
    {expanded && todos.length > 0 && <ol role="list">{todos.map((item, index) =>
      <li key={index} data-status={item.status}>
        <span className="dt-dispatch-marker" aria-hidden="true"><StepIcon status={item.status} /></span>
        <span><span className="dt-dispatch-sr">{t(`dispatchTodo.${item.status}`)}</span> <span>{item.content}</span></span>
      </li>)}</ol>}
  </article>
}

function status(ticket: DispatcherTicket, t: T) {
  switch (ticket.stage) {
    case 'ended': return ticket.outcome ? t(`outcome.${ticket.outcome}`) : t('ticketFilter.ended')
    case 'working': return ticket.action === 'queued' ? t('stage.queued') : undefined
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
