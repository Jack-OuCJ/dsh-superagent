// @vitest-environment jsdom
import { act, useState, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, caller, usePoll } from '../src/client/api.ts'
import { apply } from '../src/client/index.tsx'
import { installDelegationActivity, installDelegationPanel } from '../src/client/delegation-panel.tsx'
import { delegationSessionId } from '../src/delegation-id.ts'
import { zh } from '../src/client/locales.ts'
import { SettingsSchema } from '../src/policy.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Entry = { options: { name: string; id?: string; key?: string; order?: number; locale?: string; label?: () => string }; component: ComponentType<Record<string, unknown>> }
const t = ((key: keyof typeof zh) => zh[key] ?? key) as never
function fixture(listed: string[]) {
  const entries: Entry[] = []
  const dictionaries: Record<string, unknown> = {}
  const workspace = { archivedSessionIds: [] as string[] }
  const workspaces = { list: {
    listeners: new Set<() => void>(),
    getSnapshot: () => workspace,
    subscribe(listener: () => void) {
      this.listeners.add(listener)
      return () => this.listeners.delete(listener)
    },
  } }
  const ctx = {
    inject: vi.fn(),
    slots: { inject: (_name: string, register: () => void) => register(), entries: () => [], subscribe: () => () => {},
      register: (options: Entry['options'], component: Entry['component']) => { entries.push({ options, component }); return () => {} } },
    locale: { register: (ns: string, value: unknown) => { dictionaries[ns] = value; return () => {} }, bind: () => t },
    effect: (effect: () => unknown) => { effect() },
    sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: Object.fromEntries(listed.map(id => [id, {}])) }) }, refresh: vi.fn(async () => {}) },
    uiWorkspace: { openSession: vi.fn() },
    // Omit config form service so Deployment renders read-only.
    get: (name: string) => name === 'workspaces' ? workspaces : undefined,
    workspaces,
  }
  apply(ctx as never)
  const entry = (name: string) => entries.find(item => item.options.name === name)!
  return { ctx, entries, dictionaries, main: entry('main'), nav: entry('sidebar.panellist') }
}
async function render(entry: Entry, props: Record<string, unknown>) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  await act(async () => { root.render(<entry.component {...props} />) })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return { container, dispose: () => { act(() => { root.unmount() }); container.remove() } }
}
const openMaster = async (container: HTMLElement) => {
  const button = [...container.querySelectorAll('button')].find(item => item.textContent === zh.openMaster)!
  await act(async () => { button.click() })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const serve = () => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
  const path = new URL(url, 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
  if (path === 'overview') return Response.json({ problems: [], person: [], executor: { running: 0, queued: 0, maxWorkers: 3, idle: 0 }, flow: { triggers: 0, filtered: 0, judged: 0, accepted: 0, evaluating: 0 }, policyVersion: 'v' })
  if (path === 'state') return Response.json({ masterId: 'master', settings: SettingsSchema.parse({}), revisions: { policy: 0, eval: 0, executor: 0 }, sources: [], policy_version: 'v', health: {}, outgoing: [], load: { running: 0, queued: 0 },
    setup: { machine: { stateDir: '/srv/state', worktreeRoot: '/srv/state/worktrees', blockedCommands: [], promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 }, problem: null, feishuProblem: null, accounts: null } })
  return Response.json({ error: 'unavailable' }, { status: 503 })
}))
afterEach(() => { vi.unstubAllGlobals() })

it('registers a localized main panel, sidebar entry and Plugin Manager row page, and no settings section', () => {
  const { entries, dictionaries, main, nav } = fixture([])
  expect(entries.map(entry => entry.options.name)).toEqual(['main', 'sidebar.panellist', 'plugins.row.config', 'conversation.session.header.utilities'])
  expect(entries[3]!.options).toMatchObject({ id: 'dsh-superagent-tickets', order: -11, locale: 'dshSuperagent' })
  expect(entries[2]!.options).toMatchObject({ key: 'dsh-superagent#dsh-superagent', locale: 'dshSuperagent' })
  expect(Object.keys(dictionaries)).toEqual(['dshSuperagent'])
  expect(main.options).toMatchObject({ key: 'dsh-superagent', locale: 'dshSuperagent' })
  expect(nav.options).toMatchObject({ id: 'dsh-superagent', order: 10, locale: 'dshSuperagent' })
  expect(nav.options.label?.()).toBe('Superagent')
})

