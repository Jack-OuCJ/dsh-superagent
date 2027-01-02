import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { CenterPull, CenterTicket, MergePreview } from '../app/api.ts'
import { caller } from './api.ts'
import type { CenterState } from './center-state.ts'
import { Icon } from './controls.tsx'
import { messages } from './provider.tsx'
import { errorText, type T } from './text.ts'

type Props = { ticket: CenterTicket; pull: CenterPull; expanded: boolean; view: CenterState; t: T }

function checks(pull: CenterPull, t: T) {
  const ci = pull.ci === 'SUCCESS' ? t('dispatchPassed') : pull.ci === 'FAILURE' || pull.ci === 'ERROR' ? t('dispatchCiFailed')
    : pull.ci === 'PENDING' || pull.ci === 'EXPECTED' ? t('dispatchChecking') : t('feedback.unknown')
  const review = pull.review === 'APPROVED' ? t('dispatchApproved') : pull.review === 'CHANGES_REQUESTED' ? t('dispatchChanges')
    : pull.review === 'REVIEW_REQUIRED' ? t('dispatchReviewRequired') : t('dispatchReviewUnknown')
  return <small className="dt-pull-status">{pull.ci === 'SUCCESS' && <Icon name="decision" size={14} />}CI {ci} · {review}</small>
}

export function PullRow({ ticket, pull, expanded, view, t }: Props) {
  const [confirming, setConfirming] = useState(false)
  const { repository, number } = pull
  const ref = `${repository} #${number}`
  const name = repository.split('/').at(-1)
  const ambiguous = ticket.pulls.some(other => other.repository !== repository && other.repository.split('/').at(-1) === name)
  const key = JSON.stringify([ticket.id, repository, number])
  const busy = view.busy.includes(key) || view.busy.includes(`${key}:review`)
  const active = ticket.stage !== 'ended' && pull.actionable && pull.state === 'open'
  const merge = ({ token, pull: preview }: MergePreview) => {
    setConfirming(false)
    void view.run(key, ref, async () => {
      const result = await caller(() => messages(t))('POST center/:id/merge', { id: ticket.id, body: { token, confirm: true } })
      if (!result || result.repository !== repository || result.number !== number || result.state !== 'merged') {
        throw new Error(result?.error || t('dispatchMergeUnknown'))
      }
      return { text: `${ref} · ${t('dispatchPull.merged')} ${preview.base}` }
    })
  }
  const review = () => view.run(`${key}:review`, ref, async () => {
    const result = await caller(() => messages(t))('POST center/:id/review', { id: ticket.id, body: { repository, number } })
    if (!result?.triggerId) throw new Error(t('dispatchReviewFailed'))
    return { text: `${ref} · ${t('dispatchReviewed')}` }
  })
  return <div className="dt-pull">
    <div className="dt-pull-line">
      <a href={pull.url} target="_blank" rel="noopener noreferrer" title={ref} aria-label={ref}>
        <Icon name="pull" />{expanded || ambiguous ? ref : `${name} #${number}`}<Icon name="external" size={12} />
      </a>
      {pull.state === 'open' ? checks(pull, t) : <small>{t(`dispatchPull.${pull.state}`)}</small>}
      {active && <button type="button" className="dt-choice dt-merge" aria-haspopup="dialog" disabled={busy}
        aria-label={`${t('dispatchMerge')}${t('labelSeparator')}${ref}`} onClick={() => setConfirming(true)}>
        <Icon name="pull" size={14} />{t('dispatchMerge')}</button>}
    </div>
    {pull.error && <p role="alert">{pull.error}</p>}
    {expanded && <>
      {pull.sha && <p><code>{pull.sha}</code></p>}
      {active && <button type="button" className="dt-choice" aria-label={`${t('dispatchReview')}${t('labelSeparator')}${ref}`}
        disabled={busy} onClick={review}>{t('dispatchReview')}</button>}
    </>}
    {active && confirming && <MergeDialog ticket={ticket} pull={pull} t={t} cancel={() => setConfirming(false)} merge={merge} />}
  </div>
}

function MergeDialog({ ticket, pull, t, cancel, merge }: Pick<Props, 'ticket' | 'pull' | 't'> & {
  cancel: () => void; merge: (snapshot: MergePreview) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  const [snapshot, setSnapshot] = useState<MergePreview>()
  const [failure, setFailure] = useState<string>()
  const { repository, number } = pull
  useLayoutEffect(() => {
    const element = dialog.current!
    const opener = document.activeElement
    element.showModal()
    const request = new AbortController()
    void caller(() => messages(t), request.signal)('POST center/:id/preview', { id: ticket.id, body: { repository, number } })
      .then(value => {
        if (request.signal.aborted) return
        const pr = value?.pull
        if (!value?.token || !pr || pr.repository !== repository || pr.number !== number || pr.state !== 'open'
          || !pr.actionable || !pr.sha || !pr.head || !pr.base) throw new Error(pr?.error || t('dispatchPreviewFailed'))
        setSnapshot(value)
      })
      .catch(error => { if (!request.signal.aborted) setFailure(errorText(error)) })
    return () => {
      request.abort()
      element.close()
      if (opener instanceof HTMLElement) opener.focus({ preventScroll: true })
    }
  }, [ticket.id, repository, number])
  const pr = snapshot?.pull
  return <dialog ref={dialog} className="dt-merge-dialog" aria-labelledby={title} onCancel={cancel}>
    <h2 id={title}>{t('dispatchMergeTitle')}</h2>
    <div><strong>{repository} #{number}</strong>
      {pr && <>
        <p><code>{pr.head}</code> → <code>{pr.base}</code></p>
        <p>SHA <code>{pr.sha}</code></p>
        {checks(pr, t)}
      </>}
    </div>
    {failure ? <p role="alert">{failure}</p> : !pr ? <p role="status">{t('dispatchLoading')}</p>
      : <p>{t('dispatchMergeScope', { base: pr.base! })}</p>}
    <footer>
      <button type="button" className="dt-choice" onClick={cancel}>{t('cancel')}</button>
      {snapshot && <button type="button" className="dt-choice dt-primary" onClick={event => {
        if (event.nativeEvent.isTrusted && dialog.current?.open) merge(snapshot)
      }}>{t('dispatchConfirmMerge')}</button>}
    </footer>
  </dialog>
}
