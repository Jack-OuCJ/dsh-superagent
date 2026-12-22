import { useRef, useState } from 'react'
import type { ApiRequest, ApiResponse } from '../app/api.ts'
import { incidentWindow } from '../feedback-history.ts'
import { Button, Input } from './controls.tsx'
import { fingerprint, openReport, periodIncident, reportSafety, type Group, type Report } from './feedback-report.ts'
import { usePanel } from './provider.tsx'
import { Hint } from './widgets.tsx'

type Decision = ApiRequest<'POST feedback/:id'>['body']
type Review = Extract<Decision, { action: 'review' }>
type Merge = Extract<Decision, { action: 'merge' }>
type History = ApiResponse<'GET feedback/:id'>['events']

const sampleIds = (group: Group) => Promise.all(group.periods.flatMap(p => p.rows.map(row => fingerprint(row.ticket))))

/** Match the trial to this implementation before interpreting pilot.py's decision. Never score the metrics again here. */
function compare(report: Report, original: Group, source: Report, merge: Merge, id: string, incident?: string) {
  const matches = report.groups.filter(g => JSON.stringify(g.key) === JSON.stringify(original.key))
  const group = matches[0]
  const cuts = report.cuts
  if (!group || matches.length !== 1 || !cuts || report.collector !== source.collector || report.gaps.includes('simulation')
    || group.periods[0].workflow !== original.periods[2].workflow) throw new Error('Incomparable report')
  const [base, first, last] = group.periods
  const old = new Set([...original.periods, base].flatMap(p => p.rows.map(row => row.ticket)))
  const trials = [...first.rows, ...last.rows]
  if (first.workflow !== merge.workflow || Date.parse(cuts[1]!) < Date.parse(merge.mergedAt)
    || !trials.some(row => row.refs.length) || trials.some(row => old.has(row.ticket))
    || new Set(trials.map(row => row.ticket)).size !== trials.length) return 'inactive'
  // Quality counts include excluded Tickets. A mixed trial cannot by itself attribute an incident to the new workflow.
  const mixed = (p: typeof first) => p.incomparable.length > 0 || p.excluded?.some(row => row.workflow !== merge.workflow)
  const qualityDrop = group.shortfalls?.some(m => m === 'M6' || m === 'M10')
  for (const p of [first, last]) {
    if (!periodIncident(p)) continue
    if (!mixed(p)) return 'rollback'
    // Unlike defect IDs, the approval gaps are Ticket IDs: attribute those even in a mixed period.
    const current = new Set(p.rows.map(row => row.ticket))
    for (const row of p.excluded ?? []) if (row.workflow === merge.workflow) current.add(row.ticket)
    if ([...p.missingVerification, ...p.missingReview, ...p.incomplete ?? []].some(ticket => current.has(ticket))) return 'rollback'
  }
  if (qualityDrop) return mixed(first) || mixed(last) ? 'watch' : 'rollback'
  if (reportSafety(report).paused) return 'watch'
  const failedAt = incident ?? (reportSafety(source).paused ? source.asOf : undefined)
  if (failedAt && (!report.history.includes(id) || Date.parse(cuts[0]!) <= Date.parse(failedAt))) return 'resample'
  if (report.decision === 'extend' || report.gaps.length || group.gaps?.length || Date.parse(cuts[3]!) > Date.parse(report.asOf)
    || group.periods.some((p, i) => p.valid < 10 || p.clockTrusted === false || p.immature.length || p.M11 === null
      || p.unattributed?.length || p.missing.length || p.unfinished.length || p.M6.missing.length
      || p.M7.rate === null || !p.M7.delivered || p.M6.rate === null || !p.M6.reviewed
      || p.M1 === null || p.M2 === null || p.M3 === null || p.M4.perTicket === null
      || (group.key[0] === 'bug' && p.M10?.rate == null)
      || p.rows.some(row => !row.refs.length || (i > 0 && p.M5[row.ticket] == null)))) return 'watch'
  return report.decision === 'expand' && !report.shortfalls.length && !group.shortfalls?.length ? 'retain' : 'adjust'
}