function header(fetchProgress: (url: string, init: RequestInit) => Promise<Response>) {
  vi.useFakeTimers()
  const fetch = vi.fn(fetchProgress)
  vi.stubGlobal('fetch', fetch)
  const { entries, ctx } = fixture(['worker-one'])
  const Header = entries.find(entry => entry.options.name === 'conversation.session.header.utilities')!.component
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const select = async (id: string, agentPreset = 'dsh-superagent-dispatcher', children: string[] = []) => {
    const byId = { [id]: { projectionValues: { agentPreset, subagentCatalog: children } }, 'worker-one': {} }
    const useSessions = (read: (state: object) => unknown) => read({ phase: 'ready', byId })
    await act(async () => root.render(<div data-slot="main.conversation">
      <Header sessionId={id} useSessions={useSessions} t={t} />
      <div data-conversation-content="" data-conversation-session={id}><textarea defaultValue="草稿" /></div>
    </div>))
  }
  const click = async (text: string) => {
    const target = [...container.querySelectorAll('button')].find(b => b.textContent?.includes(text) || b.getAttribute('aria-label')?.includes(text))
    expect(target, text).toBeDefined()
    await act(async () => { target!.click() })
  }
  return { select, container, fetch, click, opened: ctx.uiWorkspace.openSession, workspaces: ctx.workspaces.list,
    tick: () => act(async () => { await vi.advanceTimersByTimeAsync(5000) }),
    dispose() { act(() => root.unmount()); container.remove(); vi.useRealTimers() } }
}

it('A1/A4: shows live counts only on Dispatcher, independently of subagents and steps', async () => {
  const view = header(async () => Response.json({ open: 3, person: 1, total: 11 }))
  try {
    await view.select('standard', 'standard', ['child'])
    expect(view.container.querySelector('button')).toBeNull()
    expect(view.fetch).not.toHaveBeenCalled()
    await view.select('a')
    expect(view.container.querySelector('button')?.textContent).toBe('工单 3 · 待你处理 1')
    expect(view.fetch).toHaveBeenCalledWith('/orchestrator/api/dispatchers/a/progress?detail=0', expect.objectContaining({ method: 'GET' }))
    view.fetch.mockResolvedValueOnce(Response.json({ open: 0, person: 0, total: 11 }))
    await view.tick()
    expect(view.container.querySelector('button')?.textContent).toBe('工单 ✓')
    await view.select('b', 'dsh-superagent-dispatcher', ['child'])
    expect(view.container.querySelector('button')?.textContent).toBe('工单 3 · 待你处理 1')
  } finally { view.dispose() }
})

it('A1: hides an adopted main Session even when its preset remains Dispatcher', async () => {
  const view = header(async () => Response.json({ open: 0, person: 0, total: 0, tickets: [] }))
  try {
    await view.select('original-dispatcher')
    await view.click('工单 0')
    view.fetch.mockImplementation(async () => Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: 'Not a Dispatcher' }, { status: 410 }))
    await view.tick()
    expect(view.container.querySelector('button, aside')).toBeNull()
    await view.tick()
    expect(view.container.querySelector('button, aside')).toBeNull()
    view.fetch.mockResolvedValueOnce(Response.json({ open: 1, person: 0, total: 1 }))
    await view.tick()
    expect(view.container.querySelector('button')?.textContent).toBe('工单 1')
  } finally { view.dispose() }
})

it('A3: clears the panel on session change and ignores late details; errors are not empty results', async () => {
  const late = Promise.withResolvers<Response>()
  const view = header(async url => url.includes('/a/') ? late.promise : Response.json({ open: 0, person: 0, total: 0, tickets: [] }))
  try {
    await view.select('a')
    await view.click('工单 …')
    expect(view.container.querySelector('aside')?.textContent).toContain('加载中')
    await view.select('b')
    expect(view.container.querySelector('aside')).toBeNull()
    await view.click('工单 0')
    await act(async () => late.resolve(Response.json({ open: 1, person: 0, total: 1, tickets: [{ id: 'old', title: '旧工单', stage: 'idle' }] })))
    expect(view.container.textContent).toContain('本会话暂无工单')
    expect(view.container.textContent).not.toContain('旧工单')
    view.fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }))
    await view.tick()
    expect(view.container.querySelector('button')?.textContent).toBe('工单 !')
    expect(view.container.querySelector('aside')?.textContent).toContain('工单读取失败')
    await view.tick()
    expect(view.container.textContent).toContain('本会话暂无工单')
  } finally { view.dispose() }
})

