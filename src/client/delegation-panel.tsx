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
const delegationActivity = 'dsh-superagent-delegation'

interface Snapshot<T> { getSnapshot(): T; subscribe(listener: () => void): () => void }
interface Activity {
  id: string
  title(): string
  order?: number
  observe(id: SessionId): Snapshot<readonly unknown[]>
}
interface ActivityHub {
  register(activity: Activity): () => void
  // The RC hub exposes this ledger, but a register-only implementation cannot supply native observations.
  registeredActivities?: Snapshot<readonly Activity[]>
}
const noRows: readonly unknown[] = []
const empty: Snapshot<readonly unknown[]> = { getSnapshot: () => noRows, subscribe: () => () => {} }

/** Mirror one contribution across load order and HMR. A registration can synchronously notify its own ledger. */
function mirror<T>(subscribe: (listener: () => void) => () => void, find: () => T | undefined, mount: (source: T) => () => void) {
  let source: T | undefined, release: (() => void) | undefined
  const sync = () => {
    const next = find()
    if (next === source) return
    source = next
    release?.()
    release = next ? mount(next) : undefined
  }
  const unsubscribe = subscribe(sync)
  try { sync() } catch (error) { unsubscribe(); throw error }
  return () => { unsubscribe(); release?.() }
}

/** RC renders activities itself. Keep the direct Worker history and borrow the host's observations,
 * icon and row actions for the independent root, preserving each child's actual parent address. */
export function installDelegationActivity(ctx: ClientContext, title: () => string): void {
  ctx.inject(['sessionPanelActivities', 'slots'], scope => {
    const hub = scope.get('sessionPanelActivities') as ActivityHub | undefined
    const ledger = hub?.registeredActivities
    if (typeof ledger?.getSnapshot !== 'function' || typeof ledger.subscribe !== 'function' || typeof hub?.register !== 'function') return
    scope.effect(() => mirror(listener => ledger.subscribe(listener),
      () => ledger.getSnapshot().find(entry => entry.id === 'subagents' && typeof entry.observe === 'function'),
      native => hub.register({
        id: delegationActivity, title, order: native.order,
        observe(worker) {
          if (!worker.startsWith('worker-')) return empty
          const root = delegationSessionId(worker) as SessionId
          const observations = native.observe(root)
          const ownsRoot = () => {
            const summary = ctx.sessions.list.getSnapshot().byId[root] as { parentId?: string; origin?: string } | undefined
            return summary?.parentId === worker && summary.origin === 'side'
          }
          return {
            getSnapshot: () => ownsRoot() ? observations.getSnapshot() : noRows,
            subscribe(listener) {
              // Wait for list discovery before refreshing a cold root. Missing reads are cached by the RC client.
              let known = false
              const update = () => {
                const found = ownsRoot()
                if (found && !known) {
                  known = true
                  void ctx.sessions.refreshProjections(root).catch(() => {})
                }
                known = found
                listener()
              }
              const detach = observations.subscribe(update)
              update()
              return detach
            },
          }
        },
      })), 'dsh-superagent: delegated Session activity')
    for (const suffix of ['icon', 'item.actions']) {
      const name = `conversation.session.panel.activity.${suffix}` as Slot
      const slots = scope.slots
      slots.inject(name, () => mirror(listener => slots.subscribe(name, listener),
        () => slots.entries(name).find((entry: Entry) => entry.module === nativeModule && entry.options.key === 'subagents'),
        entry => slots.register({ name, key: delegationActivity, store: entry.store, locale: entry.locale, inject: entry.inject } as never,
          entry.component as never)))
    }
  })
}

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
    slots.inject(name, () => mirror(listener => slots.subscribe(name, listener),
      () => slots.entries(name).find((entry: Entry) => entry.module === nativeModule && typeof entry.component === 'function'
        && ('id' in surface ? entry.options.id === surface.id : entry.options.key === surface.key)),
      next => {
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
        return slots.register({ ...next.options, name, priority: (next.options.priority ?? 0) - 1,
          store: next.store, locale: next.locale, inject: next.inject } as never, render as never)
      }))
  }
}
