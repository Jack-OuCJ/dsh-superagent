import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { ISessions, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Context } from '@deepseek-ai/cordis'
import { openKnownSession } from '../navigation.ts'
import { ApiError, caller, usePoll } from './api.ts'
import { Icon } from './controls.tsx'
import { PinIcon } from './dispatcher-icons.tsx'
import { DispatcherRows, useDispatcherExpansion } from './dispatcher-rows.tsx'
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
  const { sessionId, useSessions } = props
  const dispatcher = useSessions(state => {
    const row = state.byId[sessionId] as { projectionValues?: { agentPreset?: string }; parentId?: string } | undefined
    return !row?.parentId && row?.projectionValues?.agentPreset === 'dsh-superagent-dispatcher'
  })
  // usePoll retains its previous data during a reload. Never share it across Sessions.
  return dispatcher ? <Tickets key={sessionId} {...props} /> : null
}

function Tickets({ sessionId, t, ctx, useSessions }: Props) {
  const expansion = useDispatcherExpansion()
  const [host, setHost] = useState<HTMLElement>()
  const [pinned, setPinned] = useState(false)
  const [failed, setFailed] = useState(false)
  const pending = useRef<AbortController>()
  useLayoutEffect(() => () => pending.current?.abort(), [host])
  const open = !!host
  const listed = useSessions(state => open && state.phase === 'ready' ? state.byId : undefined)
  // Our required uiWorkspace service itself requires workspaces for its entire lifetime.
  const workspaces = ctx.get('workspaces')!.list
  const subscribe = useCallback((notify: () => void) => workspaces.subscribe(notify), [workspaces])
  const archived = useSyncExternalStore(subscribe, () => open ? workspaces.getSnapshot().archivedSessionIds : undefined)
  const detail = !open ? '0' : expansion.history ? '1' : 'open'
  const { data, error } = usePoll(async signal => {
    const call = caller(() => messages(t), signal)
    try {
      return await call('GET dispatchers/:id/progress', { id: sessionId, query: { detail } })
    } catch (failure) {
      // Adoption preserves the preset. Retain that identity across outages until a successful read.
      if (failure instanceof ApiError && failure.status === 410) return null
      throw failure
    }
  }, [sessionId, detail])
  const adopted = data === null
  useLayoutEffect(() => {
    if (adopted) { setHost(undefined); setPinned(false) }
    // A reopened last ticket removes the disclosure; don't keep polling invisible history.
    if (adopted || data && data.total === data.open) expansion.setHistory(false)
  }, [adopted, data, expansion.setHistory])
  if (adopted) return null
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
  const close = () => { setHost(undefined); setPinned(false); setFailed(false) }
  const toggle = (button: HTMLElement) => {
    if (open) return close()
    // Leave the native chat aside to the Session panel. Portal beside the resident scrollport,
    // scoped to this occurrence, so neither the transcript nor the composer is reparented.
    const body = button.closest('[data-slot="main.conversation"]')?.querySelector<HTMLElement>('[data-conversation-content]')
    if (body?.dataset.conversationSession === sessionId) setHost(body)
  }
  return <>
    <style>{styles}</style>
    <button type="button" className="dt-dispatch-button" aria-expanded={open} onClick={event => toggle(event.currentTarget)}
      title={t(error ? 'dispatchFailed' : !data ? 'dispatchLoading' : 'dispatchProgress')}>
      {t('dispatchTickets')} {error ? '!' : !data ? '…' : data.open || (data.total ? '✓' : 0)}
      {!error && !!data?.person && <span> · {t('dispatchPerson')} {data.person}</span>}
    </button>
    {host && createPortal(<aside className="dt-dispatch-panel" data-pinned={pinned} aria-label={t('dispatchProgress')}>
      <div className="dt-dispatch-toolbar">
        <strong>{t('dispatchProgress')}</strong>
        <button type="button" aria-label={pinLabel} title={pinLabel} aria-pressed={pinned} onClick={() => setPinned(!pinned)}>
          <PinIcon pinned={pinned} />
        </button>
        <button type="button" aria-label={t('dispatchClose')} title={t('dispatchClose')} onClick={close}>
          <Icon name="close" size={19} />
        </button>
      </div>
      <div className="dt-dispatch-body">
        {failed && <p role="alert">{t('dispatchOpenFailed')}</p>}
        {error || !data?.tickets ? <p role="status">{t(error ? 'dispatchFailed' : 'dispatchLoading')}
          {error && expansion.history && <button type="button" onClick={() => expansion.setHistory(false)}>
            {t('collapse')} {t('ticketFilter.ended')}
          </button>}
        </p>
          : <DispatcherRows {...expansion} tickets={data.tickets} endedCount={data.total - data.open} t={t} openSession={openSession}
              canOpen={id => !!listed?.[id as SessionId] && !archived?.includes(id as SessionId)} />}
      </div>
    </aside>, host)}
  </>
}