it('polls only open tickets in the floating and pinned panel until history is expanded', async () => {
  const active = { id: 'active', title: '待处理工单', stage: 'person', action: 'answer', updatedAt: '2026-01-01' }
  const history = Array.from({ length: 128 }, (_, i) => ({ id: String(i), title: `历史工单 ${i}`, stage: 'ended', updatedAt: '2026-01-01' }))
  const view = header(async url => Response.json({ open: 1, person: 1, total: 129,
    ...!url.endsWith('detail=0') && { tickets: url.endsWith('detail=1') ? [active, ...history] : [active] } }))
  const modes = () => view.fetch.mock.calls.map(([url]) => url.split('detail=')[1])
  try {
    await view.select('alpha')
    await view.click('工单 1')
    await view.tick()
    await view.click('固定')
    await view.tick()
    expect(modes()).toEqual(['0', 'open', 'open', 'open'])
    expect(view.container.querySelectorAll('article')).toHaveLength(1)
    await view.click('已结束 128')
    expect(modes().at(-1)).toBe('1')
    expect(view.container.querySelectorAll('article')).toHaveLength(129)
    expect(view.container.textContent).toContain('历史工单 127')
    await view.click('已结束 128')
    await view.tick()
    expect(modes().slice(-2)).toEqual(['open', 'open'])
    expect(view.container.textContent).not.toContain('历史工单')
    await view.click('关闭')
    expect(modes().at(-1)).toBe('0')
  } finally { view.dispose() }
})

it('keeps history-only sessions expandable while loading and drops a late response after collapse', async () => {
  const pending = Promise.withResolvers<Response>()
  let total = 1
  const view = header(async url => url.endsWith('detail=1') ? pending.promise
    : Response.json({ open: 0, person: 0, total, ...url.endsWith('detail=open') && { tickets: [] } }))
  try {
    await view.select('alpha')
    await view.click('工单 ✓')
    expect(view.container.textContent).not.toContain('本会话暂无工单')
    await view.click('已结束 1')
    expect(view.container.querySelector('aside [role=status]')?.textContent).toContain('加载中')
    total = 2
    const signal = view.fetch.mock.calls.at(-1)?.[1].signal
    await view.click('已结束 1')
    expect(signal?.aborted).toBe(true)
    await act(async () => pending.resolve(Response.json({ open: 0, person: 0, total: 1,
      tickets: [{ id: 'old', title: '旧工单', stage: 'ended', updatedAt: '2026-01-01' }] })))
    expect(view.container.textContent).toContain('已结束 2')
    expect(view.container.textContent).not.toContain('旧工单')
    expect(view.fetch.mock.calls.at(-1)?.[0]).toContain('detail=open')
  } finally { view.dispose() }
})

it('lets the owner exit a failing history request without exposing stale rows', async () => {
  const view = header(async url => url.endsWith('detail=1') ? Response.json({}, { status: 503 })
    : Response.json({ open: 1, person: 0, total: 2, tickets: [{ id: 'one', title: '活跃工单', stage: 'working' }] }))
  try {
    await view.select('alpha')
    await view.click('工单 1')
    await view.click('已结束 1')
    await view.tick()
    expect(view.container.textContent).not.toContain('活跃工单')
    await view.click('收起')
    expect(view.fetch.mock.calls.at(-1)?.[0]).toContain('detail=open')
    expect(view.container.textContent).toContain('活跃工单')
  } finally { view.dispose() }
})

it('retries failed history and returns to open-only polling when the last ended ticket reopens', async () => {
  const view = header(async url => Response.json({ open: 0, person: 0, total: 1,
    ...url.endsWith('detail=open') && { tickets: [] } }))
  try {
    await view.select('alpha')
    await view.click('工单 ✓')
    view.fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }))
    await view.click('已结束 1')
    expect(view.container.textContent).toContain('工单读取失败')
    view.fetch.mockImplementation(async () => Response.json({ open: 1, person: 0, total: 1,
      tickets: [{ id: 'one', title: '重新开启', stage: 'working', updatedAt: '2026-01-01' }] }))
    await view.tick()
    expect(view.container.textContent).toContain('重新开启')
    expect(view.container.textContent).not.toContain('已结束')
    await view.tick()
    expect(view.fetch.mock.calls.at(-1)?.[0]).toContain('detail=open')
  } finally { view.dispose() }
})

