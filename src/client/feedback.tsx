/** Local files stay in the overview's memory. Switching inputs replaces the whole review. */
import { useRef, useState } from 'react'
import { usePoll } from './api.ts'
import { Button, InfoTip, Modal } from './controls.tsx'
import { zh, type DshSuperagentKey } from './locales.ts'
import { demo, exampleKeys, examples, type Example } from './feedback-demo.ts'
import { metrics, openReport, reportSafety, rules, signals, value, type Group, type Metric, type Period, type Report } from './feedback-report.ts'
import { FeedbackActions } from './feedback-actions.tsx'
import { usePanel } from './provider.tsx'
import { Hint } from './widgets.tsx'

function DeploymentAudit({ audit }: { audit: NonNullable<Report['deployments']> }) {
  const { t } = usePanel()
  return <details>
    <summary>{t('feedback.deploy', { ...audit.M8, ...audit.M9 })}</summary>
    <Hint>{t('feedback.clock')}</Hint>
    <ul className="dt-list">{audit.cases.map((row, i) => <li className="dt-row-meta" key={i}>
      {row.merge} · {row.target} · M8 {t(`feedback.${row.M8}`)} · M9 {row.delaySec === null ? '—' : `${row.delaySec} s`} · {t(`feedback.${row.M9}`)}
    </li>)}</ul>
  </details>
}

const labels = ['base', 'first', 'last'] as const
const percent = (v: number) => `${Number((100 * v).toFixed(2))}%`
function cell(p: Period, metric: Metric, unknown: string) {
  const ratio = (rate: number | null, n: number, total: number) => rate === null || !total ? unknown : `${percent(rate)} (${n}/${total})`
  switch (metric) {
    case 'M5': {
      const costs = Object.values(p.M5)
      return costs.length && !costs.includes(null) ? percent(Math.max(...costs as number[])) : unknown
    }
    case 'M6': return ratio(p.M6.rate, p.M6.passed, p.M6.reviewed)
    case 'M7': return ratio(p.M7.rate, p.M7.verified, p.M7.delivered)
    case 'M10': return p.M10 ? ratio(p.M10.rate, p.M10.reopened.length, p.M10.mature) : unknown
    case 'M11': return p.M11 ?? unknown
    default: {
      const n = value(p, metric)
      if (n === null) return unknown
      return metric === 'M1' || metric === 'M2' ? `${n / 1000} s` : n
    }
  }
}

