import { cleanupSettings } from '../cleanup-settings.ts'
import { useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import type { CleanupSettings, Row } from '../app/cleanup.ts'
import { usePoll } from './api.ts'
import { Button, DisclosureRow, Icon, Input, Modal, Switch } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { Field, Fields } from './settings-kit.tsx'
import { fullTime, valueLabel } from './text.ts'
import { Hint, LoadState } from './widgets.tsx'

const hours = ['cacheHours', 'completedHours', 'stoppedHours', 'archiveHours', 'intervalHours'] as const
function size(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let index = 0
  while (bytes >= 1024 && index < units.length - 1) { index++; bytes /= 1024 }
  return `${Number(bytes.toFixed(2))} ${units[index]}`
}
function Rows({ rows, title }: { rows: Row[]; title?: string }) {
  const { t } = usePanel()
  return <section className="dt-section">
    {title && <h3 className="dt-section-title">{title} · {rows.length}</h3>}
    {!rows.length && <Hint>{t('none')}</Hint>}
    <ul className="dt-timeline">{rows.map((row, index) => <li className="dt-event" key={index}>
      <div className="dt-event-text">{row.manual && `${t('manualAudit')} · `}{row.ticket} · {valueLabel(t, 'outcome', row.status)} · {t(`cleanup.${row.action}`)} · {t(`cleanup.${row.result}`)}</div>
      <div className="dt-row-meta">{fullTime(row.at, t('lang'))} · {t('cleanupEnded', { time: fullTime(row.endedAt, t('lang')) || t('empty') })}</div>
      <div className="dt-row-meta">{row.directory}{row.target && row.target !== row.directory && ` → ${row.target}`}</div>
      <div className="dt-row-meta">{t(row.result === 'planned' ? 'cleanupEstimate' : 'cleanupRecorded', {
        total: row.totalBytes ? size(row.totalBytes) : t('empty'), size: size(row.bytes),
      })}</div>
      {row.reason && <div className="dt-event-text">{row.reason}</div>}
    </li>)}</ul>
  </section>
}
function Preview({ rows }: { rows: Row[] }) {
  const { t } = usePanel()
  const total = rows.reduce((sum, row) => sum + row.totalBytes, 0)
  const planned = rows.filter(row => row.result === 'planned')
  const estimate = planned.reduce((sum, row) => sum + row.bytes, 0)
  const protectedRows = rows.filter(row => row.result === 'protected')
  const others = rows.filter(row => row.result !== 'protected' && row.result !== 'planned')
  return <div className="dt-form">
    <section className="dt-section">
      <strong>{t('cleanupCount', { count: planned.length, protected: protectedRows.length })}</strong>
      <div>{t('cleanupEstimate', { total: total ? size(total) : t('empty'), size: size(estimate) })}</div>
      <Hint>{t('cleanupShared')}</Hint>
    </section>
    {!!planned.length && <Rows rows={planned} />}
    {!!others.length && <Rows rows={others} />}
    {!!protectedRows.length && <Rows title={t('cleanup.protected')} rows={protectedRows} />}
  </div>
}

type ManualItems = ApiResponse<'GET cleanup/manual'>['items']
function ManualCleanup({ reload }: { reload: () => Promise<void> }) {
  const { t, call } = usePanel()
  const [items, setItems] = useState<ManualItems>()
  const [selected, setSelected] = useState(new Set<string>())
  const [expandedDays, setExpandedDays] = useState(new Set<string>())
  const [preview, setPreview] = useState<ApiResponse<'POST cleanup/manual/preview'>>()
  const [accepted, setAccepted] = useState(false)
  const [results, setResults] = useState<Row[]>()
  const canConfirm = preview?.token && preview.rows.some(row => row.result === 'planned')
  const { busy, run } = useAction(async () => {
    if (preview) {
      if (!accepted || !canConfirm) return
      setAccepted(false)
      try {
        setResults((await call('POST cleanup/manual/run', { body: { token: preview.token, confirm: true } })).rows)
      } finally { setPreview(undefined) }
      await reload()
    } else if (!items) setItems((await call('GET cleanup/manual')).items)
    else setPreview(await call('POST cleanup/manual/preview', { body: { tickets: [...selected] } }))
  })
  function toggle(group: ManualItems, checked: boolean) {
    const next = new Set(selected)
    for (const { ticket } of group) checked ? next.add(ticket) : next.delete(ticket)
    setSelected(next)
  }
  function toggleDay(day: string) {
    const next = new Set(expandedDays)
    if (!next.delete(day)) next.add(day)
    setExpandedDays(next)
  }
  function close() {
    if (busy) return
    setAccepted(false)
    setResults(undefined)
    setItems(undefined)
    setSelected(new Set())
    setExpandedDays(new Set())
    setPreview(undefined)
  }
  return <>
    <div className="dt-danger-zone">
      <Hint>{t('manualHint')}</Hint>
      <Button variant="outline" disabled={busy} onClick={() => void run()}>{t('manualDelete')}</Button>
    </div>
    {results ? <Modal open className="dt-cleanup-modal" title={t('cleanupResult')} closeLabel={t('close')} onClose={close}>
      <Rows rows={results} />
    </Modal> : items && <Modal open key={preview ? 'preview' : 'select'} className="dt-cleanup-modal" closeLabel={t('close')} onClose={close}
      title={t(preview ? 'manualPreview' : 'manualDelete')} description={preview ? undefined : t('manualSelect')}
      footer={<>
        {busy && <span role="status">{t('cleanupScanning')}</span>}
        {preview ? <>
          <Button disabled={busy} onClick={() => { setPreview(undefined); setAccepted(false) }}>{t('manualBack')}</Button>
          {canConfirm && <Button className="dt-manual-confirm" variant="outline" disabled={busy || !accepted}
            onClick={() => void run()}>{t('manualConfirm')}</Button>}
        </> : <>
          {!busy && <span className="dt-row-meta" role="status">{t('manualSelected', { count: selected.size })}</span>}
          <Button disabled={busy} onClick={close}>{t('cancel')}</Button>
          <Button variant="primary" disabled={busy || !selected.size} onClick={() => void run()}>{t('manualPreview')}</Button>
        </>}
      </>}>
      {preview ? <div className="dt-form">
        {canConfirm && <p className="dt-banner dt-danger">{t('manualRisk')}</p>}
        <Preview rows={preview.rows} />
        {canConfirm && <label className="dt-row-title">
          <input type="checkbox" disabled={busy} checked={accepted} aria-label={t('manualAccept')} onChange={event => setAccepted(event.target.checked)} />
          {t('manualAccept')}
        </label>}
      </div> : <div className="dt-form">
        {!items.length && <Hint>{t('none')}</Hint>}
        {[...Map.groupBy(items, item => item.day)].sort(([a], [b]) => b.localeCompare(a)).map(([day, group]) => {
          const count = group.filter(item => selected.has(item.ticket)).length
          const expanded = expandedDays.has(day)
          return <section className="dt-section" key={day}>
            <div className="dt-switch-row">
              {day && <label className="dt-row-title">
                <input type="checkbox" disabled={busy} checked={count === group.length} aria-label={t('manualDay', { day })}
                  ref={box => { if (box) box.indeterminate = count > 0 && count < group.length }}
                  onChange={event => toggle(group, event.target.checked)} />{t('manualSelectAll')}
              </label>}
              <button type="button" className="dt-row-title dt-manual-day" aria-expanded={expanded} onClick={() => toggleDay(day)}>
                {day || t('manualUnknown')}<Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
              </button>
              <span className="dt-row-meta">{count} / {group.length}</span>
            </div>
            {expanded && group.map(item => <label key={item.ticket} className="dt-row dt-link">
              <input type="checkbox" disabled={busy} checked={selected.has(item.ticket)} aria-label={`${item.title} · ${item.ticket}`}
                onChange={event => toggle([item], event.target.checked)} />
              <span className="dt-row-main"><span className="dt-event-text">{item.title} · {item.ticket}</span>
                <span className="dt-row-meta">{item.directory}</span></span>
            </label>)}
          </section>
        })}
      </div>}
    </Modal>}
  </>
}

type Intent = 'preview' | 'save' | 'run'
function CleanupForm({ saved, history, reload }: { saved: CleanupSettings; history: Row[]; reload: () => Promise<void> }) {
  const { t, call, notify } = usePanel()
  const [settings, setSettings] = useState(saved)
  const changed = saved.enabled !== settings.enabled || hours.some(key => saved[key] !== settings[key])
  const { error } = cleanupSettings(settings)
  const invalid = error && t(error)
  const [preview, setPreview] = useState<{ intent: Intent; token: string; rows: Row[] }>()
  const [results, setResults] = useState<Row[]>()
  const [expanded, setExpanded] = useState(false)
  const { busy, run } = useAction(async (intent: Intent, token?: string) => {
    setPreview(undefined)
    if (intent === 'run' && token) {
      setResults((await call('POST cleanup/run', { body: { token } })).rows)
      await reload()
    } else if (intent === 'save' && (!settings.enabled || token)) {
      await call('POST cleanup/save', { body: { settings, ...token ? { token } : {} } })
      notify(t('saved'))
      await reload()
    } else {
      setPreview({ intent, ...await call('POST cleanup/preview', { body: { settings } }) })
    }
  })
  return <>
    <Fields disabled={busy || !!preview || !!results}>
      <div className="dt-switch-row">{t('cleanupAuto')}<Switch label={t('cleanupAuto')} checked={settings.enabled}
        onChange={enabled => setSettings({ ...settings, enabled })} /></div>
      <Hint>{t('cleanupHint')}</Hint>
      <div className="dt-grid3">{hours.map(key => <Field key={key} label={t(`cleanup.${key}`)}>
        <Input type="number" required min={1} value={settings[key] || ''}
          onChange={event => setSettings({ ...settings, [key]: Number(event.target.value) })} />
      </Field>)}</div>
      {invalid && <p className="dt-error" role="alert">{invalid}</p>}
      {changed && <Hint>{t(saved.enabled ? 'cleanupPendingOn' : 'cleanupPendingOff')}</Hint>}
      <div className="dt-actions">
        <Button variant="outline" disabled={!!invalid} onClick={() => void run('preview')}>{t('cleanupPreview')}</Button>
        <Button variant="outline" disabled={!!invalid} onClick={() => void run('run')}>{t('cleanupRun')}</Button>
        {changed && <Button onClick={() => setSettings(saved)}>{t('discard')}</Button>}
        <Button disabled={!changed || !!invalid} variant="primary" onClick={() => void run('save')}>{t('cleanupSave')}</Button>
      </div>
    </Fields>
    <ManualCleanup reload={reload} />
    <DisclosureRow icon={<Icon name="history" />} title={t('cleanupHistory')} open={expanded} onToggle={() => setExpanded(!expanded)}>
      <Rows rows={history} />
    </DisclosureRow>
    {busy && <p className="dt-hint" role="status">{t('cleanupScanning')}</p>}
    {preview && <Modal open className="dt-cleanup-modal" title={t('cleanupPreview')} closeLabel={t('close')} onClose={() => setPreview(undefined)}
      footer={preview.intent === 'preview' ? undefined : <>
        <Button onClick={() => setPreview(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={!preview.token || (preview.intent === 'run' && !preview.rows.some(r => r.result === 'planned'))}
          onClick={() => void run(preview.intent, preview.token)}>{t(preview.intent === 'run' ? 'cleanupConfirm' : 'cleanupSaveConfirm')}</Button>
      </>}>
      <div className="dt-section">
        {preview.intent === 'save' && <p className="dt-banner">{t('cleanupSaveScope', { hours: settings.intervalHours })}</p>}
        {preview.intent === 'run' && <p className="dt-banner dt-danger">{t('cleanupRunScope')}</p>}
        <Preview rows={preview.rows} />
      </div>
    </Modal>}
    {results && <Modal open className="dt-cleanup-modal" title={t('cleanupResult')} closeLabel={t('close')} onClose={() => setResults(undefined)}>
      <Rows rows={results} />
    </Modal>}
  </>
}
// Archive reads never navigate to or activate a DSH Session. Only fetch messages for the selected Ticket.
function ArchivedWorkers() {
  const { t, call, navigate } = usePanel()
  const { data, error } = usePoll(() => call('GET cleanup/archives'), [call], 30_000)
  const [conversation, setConversation] = useState<ApiResponse<'GET cleanup/archives/:id'> & { ticket: string }>()
  const { busy, run } = useAction(async (ticket: string, before?: number) => {
    const page = await call('GET cleanup/archives/:id', { id: ticket, query: { before } })
    setConversation(current => {
      if (before === undefined) return { ticket, ...page }
      if (current?.ticket !== ticket) return current
      return { ticket, before: page.before, items: [...page.items, ...current.items] }
    })
  })
  if (!data || error) return <LoadState error={error} loading={!error} />
  const selected = data.items.find(item => item.ticket === conversation?.ticket)
  return <>
    {!data.items.length && <Hint>{t('none')}</Hint>}
    <ul className="dt-list">{data.items.map(({ ticket, title }) => <li className="dt-row" key={ticket}>
      <div className="dt-row-main"><div className="dt-event-text">{title}</div><div className="dt-row-meta">{ticket}</div></div>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(ticket)}>{t('cleanupConversation')}</Button>
    </li>)}</ul>
    {conversation && selected && <Modal open className="dt-cleanup-modal" title={t('cleanupReadOnly')} description={selected.title}
      closeLabel={t('close')} onClose={() => setConversation(undefined)}
      footer={<Button variant="outline" onClick={() => navigate({ page: 'execution', id: selected.ticket })}>{t('openTicket')}</Button>}>
      {conversation.before !== null && <Button disabled={busy} onClick={() => void run(selected.ticket, conversation.before!)}>
        {t('cleanupEarlier')}
      </Button>}
      {!conversation.items.length && <Hint>{t('none')}</Hint>}
      <ol className="dt-timeline">{conversation.items.map(({ role, text }, index) => <li className="dt-event" key={index}>
        <div className="dt-row-meta">{t(`cleanup.${role}`)}</div><div className="dt-event-text">{text}</div>
      </li>)}</ol>
    </Modal>}
  </>
}

export function Cleanup() {
  const { t, call } = usePanel()
  const [archives, setArchives] = useState(false)
  const { restarts } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET cleanup'), [call, restarts], 30_000)
  return <section className="dt-form dt-block">
    <h2 className="dt-block-title">{t('cleanup')}</h2>
    {data && !error ? <CleanupForm key={JSON.stringify(data.settings)} saved={data.settings} history={data.history} reload={reload} />
      : <LoadState loading={!error} error={error} />}
    <DisclosureRow icon={<Icon name="message" />} title={t('cleanupArchives')} open={archives} onToggle={() => setArchives(!archives)}>
      <ArchivedWorkers />
    </DisclosureRow>
  </section>
}