export function ReviewHistory({ events, id, report, group, evidence, busy, run }: {
  events: History; id: string; report: Report; group: Group; evidence: string; busy: boolean; run: (body: Decision) => Promise<boolean>
}) {
  const { t } = usePanel()
  const [version, setVersion] = useState('')
  const [workflow, setWorkflow] = useState('')
  const [mergedAt, setMergedAt] = useState('')
  const [preview, setPreview] = useState<Review | 'invalid'>()
  const request = useRef(0)
  const merge = events.findLast(event => event.action === 'merge')
  const input = (name: 'version' | 'workflow' | 'mergedAt', value: string, change: (s: string) => void) =>
    <Input aria-label={t(`feedback.${name}`)} placeholder={t(`feedback.${name}`)} value={value} maxLength={256} onChange={e => change(e.target.value)} />
  const register = <div className="dt-actions">
    {input('version', version, setVersion)}{input('workflow', workflow, setWorkflow)}{input('mergedAt', mergedAt, setMergedAt)}
    <Button variant="outline" disabled={busy || !version.trim() || !workflow.trim() || workflow.trim() === group.periods[2].workflow
      || !Number.isFinite(Date.parse(mergedAt)) || Date.parse(mergedAt) < Date.parse(report.asOf)} onClick={async () => {
      const incidentSamples = reportSafety(report).paused ? await sampleIds(group) : undefined
      if (await run({ incidentSamples, action: 'merge', version: version.trim(), workflow: workflow.trim(), mergedAt, evidence, asOf: report.asOf })) {
        request.current++; setPreview(undefined); setVersion(''); setWorkflow(''); setMergedAt('')
      }
    }}>{t('feedback.merge')}</Button>
  </div>
  if (!merge) return <><Hint>{t('feedback.manual')}</Hint>{register}</>
  const read = async (file: File) => {
    const token = ++request.current
    setPreview(undefined)
    try {
      const next = await openReport([file])
      const incident = incidentWindow(events)
      let verdict: Review['verdict'] = compare(next, group, report, merge, id, incident?.asOf)
      const matched = next.groups.find(g => JSON.stringify(g.key) === JSON.stringify(group.key))!
      const samples = await sampleIds(matched)
      const hash = await fingerprint(next)
      const favorable = verdict === 'retain' || verdict === 'adjust'
      if (favorable && (samples.some(key => incident?.samples.has(key)) || new Set(samples).size !== 30)) verdict = 'resample'
      if (token === request.current) setPreview({ action: 'review', version: merge.version, workflow: merge.workflow, verdict,
        samples, ...incident && (verdict === 'retain' || verdict === 'adjust') && { resampling: {
          incidentAt: incident.at, historyId: id, violations: next.violations, cuts: next.cuts!, decision: verdict === 'retain' ? 'expand' : 'hold',
        } },
        evidence: `${next.decision} · ${next.cuts!.join(' → ')} · ${hash}`, asOf: next.asOf })
    } catch { if (token === request.current) setPreview('invalid') }
  }
  const last = events.findLast(event => event.action === 'review' && event.version === merge.version)
  return <>
    <strong>{merge.version} · {merge.workflow} · {last?.action === 'review' ? t(`feedback.${last.verdict}`) : t('feedback.inactive')}</strong>
    <Hint>{t('feedback.nextReport')}</Hint>
    <label>{t('feedback.followup')} <input aria-label={t('feedback.followup')} type="file" accept=".json,application/json" disabled={busy}
      onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void read(file) }} /></label>
    {preview === 'invalid' ? <div role="alert">{t('feedback.mismatch')}</div> : preview && <div role="status">
      {preview.asOf} · {t(`feedback.${preview.verdict}`)} <Button variant="outline" disabled={busy}
        onClick={async () => { if (await run(preview)) setPreview(undefined) }}>{t('feedback.review')}</Button>
    </div>}
    <details><summary>{t('feedback.manual')}</summary>{register}</details>
  </>
}
