import { useEffect, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { delegationSessionId } from '../delegation-id.ts'

type Slots = Context['slots']
type Slot = Parameters<Slots['entries']>[0]
type Entry = ReturnType<Slots['entries']>[number] & { module?: string }
type ClientContext = Context & { sessions: ISessions }

interface NativeProps {
  sessionId: SessionId
  useSessions<T>(select: (state: SessionListState) => T): T
  useSessionStatus<T>(select: (status: ReadonlyMap<SessionId, unknown>) => T): T
}

const nativeModule = '@deepseek-ai/dsh-client-ui-subagent'
const surfaces = [
  { name: 'conversation.session.panel.section', id: 'subagents', showHistory: true },
  { name: 'conversation.session.panel.section.actions', key: 'subagents' },
  { name: 'conversation.session.panel.indicator', id: 'subagents.running' },
] as const

const hasRows = (state: SessionListState, sessionId: SessionId): boolean => {
  const values = state.projectionsBySession[sessionId]?.values as { subagentCatalog?: readonly unknown[] } | undefined
  return !!values?.subagentCatalog?.length
}

/** Keep the Worker panel, its scoped store, and the native subagent renderer; change only the catalog it reads. */
export function installDelegationPanel(ctx: ClientContext): void {
  const slots = ctx.slots
  for (const surface of surfaces) {
    // The slot IDs and registration ledger are the DSH 0.2.3 client contract. Older clients simply have no matching entry.
    const name = surface.name as Slot
    slots.inject(name, () => {
      let source: Entry | undefined
      let dispose: (() => void) | undefined
      const sync = () => {
        const next = slots.entries(name).find((entry: Entry) => entry.module === nativeModule
          && ('id' in surface ? entry.options.id === surface.id : entry.options.key === surface.key))
        if (next === source) return
        source = next
        dispose?.()
        dispose = undefined
        if (!next || typeof next.component !== 'function') return
        const Native = next.component as ComponentType<NativeProps>
        const render = (props: NativeProps) => {
          const workerId = props.sessionId
          const delegateId = workerId.startsWith('worker-') ? delegationSessionId(workerId) as SessionId : undefined
          const delegationLive = props.useSessionStatus(status => delegateId !== undefined && status.has(delegateId))
          const delegateRows = props.useSessions(state => delegateId !== undefined && hasRows(state, delegateId))
          const originalRows = props.useSessions(state => hasRows(state, workerId))
          useEffect(() => {
            if (delegateId !== undefined) void ctx.sessions.refreshProjections(delegateId).catch(() => {})
          }, [delegateId, delegationLive])
          if (!delegateId || !delegateRows) return <Native {...props} />
          return <>
            <Native {...props} sessionId={delegateId} />
            {'showHistory' in surface && originalRows && <Native {...props} />}
          </>
        }
        // Registration metadata is intentionally taken from the native entry so the host still supplies its store, locale and actions.
        dispose = slots.register({ ...next.options, name, priority: (next.options.priority ?? 0) - 1,
          store: next.store, locale: next.locale, inject: next.inject } as never, render as never)
      }
      const unsubscribe = slots.subscribe(name, sync)
      sync()
      return () => { unsubscribe(); dispose?.() }
    })
  }
}
