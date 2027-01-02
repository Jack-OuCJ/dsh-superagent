import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { ISessions, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Context } from '@deepseek-ai/cordis'
import { openKnownSession } from '../navigation.ts'
import { ApiError, caller, usePoll } from './api.ts'
import { Icon } from './controls.tsx'
import { PinIcon } from './dispatcher-icons.tsx'
import { DispatcherRows } from './dispatcher-rows.tsx'
import { useCenterState } from './center-state.ts'
import { messages } from './provider.tsx'
import type { T } from './text.ts'
import styles from './dispatcher-panel.css?raw'

interface Props {
  sessionId: SessionId
  useSessions<V>(select: (state: SessionListState) => V): V
  t: T
  ctx: Context & { sessions: ISessions }
}

export function DispatcherPanel(props: Props) {
  return <Tickets key={props.sessionId} {...props} />
}

function Tickets({ sessionId, t, ctx, useSessions }: Props) {
  const view = useCenterState(ctx)
  const history = view.group('ended')
  const entry = useRef<HTMLButtonElement>(null)
  const [host, setHost] = useState<HTMLElement>()
  const { pinned } = view
  const findHost = () => {
    const body = entry.current?.closest('[data-slot="main.conversation"]')?.querySelector<HTMLElement>('[data-conversation-content]')
    if (body?.dataset.conversationSession === sessionId) setHost(body)
  }
  const [failed, setFailed] = useState(false)
  const pending = useRef<AbortController>()
  useLayoutEffect(() => () => pending.current?.abort(), [host])
  const open = !!host
  const listed = useSessions(state => open && state.phase === 'ready' ? state.byId : undefined)
  // Our required uiWorkspace service itself requires workspaces for its entire lifetime.
  const workspaces = ctx.get('workspaces')!.list
  const subscribe = useCallback((notify: () => void) => workspaces.subscribe(notify), [workspaces])
  const archived = useSyncExternalStore(subscribe, () => open ? workspaces.getSnapshot().archivedSessionIds : undefined)
  const detail = !open ? '0' : history.expanded ? '1' : 'open'
  const { data, error } = usePoll(async signal => {
    const call = caller(() => messages(t), signal)
    try {
      return await call('GET center', { query: { detail } })
    } catch (failure) {
      if (failure instanceof ApiError && [401, 403].includes(failure.status)) return null
      throw failure
    }
  }, [sessionId, detail, view.revision])
  const denied = data === null
  useLayoutEffect(() => {
    if (denied) { setHost(undefined); view.reset() }
    else if (pinned) findHost()
  }, [denied, pinned, sessionId])
  useLayoutEffect(() => {
    if (open && history.expanded && data && !data.partial && data.total === data.open) history.toggle()
  }, [open, data, history.expanded])
  if (denied) return null
  const openSession = (id: string) => {
    pending.current?.abort()
    const request = pending.current = new AbortController()
    setFailed(false)
    void openKnownSession(ctx.sessions, id as SessionId, target => {
      if (workspaces.getSnapshot().archivedSessionIds.includes(target)) return setFailed(true)
      ctx.uiWorkspace.openSession(target)
    }, request.signal)
      .catch(() => { if (!request.signal.aborted) setFailed(true) })
  }
  const pinLabel = t(pinned ? 'dispatchUnpin' : 'dispatchPin')
  const close = () => { setHost(undefined); view.update({ pinned: false }); setFailed(false); entry.current?.focus() }
  return <>
    <style>{styles}</style>
    <button ref={entry} type="button" className="dt-dispatch-button" aria-expanded={open} onClick={open ? close : findHost}
      title={t(error ? 'dispatchFailed' : !data ? 'dispatchLoading' : 'dispatchProgress')}>
      {t('dispatchTickets')} {error ? '!' : !data ? '…' : data.open}
      {!error && !!data?.person && <span> · {t('dispatchPending')} {data.person}</span>}
      {!error && data?.partial && <span> · {t('dispatchPartial')}</span>}
    </button>
    {host && createPortal(<aside className="dt-dispatch-panel" data-pinned={pinned} aria-label={t('dispatchProgress')}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.currentTarget.querySelector('dialog[open]')) return
        event.stopPropagation(); event.preventDefault(); close()
      }}>
      <div className="dt-dispatch-toolbar">
        <strong>{t('dispatchProgress')}</strong><small>{t('dispatchAll')}</small>
        <button type="button" aria-label={pinLabel} title={pinLabel} aria-pressed={pinned} onClick={() => view.update({ pinned: !pinned })}>
          <PinIcon pinned={pinned} />
        </button>
        <button type="button" aria-label={t('dispatchClose')} title={t('dispatchClose')} onClick={close}>
          <Icon name="close" size={19} />
        </button>
      </div>
      <div className="dt-dispatch-body">
        {failed && <p role="alert">{t('dispatchOpenFailed')}</p>}
        {!error && data?.partial && <p role="status">{t('dispatchPartialHint')}</p>}
        {error || !data?.tickets ? <p role="status">{t(error ? 'dispatchFailed' : 'dispatchLoading')}
          {error && history.expanded && <button type="button" onClick={history.toggle}>
            {t('collapse')} {t('ticketFilter.ended')}
          </button>}
        </p>
          : data.partial && !data.total ? null
          : <DispatcherRows view={view} tickets={data.tickets} person={data.person} endedCount={data.total - data.open} t={t} openSession={openSession}
              sessionTitle={id => listed?.[id as SessionId]?.title || listed?.[id as SessionId]?.displayTitle || id}
              canOpen={id => !!listed?.[id as SessionId] && !archived?.includes(id as SessionId)} />}
      </div>
      {!error && data?.tickets && !!view.notices.length && <div className="dt-dispatch-notices">
        {view.notices.map(notice => <div key={notice.key} className="dt-dispatch-notice" role={notice.failed ? 'alert' : 'status'}>
          <Icon name={notice.failed ? 'alert' : 'decision'} /> <span>{notice.text}</span>
          {notice.dispatcherId && <button type="button" onClick={() => openSession(notice.dispatcherId!)}>{t('dispatchMessage')}</button>}
          <button type="button" aria-label={t('dismiss')} onClick={() => view.dismiss(notice.key)}><Icon name="close" /></button>
        </div>)}
      </div>}
    </aside>, host)}
  </>
}