const views = ['alert', 'advice', 'history', 'definition'] as const
function Cohort({ group, report, example, paused }: { group: Group; report: Report; example?: Example; paused: boolean }) {
  const { t } = usePanel()
  const { periods } = group
  const last = periods[2]
  const signal = signals(report, group)
  const current = example && examples[example]
  const [metric, setMetric] = useState<Metric>(current?.metric ?? (last.missingVerification.length ? 'M7' : 'M1'))
  const [view, setView] = useState<typeof views[number]>('alert')
  const focus = useRef<HTMLDivElement>(null)
  const context = current?.id ?? [rules.version, ...group.key, last.workflow].join('/')
  const queryTicket = signal.events.find(event => event.extra)?.ticket
  const samples: Partial<Record<Metric, string | undefined>> = {
    M4: queryTicket, M6: last.M6.missing[0] ?? last.M6.blocked[0], M7: last.missingVerification[0], M10: last.M10?.reopened[0],
  }
  const ticket = current?.ticket ?? samples[metric]
  const deltas = signal.changes.find(change => change.metric === metric)?.deltas
  const unknown = t('feedback.unknown')
  const selected = periods.map(p => cell(p, metric, unknown)).join(' → ')
  const showQueries = metric === 'M4' || example === 'queries'
  const traceable = !example && !report.gaps.length && !group.gaps?.length && report.decision !== 'extend'
    && periods.every(p => p.valid === rules.window && p.clockTrusted !== false && p.rows.every(row => row.refs.length))
  const [trend, setTrend] = useState(false)
  const recurring = traceable && metric === 'M4' && signal.recurring
  const regression = traceable && signal.regressions.some(change => change.metric === metric)
  const quality = !example && !report.gaps.includes('simulation') && metric === 'M7'
    && periods.some(p => p.missingVerification.length || p.M7.verified < p.M7.delivered)
  const rule = quality ? 'verification' : recurring && (!trend || !regression) ? 'recurrence' : regression ? 'trend' : undefined
  const advice = paused ? 'remedy' : showQueries && signal.recurring ? 'compare' : rule ? 'investigate' : 'supplement'
  return <>
    <Hint>{t('feedback.rules', rules)}</Hint>
    {signal.recurring && <p className="dt-banner">{t('feedback.recurrence')} {signal.affected}/{rules.window}</p>}
    {signal.regressions.length > 0 && <p className="dt-banner">{t('feedback.regression')}{signal.regressions.map(r => r.metric).join(', ')}</p>}
    <div className="dt-insight" ref={focus} tabIndex={-1}>
      <strong>{[context, metric, ticket].filter(Boolean).join(' · ')}</strong>
      <div className="dt-actions">{views.map(item => <Button key={item} size="sm" variant={item === view ? 'outline' : 'ghost'}
        aria-pressed={item === view} onClick={() => setView(item)}>{t(`feedback.${item}`)}</Button>)}</div>
      <div aria-live="polite">
        <div>{t(`feedback.${metric}`)} · {selected}</div>
        {deltas && <Hint>{t('feedback.change')}: {deltas.map(d => d === null ? unknown : `${d > 0 ? '+' : ''}${percent(d)}`).join(' / ')}</Hint>}
        {view === 'alert' && <>
          {last.missingVerification.length > 0 && <div className="dt-error">{t('feedback.missingVerification')}: {last.missingVerification.join(', ')}</div>}
          {showQueries && <>
            <Hint>{queryTicket ? t('feedback.correlated') : !signal.events.length && t('feedback.noReplay')}</Hint>
            {example === 'queries' && <Hint>{t('feedback.address')}</Hint>}
            {signal.events.length > 0 && <details><summary>{t('feedback.evidence')} · {signal.events.length}</summary>
              {signal.events.map(({ ticket, job, call, extra, terminal, trigger }, i) => <div key={i} className="dt-row-meta">
                {ticket} · {job} · {call} · {trigger} · {t(extra ? terminal ? 'feedback.repeat' : 'feedback.extra' : 'feedback.excluded')}
              </div>)}
            </details>}
          </>}
          {last.valid < 10 && <Hint>{t('feedback.supplement')}</Hint>}
        </>}
        {view === 'advice' && <Hint>{t(`feedback.${advice}`)}</Hint>}
        {view === 'history' && !rule && <Hint>{t('feedback.before')} {report.cuts?.join(' → ')}</Hint>}
        {recurring && regression && (view === 'advice' || view === 'history') && <div className="dt-actions">
          <Button size="sm" aria-pressed={!trend} onClick={() => setTrend(false)}>{t('feedback.repeated')}</Button>
          <Button size="sm" aria-pressed={trend} onClick={() => setTrend(true)}>{t('feedback.trend')}</Button>
        </div>}
        {rule && (view === 'history' || view === 'advice') && <FeedbackActions key={`${metric}-${view}-${rule}`} rule={rule} group={group}
          report={report} metric={metric} selected={selected} history={view === 'history'} paused={paused || quality} />}
        {view === 'definition' && <><Hint>{t(`feedback.def.${metric}`)}</Hint><Hint>{t('feedback.future')}</Hint>
          {(['F1', 'F2', 'F3', 'F4'] as const).map(key => <Hint key={key}>{t(`feedback.${key}`)}</Hint>)}</>}
      </div>
    </div>
    <table className="dt-metrics">
      <thead><tr><th scope="col">{t('feedback.metric')}</th>{labels.map(label => <th key={label} scope="col">{t(`feedback.${label}`)}</th>)}</tr></thead>
      <tbody>
        <tr><th scope="row">{t('feedback.coverage')}</th>{periods.map((p, i) => <td key={i}>{p.valid}/{p.total}</td>)}</tr>
        {metrics.map(item => <tr key={item}><th scope="row"><button type="button" className="dt-textlink" aria-pressed={metric === item}
          onClick={() => { setMetric(item); setView('alert'); focus.current?.focus() }}>{item} {t(`feedback.${item}`)}</button></th>
          {periods.map((p, i) => <td key={i}>{cell(p, item, unknown)}</td>)}</tr>)}
      </tbody>
    </table>
    <details open={periods.some(p => p.valid < 10 || p.immature.length)}>
      <summary>{t('feedback.gaps')}</summary>
      <Hint>{t('feedback.supplement')}</Hint>
      {periods.map((p, i) => <div key={i}>
        <strong>{t(`feedback.${labels[i]!}`)} · {p.workflow} · {p.valid}/10</strong>
        {(['missing', 'incomparable', 'unfinished', 'cancelled', 'overflow', 'immature', 'unattributed', 'missingVerification',
          'missingReview', 'escapes', 'incomplete'] as const).map(kind => p[kind]?.length ? <div key={kind}>
          {t(`feedback.${kind}`)}：{p[kind].join('、')}</div> : null)}
        {p.M6.blocked.length > 0 && <div>{t('feedback.blockedReview')}：{p.M6.blocked.join('、')}</div>}
        {p.M6.missing.length > 0 && <div>{t('feedback.absentReview')}：{p.M6.missing.join('、')}</div>}
        <Hint>{t('feedback.perJob')}: {p.M4.perJob ?? unknown} · {t('feedback.unknown')}: {p.unknownQueries ?? unknown}</Hint>
        <details><summary>{t('feedback.evidence')}</summary>
          {p.rows.map(row => <div className="dt-row-meta" key={row.ticket}>{row.ticket} · M5 {p.M5[row.ticket] == null ? unknown : percent(p.M5[row.ticket]!)} · {row.refs.join(', ')}</div>)}
        </details>
        {p.excluded?.map(row => <Hint key={row.ticket}>{[row.ticket, row.workflow, row.reason, ...row.issues ?? []].filter(Boolean).join(' · ')}</Hint>)}
      </div>)}
    </details>
  </>
}

