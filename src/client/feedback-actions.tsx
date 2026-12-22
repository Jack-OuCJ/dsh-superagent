import { useEffect, useState } from 'react'
import type { ApiRequest, ApiResponse } from '../app/api.ts'
import { Button, Input } from './controls.tsx'
import { fingerprint, rules, signals, type Group, type Metric, type Report } from './feedback-report.ts'
import { ReviewHistory } from './feedback-review.tsx'
import { useAction, usePanel } from './provider.tsx'
import { Hint } from './widgets.tsx'

type RecordView = ApiResponse<'GET feedback/:id'>
type Decision = ApiRequest<'POST feedback/:id'>['body']

interface Props {
  group: Group
  report: Report
  rule: string
  metric: Metric
  history: boolean
  selected: string
  paused: boolean
}

/** Only an opaque case ID leaves the browser on lookup. Neither a report nor a suggested change populates the dispatch. */
export function FeedbackActions({ group, report, rule, metric, selected, history, paused }: Props) {
  const { t, call } = usePanel()
  const [entry, setEntry] = useState<{ id: string; record: RecordView; evidence: string }>()
  const [error, setError] = useState(false)
  const [ticket, setTicket] = useState('')
  const [scope, setScope] = useState('')
  const { run, busy } = useAction(async (body: Decision) => {
    if (!entry) return
    const record = await call('POST feedback/:id', { id: entry.id, body })
    setEntry({ ...entry, record })
  })
  useEffect(() => {
    let live = true
    async function load() {
      const id = 'OPT-' + await fingerprint([rules.version, rule, report.collector, group.key, group.periods[2].workflow, metric])
      const refs = await fingerprint([group.periods.map(p => p.rows.map(row => [row.ticket, row.refs])),
        metric === 'M4' ? signals(report, group).events : group.periods.map(p => p.missingVerification)])
      const evidence = `${rules.version}/${rule} · ${metric} · ${selected} · ${refs}`
      const record = await call('GET feedback/:id', { id })
      if (live) setEntry({ id, record, evidence })
    }
    void load().catch(() => { if (live) setError(true) })
    return () => { live = false }
  }, [call, group, report, rule, metric, selected])
  if (!entry) return <Hint>{t(error ? 'feedback.unavailable' : 'feedback.loading')}</Hint>
  const { record, id, evidence } = entry
  const facts = { evidence, asOf: report.asOf }
  return <div className="dt-case">
    <div className="dt-row-meta">{id}</div>
    {record.ticket ? <strong>{t('feedback.linked')} · {record.ticket}</strong>
      : record.trigger && <Hint>{t('feedback.waiting')} · {record.trigger}</Hint>}
    {history ? <>
      {!record.events.length && <Hint>{t('feedback.noHistory')}</Hint>}
      {record.events.map((event, i) => <details key={i}>
        <summary>{new Date(event.at).toISOString()} · {t(`feedback.${event.action}`)}
          {event.action === 'review' && ` · ${event.version} · ${t(`feedback.${event.verdict}`)}`}</summary>
        {event.action === 'merge' && <div>{event.version} · {event.workflow} · {event.mergedAt}</div>}
        <div>{event.asOf} · {event.evidence}</div>
        {event.action === 'confirm' && <div>{event.scope}</div>}
      </details>)}
      {record.ticket && <ReviewHistory events={record.events} id={id} report={report} group={group} evidence={evidence} busy={busy} run={run} />}
    </> : <>
      <Hint>{t('feedback.boundary')}</Hint>
      {record.events.length > 0 && <div role="status">{t('feedback.lastAction')} · {t(`feedback.${record.events.at(-1)!.action}`)}</div>}
      <div className="dt-actions">
        {(['observe', 'ignore'] as const).map(action => <Button key={action} variant="outline" size="sm" disabled={busy}
          onClick={() => run({ ...facts, action, decisionId: crypto.randomUUID() })}>{t(`feedback.${action}`)}</Button>)}
      </div>
      {!record.ticket && !record.trigger && <>
        <div className="dt-actions">
          <Input aria-label={t('feedback.ticket')} placeholder={t('feedback.ticket')} value={ticket} onChange={e => setTicket(e.target.value)} />
          <Button variant="outline" disabled={busy || !ticket.trim()} onClick={() => run({ ...facts, action: 'link', ticket: ticket.trim() })}>{t('feedback.link')}</Button>
        </div>
        {!paused && <div className="dt-actions">
          <Input aria-label={t('feedback.scope')} placeholder={t('feedback.scope')} value={scope} maxLength={2048} onChange={e => setScope(e.target.value)} />
          <Button variant="outline" disabled={busy || !scope.trim() || !!ticket.trim()}
            onClick={() => run({ ...facts, action: 'confirm', scope: scope.trim(), confirmed: true })}>{t('feedback.confirm')}</Button>
        </div>}
      </>}
    </>}
  </div>
}