it('A6: rechecks archiving before opening a Worker between progress updates', async () => {
  const view = header(async () => Response.json({ open: 1, total: 1, person: 0, tickets: [
    { id: 'one', title: '搜索', sessionId: 'worker-one', stage: 'working', updatedAt: '2026-01-03' },
  ] }))
  try {
    await view.select('a')
    await view.click('工单 1')
    view.workspaces.getSnapshot().archivedSessionIds = ['worker-one']
    await view.click('打开执行会话')
    expect(view.opened).not.toHaveBeenCalled()
    expect(view.container.textContent).toContain('搜索')
    expect(view.container.querySelector('button[aria-label*="打开执行会话"]')).toBeNull()
  } finally { view.dispose() }
})

it('A5/A6/B6: pins beside the same draft, keeps expanded steps live, and only opens a listed Worker explicitly', async () => {
  let content = '原步骤'
  const view = header(async url => Response.json({ open: 3, total: 3, person: 0,
    ...url.endsWith('detail=open') && { tickets: [
      { id: 'one', title: '搜索', sessionId: 'worker-one', stage: 'working', updatedAt: '2026-01-03',
        progress: { previous: false, todos: [{ content, status: 'pending' }] } },
      { id: 'two', title: '未启动', stage: 'working', action: 'queued', updatedAt: '2026-01-02' },
      { id: 'three', title: '不可访问', sessionId: 'missing', stage: 'idle', updatedAt: '2026-01-01' },
    ] } }))
  try {
    await view.select('a')
    const draft = view.container.querySelector('textarea')!
    await view.click('工单 3')
    await view.click('搜索')
    for (const label of ['固定', '关闭']) {
      const button = view.container.querySelector(`aside button[aria-label="${label}"]`)
      expect(button?.getAttribute('title')).toBe(label)
      expect(button?.querySelector('svg')).not.toBeNull()
    }
    expect(view.container.querySelector('button[aria-label="固定"] path')?.getAttribute('fill')).toBe('none')
    await view.click('固定')
    expect(view.container.querySelector('button[aria-label="取消固定"] path')?.getAttribute('fill')).toBe('currentColor')
    expect(view.container.querySelector('button[aria-label="取消固定"]')?.getAttribute('aria-pressed')).toBe('true')
    draft.value += '继续编辑'
    expect(view.container.querySelector('ol')?.textContent).toContain('原步骤')
    content = '最新步骤'
    await view.tick()
    expect(view.container.querySelector('ol')?.textContent).toContain('最新步骤')
    await view.click('取消固定')
    expect(view.container.querySelector('ol')?.textContent).toContain('最新步骤')
    expect(view.opened).not.toHaveBeenCalled()
    expect(view.container.querySelectorAll('article button[aria-label]')).toHaveLength(1)
    await view.click('打开执行会话')
    expect(view.opened).toHaveBeenCalledExactlyOnceWith('worker-one')
    await view.click('关闭')
    expect(view.container.querySelector('aside')).toBeNull()
    expect(view.container.querySelector('textarea')?.value).toBe('草稿继续编辑')
    await view.click('工单 3')
    expect(view.container.querySelector('ol')?.textContent).toContain('最新步骤')
    expect(view.fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
  } finally { view.dispose() }
})

it('opens a listed Session through the workspace from the main panel', async () => {
  serve()
  const { ctx, main } = fixture(['master'])
  const view = await render(main, { t })
  await openMaster(view.container)
  expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith('master')
  view.dispose()
})

it('reports a Session missing from the catalog in the interface language', async () => {
  serve()
  const { ctx, main } = fixture([])
  const view = await render(main, { t })
  await openMaster(view.container)
  expect(ctx.uiWorkspace.openSession).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(zh.sessionNotListed)
  view.dispose()
})

it('shows delegated and historical children inside the original Worker section', async () => {
  const worker = 'worker-t1', delegate = delegationSessionId(worker), ordinary = 'ordinary'
  const key = 'conversation.session.panel.section'
  const opened = vi.fn(), refreshProjections = vi.fn(async () => {})
  const catalog = { projectionsBySession: Object.fromEntries([worker, delegate, ordinary].map(id => [id,
    { values: { subagentCatalog: [`child-of-${id}`] } }])) }
  const Native = ({ sessionId }: { sessionId: string }) =>
    <button onClick={() => opened({ parentSessionId: sessionId })}>{sessionId}</button>
  const native = { component: Native, module: '@deepseek-ai/dsh-client-ui-subagent', options: { id: 'subagents', order: 200 } }
  const mounted: Entry[] = []
  const slots = {
    inject: (_name: string, register: () => void) => register(),
    entries: (name: string) => name === key ? [native] : [], subscribe: () => () => {},
    register: (options: Entry['options'], component: Entry['component']) => { mounted.push({ options, component }); return () => {} },
  }
  installDelegationPanel({ slots, sessions: { refreshProjections } } as never)
  expect(mounted).toHaveLength(1)
  expect(mounted[0]?.options).toMatchObject({ id: 'subagents', order: 200, priority: -1 })
  const hooks = { useSessions: (select: (state: typeof catalog) => unknown) => select(catalog),
    useSessionStatus: (select: (status: ReadonlyMap<string, unknown>) => unknown) => select(new Map()) }
  const workerView = await render(mounted[0]!, { ...hooks, sessionId: worker })
  try {
    expect([...workerView.container.querySelectorAll('button')].map(row => row.textContent)).toEqual([delegate, worker])
    workerView.container.querySelector('button')!.click()
    expect(opened).toHaveBeenCalledExactlyOnceWith({ parentSessionId: delegate })
    expect(refreshProjections).toHaveBeenCalledExactlyOnceWith(delegate)
  } finally { workerView.dispose() }
  const ordinaryView = await render(mounted[0]!, { ...hooks, sessionId: ordinary })
  try { expect(ordinaryView.container.textContent).toBe(ordinary) }
  finally { ordinaryView.dispose() }
})

it('mirrors the RC subagent activity and controls without changing the Worker history or navigation', async () => {
  const worker = 'worker-t1', delegate = delegationSessionId(worker)
  const byId: Record<string, { parentId: string; origin: string }> = {}
  const refreshProjections = vi.fn(async (_id: string) => {})
  const sessions = { list: { getSnapshot: () => ({ byId }) }, refreshProjections }
  const opened = vi.fn(), detach = vi.fn(), listener = vi.fn()
  let changed!: () => void
  const rows = [{ id: 'child', status: 'running', action: { onClick: () => opened(delegate) } }]
  const observe = vi.fn((_id: string) => ({ getSnapshot: () => rows, subscribe: (fn: () => void) => { changed = fn; return detach } }))
  const native = { id: 'subagents', order: 200, observe, title: () => 'Subagents' }
  type Activity = Omit<typeof native, 'observe'> & { observe(id: string): ReturnType<typeof observe> }
  const activities = new Map<string, Activity>()
  const listeners = new Set<() => void>()
  const register = (activity: Activity) => {
    if (activities.has(activity.id)) throw new Error('duplicate activity')
    activities.set(activity.id, activity)
    listeners.forEach(fn => fn())
    return () => { activities.delete(activity.id); listeners.forEach(fn => fn()) }
  }
  const hub = { register, registeredActivities: { getSnapshot: () => [...activities.values()],
    subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } } }
  const dispose: (() => void)[] = []
  const controls = new Map<string, unknown>()
  const action = { component: () => null, options: { key: 'subagents' }, module: '@deepseek-ai/dsh-client-ui-subagent',
    inject: () => ({ openChildAside: opened }), locale: 'subagent' }
  const effect = (run: () => () => void) => { dispose.push(run()) }
  const slots = {
    inject: (_name: string, run: () => () => void) => effect(run), subscribe: () => () => {}, entries: () => [action],
    register: ({ name, ...options }: { name: string }, component: unknown) => {
      controls.set(name, { ...options, component })
      return () => controls.delete(name)
    },
  }
  const inject = (_deps: string[], mount: (scope: unknown) => void) => mount({ slots, get: () => hub, effect })
  installDelegationActivity({ inject, sessions } as never, () => zh.delegatedSubagents)
  expect(activities.size).toBe(0)
  const remove = register(native)
  const activity = activities.get('dsh-superagent-delegation')!
  expect(activities.get('subagents')).toBe(native)
  expect(activity.title()).toBe('委派的子智能体')
  for (const suffix of ['icon', 'item.actions']) {
    expect(controls.get(`conversation.session.panel.activity.${suffix}`)).toMatchObject({
      key: activity.id, component: action.component, inject: action.inject, locale: action.locale,
    })
  }
  expect(activity.observe('ordinary').getSnapshot()).toEqual([])
  expect(observe).not.toHaveBeenCalled()
  const source = activity.observe(worker)
  const release = source.subscribe(listener)
  expect(source.getSnapshot()).toEqual([])
  expect(refreshProjections).not.toHaveBeenCalled()
  byId[delegate] = { parentId: 'worker-other', origin: 'side' }
  changed()
  expect(source.getSnapshot()).toEqual([])
  byId[delegate] = { parentId: worker, origin: 'side' }
  changed(); changed()
  expect(refreshProjections).toHaveBeenCalledExactlyOnceWith(delegate)
  expect(observe).toHaveBeenCalledExactlyOnceWith(delegate)
  expect(source.getSnapshot()).toBe(rows)
  source.getSnapshot()[0]!.action.onClick()
  expect(opened).toHaveBeenCalledExactlyOnceWith(delegate)
  release()
  expect(detach).toHaveBeenCalledOnce()
  remove()
  expect(activities.size).toBe(0)
  register(native)
  expect(activities.size).toBe(2)
  dispose.reverse().forEach(fn => fn())
  expect([...activities.values()]).toEqual([native])
  expect(controls.size).toBe(0)
  expect(listeners.size).toBe(0)
})