function Results({ report, example }: { report: Report; example?: Example }) {
  const [index, setIndex] = useState(0)
  const group = report.groups[index]
  const { t } = usePanel()
  const { delivered, verified, paused } = reportSafety(report)
  return <>
    <p role={paused ? 'alert' : 'status'} className={paused ? 'dt-banner dt-danger' : 'dt-banner'}>
      {t(`feedback.${paused ? 'pause' : report.decision}`)} {[...report.violations, ...report.gaps, ...report.shortfalls]
        .filter(code => code !== 'simulation').map(code => {
          if (/^M(?:[1-9]|10|11)$/.test(code)) return code
          const key = `feedback.${code === 'coverage' ? 'gapCoverage' : code}` as DshSuperagentKey
          return t(Object.hasOwn(zh, key) ? key : 'feedback.unknown')
        }).join(' · ')}
    </p>
    {group && <>
      <strong>M7 · {t('feedback.all')} {delivered ? `${percent(verified / delivered)} (${verified}/${delivered})` : t('feedback.unknown')}</strong>
      {!!report.outside?.missingVerification.length && <div className="dt-error">{t('feedback.outside')}：{report.outside.missingVerification.join('、')}</div>}
      <div className="dt-actions"><label>{t('feedback.group')} <select value={index} onChange={event => setIndex(Number(event.target.value))}>
        {report.groups.map((item, i) => <option value={i} key={i}>{item.key.join(' · ')}</option>)}
      </select></label> {report.collector} · {group.periods[0].workflow} → {group.periods[2].workflow}</div>
      <Hint>{report.cuts?.join(' → ')}</Hint>
      <Cohort key={index} group={group} report={report} example={example} paused={paused} />
    </>}
    {!!report.unassigned?.length && <Hint>{t('feedback.unassigned')}: {report.unassigned.map(row => row.ticket).join(', ')}</Hint>}
    {!!report.unmatchedDefects?.length && <Hint>{t('feedback.unmatched')}: {report.unmatchedDefects.join(', ')}</Hint>}
    {report.deployments && <DeploymentAudit audit={report.deployments} />}
  </>
}

