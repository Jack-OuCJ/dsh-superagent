import { useState, useSyncExternalStore } from 'react'
import { errorText } from './text.ts'

type Notice = { text: string; dispatcherId?: string; failed?: boolean }

// A session change can remount the entire header. Keep view state in the owner plugin
// instance, not in browser storage, and never cache a previous session's API response.
function initial() {
  return { pinned: false, folded: ['idle', 'ended'], expanded: [] as string[], reasons: [] as string[],
    drafts: new Map<string, string>(), editing: undefined as string | undefined,
    busy: [] as string[], notices: [] as (Notice & { key: string })[], revision: 0, owner: {} }
}

type State = ReturnType<typeof initial>
function createStore() {
  let state = initial()
  const listeners = new Set<() => void>()
  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    update(patch: Partial<State>) {
      state = { ...state, ...patch }
      for (const listener of listeners) listener()
    },
  }
}

const stores = new WeakMap<object, ReturnType<typeof createStore>>()

export function useCenterState(owner?: object) {
  const [store] = useState(() => {
    if (!owner) return createStore()
    const existing = stores.get(owner)
    if (existing) return existing
    const next = createStore()
    stores.set(owner, next)
    return next
  })
  const state = useSyncExternalStore(store.subscribe, store.read)
  const disclosure = (field: 'folded' | 'expanded' | 'reasons', id: string) => ({
    expanded: state[field].includes(id) !== (field === 'folded'),
    toggle: () => {
      const ids = store.read()[field]
      store.update({ [field]: ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id] })
    },
  })
  const dismiss = (key: string) => store.update({ notices: store.read().notices.filter(item => item.key !== key) })
  const run = async (key: string, target: string, task: () => Promise<Notice>) => {
    const before = store.read()
    if (before.busy.includes(key)) return
    store.update({ busy: [...before.busy, key] })
    let notice: Notice
    try { notice = await task() }
    catch (error) { notice = { failed: true, text: `${target} · ${errorText(error)}` } }
    const current = store.read()
    if (before.owner !== current.owner) return
    // Invalidate the old poll even if the original header unmounted during delivery.
    // Keep the latest receipt and each outstanding failure until dismissed or retried.
    const retained = current.notices.filter(item => item.key !== key && (item.failed || notice.failed))
    store.update({ busy: current.busy.filter(id => id !== key), notices: [{ key, ...notice }, ...retained], revision: current.revision + 1 })
  }
  return { ...state, ...store, run, dismiss, reset: () => store.update(initial()), group: (id: string) => disclosure('folded', id),
    steps: (id: string) => disclosure('expanded', id), reasonsFor: (id: string) => disclosure('reasons', id) }
}

export type CenterState = ReturnType<typeof useCenterState>
