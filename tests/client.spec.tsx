// @vitest-environment jsdom
import { act, useState, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, caller, usePoll } from '../src/client/api.ts'
import { apply } from '../src/client/index.tsx'
import { installDelegationActivity, installDelegationPanel } from '../src/client/delegation-panel.tsx'
import { delegationSessionId } from '../src/delegation-id.ts'
import { zh } from '../src/client/locales.ts'
import type { CenterItem, CenterPull, CenterTicket } from '../src/app/api.ts'
import { translator } from './fixtures/panel.tsx'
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
  const { entries, ctx } = fixture(['worker-one', 'dispatch-origin'])
  const Header = entries.find(entry => entry.options.name === 'conversation.session.header.utilities')!.component
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const select = async (id: string, agentPreset = 'dsh-superagent-dispatcher', children: string[] = []) => {
    const byId = { [id]: { projectionValues: { agentPreset, subagentCatalog: children } }, 'worker-one': {}, 'dispatch-origin': { title: '版本发布' } }
    const useSessions = (read: (state: object) => unknown) => read({ phase: 'ready', byId })
    await act(async () => root.render(<div data-slot="main.conversation">
      <Header sessionId={id} useSessions={useSessions} t={translator(zh)} />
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

const centerTicket = (items: CenterItem[]): CenterTicket => ({
  id: 'one', ticketNumber: 234, title: '部署新版本', stage: 'working', updatedAt: '2026-01-01',
  dispatcherId: 'dispatch-origin', sessionId: 'worker-one', description: '预检已通过', items, pulls: [],
})

it('STD-01/02: restores the original uncertain decision after reload and only retries its exact bytes', async () => {
  const text = ' 仅限备用节点\n保留 14 天。 '
  const ticket = centerTicket([{ id: 'east', kind: 'approval', question: '允许更新吗？', retry: { decision: 'approve', text } }])
  const writes: unknown[] = []
  const view = header(async (_, init) => {
    if (init.method !== 'POST') return Response.json({ open: 1, total: 1, person: 1, tickets: [ticket] })
    writes.push(JSON.parse(String(init.body)))
    return Response.json({ delivered: true })
  })
  try {
    await view.select('regular', 'standard')
    await view.click('工单 1')
    const row = view.container.querySelector('article [role=group]')!
    expect(row.textContent).toContain('送达结果未知')
    expect(row.textContent).toContain('批准')
    expect(row.textContent).toContain(text)
    expect(row.querySelector('textarea')).toBeNull()
    expect([...row.querySelectorAll('button')].map(button => button.textContent)).toEqual(['重试原答复'])
    await view.click('重试原答复')
    expect(writes).toEqual([{ itemId: 'east', decision: 'approve', text }])
    expect(view.container.textContent).toContain('查看消息')
  } finally { view.dispose() }
})

const pull = (repository: string): CenterPull => ({
  repository, number: 30, url: `https://github.com/${repository}/pull/30`, state: 'open', actionable: true,
  sha: 'b'.repeat(40), head: 'fix/icons', base: 'main', ci: 'SUCCESS',
})

it('STD-04: disambiguates same-word approvals at their controls and in history', async () => {
  const ticket = centerTicket(['东区', '西区'].map(detail => ({ id: detail, detail, kind: 'approval', question: '现在更新？' })))
  const writes: unknown[] = []
  const view = header(async (_, init) => {
    if (init.method !== 'POST') return Response.json({ open: 1, total: 1, person: 2 - writes.length, tickets: [ticket] })
    writes.push(JSON.parse(String(init.body)))
    Object.assign(ticket.items[1]!, { resolvedAt: '2026-01-02', result: '批准' })
    return Response.json({ delivered: true })
  })
  try {
    await view.select('a')
    await view.click('工单 1')
    const rows = [...view.container.querySelectorAll('article [role=group]')]
    for (const [i, region] of ['东区', '西区'].entries()) {
      expect(rows[i]?.textContent).toContain(region)
      for (const button of rows[i]!.querySelectorAll('button')) {
        const desc = document.getElementById(button.getAttribute('aria-describedby')!)
        expect(desc?.textContent).toContain(region)
      }
    }
    await act(async () => { rows[1]!.querySelector('button')!.click() })
    expect(writes).toEqual([{ itemId: '西区', decision: 'approve' }])
    await view.click('#234')
    expect(view.container.textContent).toMatch(/已处理 · 1.*现在更新？.*西区.*批准/)
  } finally { view.dispose() }
})

it('C1/C4: separates same-number PRs, never infers one from titles, and submits only the chosen independent review', async () => {
  const ticket = { ...centerTicket([]), title: '提到 PR #999', pulls: [pull('a/olumi'), pull('b/olumi'),
    { ...pull('a/nexus'), state: 'merged', actionable: false }, { ...pull('b/other'), state: 'closed', actionable: false }] }
  const writes: unknown[] = []
  const view = header(async (url, init) => {
    if (init.method !== 'POST') return Response.json({ open: 1, total: 1, person: 2, tickets: [ticket] })
    writes.push([url, JSON.parse(String(init.body))]); return Response.json({ triggerId: 'independent' })
  })
  try {
    await view.select('a')
    await view.click('工单 1')
    const links = () => [...view.container.querySelectorAll('article a')].map(a => a.getAttribute('href'))
    expect(links()).toEqual(['https://github.com/a/olumi/pull/30', 'https://github.com/b/olumi/pull/30'])
    expect(view.container.textContent).toContain('CI 通过')
    expect(view.container.textContent).toContain('审查未知')
    await view.click('#234')
    expect(links()).toEqual([...ticket.pulls.map(p => p.url)])
    expect(view.container.textContent).toMatch(/已合入.*已关闭/)
    expect([...view.container.querySelectorAll('button')].filter(b => b.textContent === '合入')).toHaveLength(2)
    await view.click('发起审查：b/olumi #30')
    expect(writes).toEqual([['/orchestrator/api/center/one/review', { repository: 'b/olumi', number: 30 }]])
    expect(view.container.textContent).toContain('已发起审查')
  } finally { view.dispose() }
})

const typeReply = (input: HTMLTextAreaElement, text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})
const keyIn = (input: HTMLElement, key: string, options: KeyboardEventInit = {}) => act(async () => {
  input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }))
})