function Retrospective() {
  const { t, call } = usePanel()
  // Refresh on entry and tab return, not on every five-second overview poll.
  const { data, error, reload } = usePoll(() => call('GET retrospective'), [call], 300_000)
  const retry = (message: string) => <div className="dt-actions" role="status">
    <Hint>{message}</Hint>
    <Button variant="outline" size="sm" onClick={() => void reload()}>{t('retro.retry')}</Button>
  </div>
  if (error) return retry(t('retro.error'))
  if (!data) return <Hint>{t('loading')}</Hint>
  const { complete, partial, missing, failed, delivery, review, selfChecks, activity } = data
  const failure = failed > 0 && retry(t('retro.failed', { failed }))
  if (!complete && !partial && !missing) return failure || <Hint>{t('retro.empty')}</Hint>
  const reviewed = review.pass + review.fail
  const unknown = t('feedback.unknown')
  const duration = (ms: number | null) => ms === null ? unknown : `${ms / 1000} s`
  const stat = (label: string, value: number | string) => <span className="dt-stat">
    <span className="dt-stat-label">{label}</span> <span className="dt-stat-value">{value}</span>
  </span>
  return <>
    <Hint>{t('retro.scope')}</Hint>
    <div className="dt-stats">
      {stat(t('retro.complete'), complete)}
      {stat(t('retro.partial'), partial)}
      {stat(t('feedback.missing'), missing)}
    </div>
    {failure}
    {!complete && !delivery.count && !reviewed && !review.blocked && !selfChecks ? <Hint>{t('retro.noSamples')}</Hint> : <>
      <div className="dt-stats">
        {stat(t('retro.deliveries'), delivery.count)}
        {stat(t('feedback.M1'), duration(delivery.p50Ms))}
        {stat(t('feedback.M2'), duration(delivery.p90Ms))}
      </div>
      <div className="dt-stats">
        {stat(t('feedback.M6'), reviewed ? `${percent(review.pass / reviewed)} (${review.pass}/${reviewed})` : unknown)}
        {stat(t('feedback.blockedReview'), review.blocked)}
        {selfChecks && stat(t('retro.selfPassed'), selfChecks.passed)}
        {selfChecks && stat(t('retro.selfMissing'), selfChecks.missing)}
        {stat(t('feedback.absentReview'), complete + partial - reviewed - review.blocked - (selfChecks?.passed ?? 0) - (selfChecks?.missing ?? 0))}
      </div>
    </>}
    {activity && <>
      <Hint>{t('retro.observed', { count: activity.tickets, total: complete + partial })}</Hint>
      <div className="dt-stats">
        {stat(t('retro.stages'), `${activity.stages}/${activity.tickets}`)}
        {stat(t('retro.decisions'), `${activity.decisions}/${activity.tickets}`)}
        {stat(t('retro.selfWork'), activity.decisions ? activity.self : unknown)}
        {stat(t('retro.delegated'), activity.decisions ? activity.delegated : unknown)}
      </div>
      <div className="dt-stats">
        {stat(t('retro.sessions'), activity.sessions)}
        {stat(t('retro.runs'), activity.runs)}
        {stat(t('retro.roleUnknown'), activity.unknownRoleRuns)}
        {stat(t('retro.mismatch'), activity.comparableAttempts ? `${activity.differingAttempts}/${activity.comparableAttempts}` : unknown)}
      </div>
      {activity.runs > activity.unknownRoleRuns && <div className="dt-stats">
        {Object.entries(activity.roles).filter(([role]) => role !== 'unknown').map(([role, n]) =>
          <span key={role}>{stat(role, n)}</span>)}
      </div>}
    </>}
  </>
}

export function Feedback() {
  const { t } = usePanel()
  const input = useRef<HTMLInputElement>(null)
  const request = useRef(0)
  const [report, setReport] = useState<Report>()
  const [failed, setFailed] = useState(false)
  const [example, setExample] = useState<Example>()
  const reset = () => { request.current++; setReport(undefined); setFailed(false); setExample(undefined) }
  const simulate = (key: Example) => { reset(); setReport(demo(key)); setExample(key) }
  const read = async (file: File[]) => {
    reset()
    const stamp = request.current
    try {
      const result = await openReport(file)
      if (stamp === request.current) setReport(result)
    } catch { if (stamp === request.current) setFailed(true) }
  }
  return <section className="dt-feedback" aria-label={t('feedback.title')}>
    <h2 className="dt-block-title">{t('feedback.title')}<InfoTip text={t('retro.details')} /></h2>
    <Retrospective />
    <div className="dt-actions">
      <strong>{t('retro.trial')}</strong>
      <input hidden ref={input} aria-label={t('feedback.open')} type="file" multiple accept=".json,application/json" onChange={event => {
        const files = Array.from(event.target.files ?? [])
        event.target.value = ''
        if (files.length) void read(files)
      }} />
      <Button variant="outline" size="sm" onClick={() => input.current?.click()}>{t('feedback.open')}</Button>
      <Button size="sm" variant="ghost" onClick={() => simulate('queries')}>{t('feedback.demo')}</Button>
    </div>
    {failed && <p role="alert" className="dt-error">{t('feedback.error')}</p>}
    {report && <Modal className="dt-review-modal" open onClose={reset} closeLabel={t('close')}
      footer={<Button variant="outline" onClick={reset}>{t('close')}</Button>}
      title={`${t('feedback.title')} · ${t(report.gaps.includes('simulation') ? 'feedback.simulated' : 'feedback.local')}`}>
      <div className="dt-feedback dt-review">
        {example && <div className="dt-actions">{exampleKeys.map(key => <Button size="sm" key={key} aria-pressed={key === example}
          variant={key === example ? 'outline' : 'ghost'} onClick={() => simulate(key)}>
          {t(key === 'coverage' ? 'feedback.coverageCase' : `feedback.${key}`)}</Button>)}</div>}
        <Hint>{report.asOf}</Hint>
        <Results key={example ?? 'local'} report={report} example={example} />
      </div>
    </Modal>}
  </section>
}