it('does not invent delegated activities on a register-only panel', () => {
  const register = vi.fn()
  const inject = (_deps: string[], mount: (scope: unknown) => void) => mount({ get: () => ({ register }) })
  installDelegationActivity({ inject } as never, () => zh.delegatedSubagents)
  expect(register).not.toHaveBeenCalled()
})

it('polls one request at a time, keeps the data while new dependencies load, and polls less while hidden', async () => {
  vi.useFakeTimers()
  const calls: { limit: number; done: (value: string[]) => void }[] = []
  let shown: { data?: string[]; limit: number } = { limit: 0 }
  let setLimit = (_limit: number) => {}
  function Harness() {
    const [limit, update] = useState(1)
    setLimit = update
    const { data } = usePoll(() => new Promise<string[]>(done => { calls.push({ limit, done }) }), [limit], 1000)
    shown = { ...data ? { data } : {}, limit }
    return null
  }
  const container = document.createElement('div')
  const root = createRoot(container)
  await act(async () => { root.render(<Harness />) })
  expect(calls).toHaveLength(1)
  // A slow response holds the next poll back instead of overlapping.
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(calls).toHaveLength(1)
  await act(async () => { calls[0]!.done(['a']) })
  expect(shown.data).toEqual(['a'])
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(calls).toHaveLength(2)
  await act(async () => { setLimit(2) })
  expect(shown).toEqual({ data: ['a'], limit: 2 })
  await act(async () => { calls[2]!.done(['a', 'b']) })
  expect(shown.data).toEqual(['a', 'b'])
  // A late response to the superseded request must not replace the newer result.
  await act(async () => { calls[1]!.done(['stale']) })
  expect(shown.data).toEqual(['a', 'b'])
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  await act(async () => { calls[3]!.done(['a', 'b']) })
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(calls).toHaveLength(4)
  hidden.mockRestore()
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(calls).toHaveLength(5)
  act(() => { root.unmount() })
  vi.useRealTimers()
})