it('C2/C3: opens a fresh version preview every time and does not merge on cancellation or synthetic confirmation', async () => {
  // jsdom has no top layer. Test the observable lifecycle, not a synthetic positive authorization.
  const dialog = HTMLDialogElement.prototype
  Object.assign(dialog, { showModal(this: HTMLDialogElement) { this.open = true }, close(this: HTMLDialogElement) { this.open = false } })
  const ticket = centerTicket([])
  ticket.pulls.push(pull('a/olumi'))
  const writes: unknown[] = []
  const view = header(async (url, init) => {
    if (init.method !== 'POST') return Response.json({ open: 1, total: 1, person: 1, tickets: [ticket] })
    writes.push([url, JSON.parse(String(init.body))])
    return writes.length === 2 ? Response.json({ error: '提交版本已改变' }, { status: 409 })
      : Response.json({ token: 'test-only', pull: { ...ticket.pulls[0], sha: 'c'.repeat(40), base: 'release' } })
  })
  try {
    await view.select('a')
    await view.click('工单 1')
    await view.click('合入')
    const modal = view.container.querySelector('dialog[open]')!
    expect(modal.textContent).toMatch(/a\/olumi #30.*fix\/icons.*release/)
    expect(modal.textContent).toContain('c'.repeat(40))
    expect(modal.textContent).toMatch(/CI 通过.*审查未知/)
    expect(modal.textContent).not.toContain('test-only')
    await view.click('确认合入')
    expect(writes).toHaveLength(1)
    await view.click('取消')
    expect(view.container.querySelector('dialog')).toBeNull()
    await view.click('合入')
    expect(view.container.querySelector('dialog')?.textContent).toContain('提交版本已改变')
    expect(view.container.querySelector('dialog')?.textContent).not.toContain('确认合入')
    expect(writes).toEqual(Array(2).fill(['/orchestrator/api/center/one/preview', { repository: 'a/olumi', number: 30 }]))
  } finally {
    view.dispose()
    Reflect.deleteProperty(dialog, 'showModal'); Reflect.deleteProperty(dialog, 'close')
  }
})

it('B4: isolates drafts through Escape and remount, ignores composition, retains failed sends and retries without trimming', async () => {
  const ticket = centerTicket([{ id: 'q1', kind: 'choice', options: ['7 天', '30 天'], question: '保留多久？' },
    { id: 'q2', kind: 'reply', question: '备份位置？' }])
  const writes: unknown[] = []
  const view = header(async (_, init) => {
    if (init.method !== 'POST') return Response.json({ open: 1, total: 1, person: 2, tickets: [ticket] })
    writes.push(JSON.parse(String(init.body)))
    return writes.length === 1 ? Response.json({ error: '未送达：离线' }, { status: 409 }) : Response.json({ delivered: true })
  })
  const reply = () => view.container.querySelector<HTMLTextAreaElement>('aside textarea')!
  try {
    await view.select('a')
    await view.click('工单 1')
    await view.click('固定')
    await view.click('自定义回复：保留多久？')
    expect(reply()).toBe(document.activeElement)
    expect(view.container.textContent).toContain('版本发布 · Dispatcher')
    typeReply(reply(), '   ')
    expect(view.container.querySelector<HTMLButtonElement>('button[aria-label="发送回复"]')?.disabled).toBe(true)
    await keyIn(reply(), 'Enter', { ctrlKey: true })
    const text = ' 保留 14 天\n之后清理。 '
    typeReply(reply(), text)
    await keyIn(reply(), 'Enter', { isComposing: true, metaKey: true })
    await keyIn(reply(), 'Escape')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('继续回复：保留多久？')
    await view.click('自定义回复：备份位置？')
    expect(reply().value).toBe('')
    typeReply(reply(), '另一个问题')
    await view.select('b', 'standard')
    expect(reply().value).toBe('另一个问题')
    await view.click('继续回复：保留多久？')
    expect(reply().value).toBe(text)
    expect(writes).toEqual([])
    await keyIn(reply(), 'Enter', { metaKey: true })
    expect(view.container.querySelector('[role=alert]')?.textContent).toContain('未送达：离线')
    expect(view.container.textContent).toContain('待处理 2')
    expect(reply().value).toBe(text)
    await keyIn(reply(), 'Enter', { ctrlKey: true })
    expect(writes).toEqual([{ itemId: 'q1', text }, { itemId: 'q1', text }])
    expect(reply()).toBeNull()
    await view.click('继续回复：备份位置？')
    expect(reply().value).toBe('另一个问题')
  } finally { view.dispose() }
})

it('B1/B3: promotes only outstanding items, not a resolved reason, and keeps the record and original Dispatcher in details', async () => {
  const ticket = centerTicket([
    { id: 'switch', kind: 'approval', question: '允许切换吗？' },
    { id: 'backups', kind: 'choice', question: '保留多久？', options: ['7 天', '30 天'] },
    { id: 'old', kind: 'reply', question: '旧问题', resolvedAt: '2026-01-01', result: '已答复' },
    { id: 'withdrawn', kind: 'approval', question: '过时审批', withdrawn: true },
  ])
  const view = header(async () => Response.json({ open: 2, total: 2, person: 2, tickets: [ticket,
    { ...centerTicket([]), id: 'two', title: '仅等待', stage: 'person', action: 'answer' }] }))
  try {
    await view.select('unrelated', 'standard')
    await view.click('工单 2')
    expect(view.container.querySelector('[data-group=person]')?.textContent).toMatch(/待你处理 2.*#234.*允许切换吗？.*保留多久？/)
    expect(view.container.querySelectorAll('article')).toHaveLength(1)
    expect(view.container.textContent).not.toMatch(/旧问题|预检已通过|过时审批/)
    await view.click('#234')
    expect(view.container.textContent).toMatch(/预检已通过.*旧问题.*已答复.*过时审批.*已撤回/)
    await view.click('版本发布 · Dispatcher')
    expect(view.opened.mock.calls).toEqual([['dispatch-origin']])
  } finally { view.dispose() }
})

it('B5: records only explicit manual completion, choices, conditions, and acceptance feedback', async () => {
  const ticket = centerTicket([
    { id: 'manual', kind: 'manual', question: '请本人登录', detail: '请打开终端核对账户' },
    { id: 'choices', kind: 'choice', question: '保留多久？', options: ['7 天', '30 天'] },
    { id: 'approval', kind: 'approval', question: '允许切换吗？' },
    { id: 'acceptance', kind: 'acceptance', question: '是否验收？' },
  ])
  const writes: unknown[] = []
  const view = header(async (_, init) => {
    if (init.method !== 'POST') return Response.json({ open: 1, total: 1, person: 4, tickets: [ticket] })
    writes.push(JSON.parse(String(init.body))); return Response.json({ delivered: true })
  })
  try {
    await view.select('standard', 'standard')
    await view.click('工单 1')
    expect(view.container.textContent).toContain('请打开终端核对账户')
    expect(view.container.querySelector('[aria-label*="回复：请本人登录"]')).toBeNull()
    await view.click('我已完成')
    await view.click('30 天')
    await view.click('自定义回复：允许切换吗？')
    typeReply(view.container.querySelector('aside textarea')!, ' 仅本机 ')
    await view.click('收起回复：允许切换吗？')
    await view.click('批准')
    expect(writes).toHaveLength(2)
    expect(view.container.querySelector<HTMLTextAreaElement>('aside textarea')?.value).toBe(' 仅本机 ')
    await view.click('批准')
    await view.click('自定义回复：是否验收？')
    typeReply(view.container.querySelector('aside textarea')!, '修复图标')
    await view.click('要求修改')
    expect(writes).toEqual([{ itemId: 'manual', decision: 'done' }, { itemId: 'choices', decision: '30 天' },
      { itemId: 'approval', decision: 'approve', text: ' 仅本机 ' }, { itemId: 'acceptance', decision: 'revise', text: '修复图标' }])
  } finally { view.dispose() }
})

it('STD-06: marks partial reads at entry and panel, keeps verified tickets and never describes a partial zero as empty', async () => {
  const view = header(async () => Response.json({ open: 1, total: 1, person: 0, tickets: [centerTicket([])], partial: true }))
  try {
    await view.select('regular', 'standard')
    expect(view.container.querySelector('button')?.textContent).toContain('读取不完整')
    await view.click('工单 1')
    expect(view.container.querySelector('aside')?.textContent).toMatch(/读取不完整.*部署新版本/)
    view.fetch.mockResolvedValueOnce(Response.json({ open: 0, total: 0, person: 0, tickets: [], partial: true }))
    await view.tick()
    expect(view.container.textContent).toContain('读取不完整')
    expect(view.container.textContent).not.toMatch(/暂无工单|部署新版本/)
    view.fetch.mockResolvedValueOnce(Response.json({ error: '读取失败' }, { status: 503 }))
    await view.tick()
    expect(view.container.textContent).toContain('工单读取失败')
    expect(view.container.textContent).not.toContain('读取不完整')
  } finally { view.dispose() }
})

it.each([true, false])('STD-07: overlapping writes keep the failed target and the other delivery (failure first: %s)', async first => {
  const ticket = centerTicket([{ id: 'east', kind: 'approval', question: '更新东区？' }, { id: 'west', kind: 'manual', question: '确认西区？' }])
  const east = Promise.withResolvers<Response>(), west = Promise.withResolvers<Response>()
  const view = header(async (_, init) => init.method === 'POST'
    ? (JSON.parse(String(init.body)).itemId === 'east' ? east.promise : west.promise)
    : Response.json({ open: 1, total: 1, person: 2, tickets: [ticket] }))
  try {
    await view.select('a')
    await view.click('工单 1')
    await view.click('批准')
    await view.click('我已完成')
    const failure = () => east.resolve(Response.json({ error: '送达结果未知' }, { status: 409 }))
    const success = () => west.resolve(Response.json({ delivered: true }))
    await act(async () => first ? failure() : success())
    await act(async () => first ? success() : failure())
    expect(view.container.querySelector('[role=alert]')?.textContent).toMatch(/#234.*更新东区？.*送达结果未知/)
    expect(view.container.querySelector('[role=status]')?.textContent).toContain('查看消息')
    await act(async () => { view.container.querySelector<HTMLButtonElement>('[role=alert] button')!.click() })
    expect(view.container.querySelector('[role=alert]')).toBeNull()
    expect(view.container.textContent).toContain('已通知原 Dispatcher')
  } finally { view.dispose() }
})

it('A1: shows the same owner counts in standard, Dispatcher and Worker headers', async () => {
  const view = header(async () => Response.json({ open: 3, person: 1, total: 11 }))
  try {
    await view.select('standard', 'standard', ['child'])
    expect(view.container.querySelector('button')?.textContent).toBe('工单 3 · 待处理 1')
    await view.select('a')
    expect(view.container.querySelector('button')?.textContent).toBe('工单 3 · 待处理 1')
    expect(view.fetch).toHaveBeenCalledWith('/orchestrator/api/center?detail=0', expect.objectContaining({ method: 'GET' }))
    view.fetch.mockResolvedValueOnce(Response.json({ open: 0, person: 0, total: 11 }))
    await view.tick()
    expect(view.container.querySelector('button')?.textContent).toBe('工单 0')
    await view.select('b', 'dsh-superagent-worker', ['child'])
    expect(view.container.querySelector('button')?.textContent).toBe('工单 3 · 待处理 1')
  } finally { view.dispose() }
})

it('B2: dispatches one approval to the original ticket, only counts delivered answers and offers the message link', async () => {
  const ticket = centerTicket([{ id: 'a', kind: 'approval', question: '允许切换？' }, { id: 'b', kind: 'reply', question: '保留多久？' }])
  const delivery = Promise.withResolvers<Response>()
  const writes: unknown[] = []
  const view = header(async (url, init) => {
    if (init.method === 'POST') {
      writes.push([url, JSON.parse(String(init.body))]); return delivery.promise
    }
    return Response.json({ open: 1, total: 1, person: ticket.items.filter(i => !i.resolvedAt).length, tickets: [ticket] })
  })
  try {
    await view.select('unrelated', 'standard')
    await view.click('工单 1')
    await view.click('批准')
    await view.click('拒绝')
    expect(writes).toEqual([['/orchestrator/api/center/one/answer', { itemId: 'a', decision: 'approve' }]])
    expect(view.container.textContent).toContain('待处理 2')
    expect(view.container.textContent).not.toContain('查看消息')
    Object.assign(ticket.items[0]!, { resolvedAt: '2026-01-02', result: '批准' })
    await act(async () => delivery.resolve(Response.json({ delivered: true })))
    expect(view.container.textContent).toMatch(/待处理 1.*保留多久？/)
    expect(view.container.textContent).toContain('已通知原 Dispatcher')
    expect(view.opened).not.toHaveBeenCalled()
    await view.click('查看消息')
    expect(view.opened.mock.calls).toEqual([['dispatch-origin']])
  } finally { view.dispose() }
})

it('A1: hides the center on lost owner access even through subsequent outages', async () => {
  const view = header(async () => Response.json({ open: 0, person: 0, total: 0, tickets: [] }))
  try {
    await view.select('original-dispatcher')
    await view.click('工单 0')
    view.fetch.mockImplementation(async () => Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: 'Forbidden' }, { status: 403 }))
    await view.tick()
    expect(view.container.querySelector('button, aside')).toBeNull()
    await view.tick()
    expect(view.container.querySelector('button, aside')).toBeNull()
    view.fetch.mockResolvedValueOnce(Response.json({ open: 1, person: 0, total: 1 }))
    await view.tick()
    expect(view.container.querySelector('button')?.textContent).toBe('工单 1')
  } finally { view.dispose() }
})

it('A2: pin, group and detail survive a new session without replacing the composer or changing its scroll', async () => {
  let label = '首次'
  const view = header(async () => Response.json({ open: 2, total: 2, person: 0, tickets: [
    { id: 'one', title: '执行任务', stage: 'working', updatedAt: '2026-01-01', progress: { todos: [{ content: label, status: 'pending' }] } },
    { id: 'two', title: '等待任务', stage: 'idle', updatedAt: '2026-01-01' },
  ] }))
  try {
    await view.select('standard', 'standard')
    const draft = view.container.querySelector('textarea')!
    draft.scrollTop = 21
    await view.click('工单 2')
    await view.click('固定')
    await view.click('执行任务')
    expect(view.container.textContent).not.toContain('等待任务')
    await view.click('排队或等待中')
    await view.click('执行中')
    await view.select('worker', 'worker')
    label = '更新'
    await view.tick()
    expect(view.container.querySelector('aside')?.dataset.pinned).toBe('true')
    expect(view.container.textContent).toContain('等待任务')
    expect(view.container.textContent).not.toContain('执行任务')
    await view.click('执行中')
    expect(view.container.querySelector('ol')?.textContent).toContain('更新')
    expect(view.container.querySelector('textarea')).toBe(draft)
    expect(draft.scrollTop).toBe(21)
    await view.click('取消固定')
    await view.select('next')
    expect(view.container.querySelector('aside')).toBeNull()
  } finally { view.dispose() }
})

it('A3: clears the panel on session change and ignores late details; errors are not empty results', async () => {
  const late = Promise.withResolvers<Response>()
  const view = header(async () => Response.json({ open: 0, person: 0, total: 0, tickets: [] }))
  view.fetch.mockImplementationOnce(() => late.promise).mockImplementationOnce(() => late.promise)
  try {
    await view.select('a')
    await view.click('工单 …')
    expect(view.container.querySelector('aside')?.textContent).toContain('加载中')
    await view.select('b')
    expect(view.container.querySelector('aside')).toBeNull()
    await view.click('工单 0')
    await act(async () => late.resolve(Response.json({ open: 1, person: 0, total: 1, tickets: [{ id: 'old', title: '旧工单', stage: 'idle' }] })))
    expect(view.container.textContent).toContain('暂无工单')
    expect(view.container.textContent).not.toContain('旧工单')
    view.fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }))
    await view.tick()
    expect(view.container.querySelector('button')?.textContent).toBe('工单 !')
    expect(view.container.querySelector('aside')?.textContent).toContain('工单读取失败')
    await view.tick()
    expect(view.container.textContent).toContain('暂无工单')
  } finally { view.dispose() }
})

it('polls only open tickets in the floating and pinned panel until history is expanded', async () => {
  const active = { ...centerTicket([{ id: 'a', kind: 'reply', question: '如何处理？' }]), title: '待处理工单', stage: 'person', action: 'answer' }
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
    await view.click('工单 0')
    expect(view.container.textContent).not.toContain('暂无工单')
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
    await view.click('工单 0')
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
    await view.click('搜索')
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
