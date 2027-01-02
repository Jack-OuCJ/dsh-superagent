import type { CenterItem, CenterTicket } from '../app/api.ts'
import type { T } from './text.ts'
import type { CenterState } from './center-state.ts'
import { Icon } from './controls.tsx'
import { ActivityIcon, ProgressRing, StepIcon } from './dispatcher-icons.tsx'
import { DispatcherReason } from './dispatcher-reason.tsx'
import { ItemRow } from './center-item.tsx'
import { PullRow } from './center-pull.tsx'
import styles from './dispatcher-rows.css?raw'

type Props = {
  tickets: readonly CenterTicket[]
  t: T
  openSession: (id: string) => void
  canOpen: (id: string) => boolean
  sessionTitle: (id: string) => string
  view: CenterState
}

const pending = (item: CenterItem) => !item.resolvedAt && !item.withdrawn

function groupFor(ticket: CenterTicket) {
  if (ticket.stage === 'ended') return 'ended'
  if (ticket.items?.some(pending) || ticket.pulls?.some(pull => pull.actionable)) return 'person'
  return ticket.stage === 'working' && !ticket.action ? 'working' : 'idle'
}

export function DispatcherRows({ tickets, person, endedCount, ...props }: Props & { person: number; endedCount: number }) {
  const { view, t } = props
  if (!tickets.length && !endedCount) return <p>{t('dispatchEmpty')}</p>
  const groups = Object.groupBy(tickets, groupFor)
  const labels = { person: t('dispatchPerson'), working: t('stage.working'), idle: t('dispatchWaiting'), ended: t('ticketFilter.ended') }
  return <div className="dt-dispatch-rows">
    <style>{styles}</style>
    {(['person', 'working', 'idle', 'ended'] as const).map(group => {
      const rows = groups[group] ?? []
      const count = group === 'ended' ? endedCount : group === 'person' ? person : rows.length
      if (!count) return null
      const { expanded, toggle } = view.group(group)
      return <section key={group} data-group={group}>
        <h3><button type="button" aria-expanded={expanded} onClick={toggle}>
          {group === 'working' ? <ActivityIcon /> : <Icon name={group === 'person' ? 'inbox' : group === 'idle' ? 'clock' : 'history'} />}
          {labels[group]} <span>{count}</span><Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
        </button></h3>
        {group === 'ended' && expanded && !rows.length && <p role="status">{t('dispatchLoading')}</p>}
        {expanded && rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).map(ticket =>
          <TicketRow key={ticket.id} ticket={ticket} {...props} />)}
      </section>
    })}
  </div>
}

type RowProps = Omit<Props, 'tickets'> & { ticket: CenterTicket }

function TicketRow({ ticket, t, canOpen, openSession, sessionTitle, view }: RowProps) {
  const { expanded, toggle } = view.steps(ticket.id)
  const { title, progress, sessionId, dispatcherId, items = [] } = ticket
  const { todos, previous } = progress && progress !== 'unavailable' ? progress : { todos: [], previous: false }
  const done = todos.filter(item => item.status === 'completed').length
  const state = groupFor(ticket) === 'person' ? undefined : status(ticket, t)
  const label = ticket.ticketNumber == null ? title : `#${ticket.ticketNumber} ${title}`
  const ended = ticket.stage === 'ended'
  const success = ended && (ticket.outcome === 'merged' || ticket.outcome === 'completed')
  const hasSteps = todos.length > 0
  const canJump = sessionId && canOpen(sessionId)
  const destination = `${sessionTitle(dispatcherId)} · Dispatcher`
  const history = items.filter(item => !pending(item))
  const content = <>
    <span className="dt-dispatch-heading">
      {ticket.ticketNumber != null && <span className="dt-dispatch-number">#{ticket.ticketNumber}</span>}<span>{title}</span>
    </span>
    <span className="dt-dispatch-meter">
      {success && !hasSteps && <span className="dt-dispatch-success"><StepIcon status="completed" /></span>}
      {state && <> <span className="dt-dispatch-state" title={state}>{state}</span></>}
      {!expanded && progress === 'unavailable' && <span className="dt-dispatch-unavailable" title={t('dispatchUnavailable')}>
        <Icon name="alert" size={14} /><span className="dt-dispatch-sr">{t('dispatchUnavailable')}</span>
      </span>}
      {hasSteps && <>
        <ProgressRing done={done} total={todos.length} /><strong>{Math.floor(done * 100 / todos.length)}%</strong>
        <span> · {t('dispatchSteps', { done, total: todos.length })}</span>
        {previous && <span className="dt-dispatch-previous" title={t('dispatchPrevious')}>{t('dispatchPrevious')}</span>}
      </>}
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
    </span>
  </>
  return <article data-expanded={expanded}>
    <div className="dt-dispatch-line">
      <button type="button" title={label} aria-expanded={expanded} onClick={toggle}>{content}</button>
      {hasSteps && <progress className="dt-dispatch-sr" value={done} max={todos.length} aria-label={label} />}
    </div>
    {expanded && progress === 'unavailable' && <p>{t('dispatchUnavailable')}</p>}
    {!ended && items.filter(pending).map(item => <ItemRow key={item.id} item={item} ticket={ticket}
      view={view} destination={destination} t={t} />)}
    {ticket.pulls?.map(pull => (expanded || !ended && pull.actionable) && <PullRow key={`${pull.repository}#${pull.number}`}
      ticket={ticket} pull={pull} expanded={expanded} view={view} t={t} />)}
    {expanded && <div className="dt-dispatch-detail">
      {ticket.description && <p>{ticket.description}</p>}
      {ticket.reason && !items.some(item => item.question === ticket.reason || item.detail === ticket.reason) &&
        <DispatcherReason text={ticket.reason} t={t} {...view.reasonsFor(ticket.id)} />}
      {todos.length > 0 && <ol role="list">{todos.map((item, index) =>
      <li key={index} data-status={item.status}>
        <span className="dt-dispatch-marker" aria-hidden="true"><StepIcon status={item.status} /></span>
        <span><span className="dt-dispatch-sr">{t(`dispatchTodo.${item.status}`)}</span> <span>{item.content}</span></span>
      </li>)}</ol>}
      {!!history.length && <div className="dt-dispatch-history">
        {t('dispatchHandled')} · {history.length}
        {history.map(item => <p key={item.id}>{item.question}{item.detail && ` · ${item.detail}`} <strong>{item.withdrawn ? t('dispatchWithdrawn') : item.result}</strong></p>)}
      </div>}
      <div className="dt-dispatch-origin">
        {dispatcherId && canOpen(dispatcherId) && <button type="button" onClick={() => openSession(dispatcherId)}>
          {destination}<Icon name="external" size={13} /></button>}
        {sessionId && canJump && <button type="button" title={t('dispatchOpen', { title: label })} aria-label={t('dispatchOpen', { title: label })}
          onClick={() => openSession(sessionId)}>{t('dispatchWorker')}<Icon name="external" size={13} /></button>}
      </div>
    </div>}
  </article>
}

function status(ticket: CenterTicket, t: T) {
  switch (ticket.stage) {
    case 'ended': return ticket.outcome ? t(`outcome.${ticket.outcome}`) : t('ticketFilter.ended')
    case 'working': return ticket.action === 'queued' ? t('stage.queued') : undefined
    case 'idle': return t('dispatchIdle')
    case 'person': return t('dispatchIdle')
  }
}