it('tells a dsh-superagent that does not answer from a record it does not have, and words each failure by what failed', async () => {
  const messages = { offline: 'offline', notRunning: 'not running', serverError: (status: number) => `server ${status}`,
    requestFailed: (status: number) => `request ${status}`, setup: () => 'setup', user: ({ code }: { code: string }) => `user ${code}` }
  const call = caller(() => messages)
  const failure = async (answer: () => Promise<Response>) => {
    vi.stubGlobal('fetch', vi.fn(answer))
    const error = await call('GET tickets/:id', { id: 't1' }).then(() => undefined, (thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(ApiError)
    const { message, status, missing, details } = error as ApiError
    return { message, status, missing, unreachable: !!details.unreachable }
  }
  expect(await failure(async () => { throw new TypeError('Failed to fetch') })).toEqual({ message: 'offline', status: 0, missing: false,
    unreachable: true })
  // DSH's web server answers an empty 404 while dsh-superagent's routes are unregistered.
  expect(await failure(async () => new Response(null, { status: 404 }))).toEqual({ message: 'not running', status: 404, missing: false,
    unreachable: true })
  expect(await failure(async () => new Response(null, { status: 502 }))).toEqual({ message: 'server 502', status: 502, missing: false,
    unreachable: true })
  expect(await failure(async () => new Response('<html>Bad request</html>', { status: 400 }))).toEqual({ message: 'request 400',
    status: 400, missing: false, unreachable: false })
  expect(await failure(async () => Response.json({ error: 'Unknown ticket', code: 'unknownTicket' }, { status: 404 }))).toEqual({
    message: 'user unknownTicket', status: 404, missing: true, unreachable: false })
})
