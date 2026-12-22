// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { click, field, find, mount, settle, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const candidate = { ticket: 'test-42', endedAt: '2026-11-01T00:00:00Z', status: 'completed', directory: '/sandbox/test-42',
  action: 'remove', bytes: 2048, totalBytes: 3072, at: '2026-11-10T00:00:00Z', result: 'planned' } as const
async function open() {
  server.preview.rows = [candidate, { ...candidate, ticket: 'test-43', directory: '/sandbox/test-43', action: 'skip',
    result: 'protected', reason: 'Uncommitted changes', bytes: 0 }]
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
}
const posts = () => server.requests.filter(r => r.method === 'POST' && r.path.startsWith('cleanup/'))

async function selectWorkspaces() {
  await open()
  expect(server.requests.some(r => r.path === 'cleanup/manual')).toBe(false)
  server.manual.items = ['2026-11-01', '2026-11-02', '2026-11-01', ''].map((day, i) => ({
    day, ticket: `test-${42 + i}`, title: `任务 ${i}`, directory: `/sandbox/test-${42 + i}`,
  }))
  await click('手动删除工作区')
}

it('collapses days by default and keeps their selections independent of disclosure', async () => {
  await selectWorkspaces()
  expect(document.querySelectorAll('[role=dialog] input[type=checkbox]')).toHaveLength(2)
  expect(text()).not.toContain('任务 0')
  const first = find('2026-11-01')
  const second = find('2026-11-02')
  const day = field<HTMLInputElement>('全选 2026-11-01')
  expect(first.getAttribute('aria-expanded')).toBe('false')
  expect(text()).toContain('0 / 2')
  await click(day)
  expect(text()).toContain('2 / 2')
  expect(text()).not.toContain('任务 2')
  await click(first)
  expect(field<HTMLInputElement>('任务 0 · test-42').checked).toBe(true)
  expect(text()).not.toContain('任务 1')
  await click(field('任务 2 · test-44'))
  await click(second)
  expect(first.getAttribute('aria-expanded')).toBe('true')
  await click(first)
  expect(text()).not.toContain('任务 0')
  expect(text()).toContain('任务 1')
  expect(text()).toContain('1 / 2')
  expect(text()).toContain('已选 1 项')
  expect(day.indeterminate).toBe(true)
  await click(first)
  expect(field<HTMLInputElement>('任务 0 · test-42').checked).toBe(true)
  expect(field<HTMLInputElement>('任务 2 · test-44').checked).toBe(false)
  expect(posts()).toEqual([])
  await click(zh.cancel)
  await click('手动删除工作区')
  expect(find('2026-11-01').getAttribute('aria-expanded')).toBe('false')
  expect(text()).toContain('已选 0 项')
})

it('selects ended Tickets by creation day or individually, sending only selected IDs to manual preview', async () => {
  await selectWorkspaces()
  await click('2026-11-01')
  await click('2026-11-02')
  await click('创建日期未知')
  expect(text()).toContain('任务 0')
  expect(text()).toContain('创建日期未知')
  expect(document.querySelectorAll('[role=dialog] input[type=checkbox]')).toHaveLength(6)
  await click('预览删除')
  expect(posts()).toEqual([])
  const day = field<HTMLInputElement>('全选 2026-11-01')
  await click(day)
  expect(field<HTMLInputElement>('任务 2 · test-44').checked).toBe(true)
  expect(field<HTMLInputElement>('任务 1 · test-43').checked).toBe(false)
  await click(field('任务 2 · test-44'))
  expect(day.indeterminate).toBe(true)
  await click(field('任务 3 · test-45'))
  await click('2026-11-01')
  await click('创建日期未知')
  await click('预览删除')
  expect(posts()).toEqual([{ method: 'POST', path: 'cleanup/manual/preview', body: { tickets: ['test-42', 'test-45'] } }])
})

it('requires explicit acknowledgement of a fresh manual preview and identifies manual results in history', async () => {
  await selectWorkspaces()
  await click('2026-11-01')
  await click('2026-11-02')
  await click(field('任务 0 · test-42'))
  await click(field('任务 1 · test-43'))
  await click('预览删除')
  for (const value of ['不可撤销', '未提交', '只读', '2 KiB', 'Uncommitted changes', '/sandbox/test-42']) expect(text()).toContain(value)
  await click('确认永久删除')
  expect(posts()).toHaveLength(1)
  await click(field('我已核对路径，了解删除不可撤销'))
  await click('返回选择')
  server.preview.token = 'manual-2'
  await click('预览删除')
  await click('确认永久删除')
  expect(posts()).toHaveLength(2)
  server.cleanup.history = [{ ...candidate, manual: true, result: 'failed', reason: 'Archive failed' }]
  await click(field('我已核对路径，了解删除不可撤销'))
  const gate = Promise.withResolvers<void>()
  server.manualRunning = gate.promise
  await click('确认永久删除')
  await click('返回选择')
  await click(find(zh.close, '[role="dialog"] button'))
  await click('确认永久删除')
  expect(posts()).toHaveLength(3)
  expect(text()).toContain('正在处理')
  gate.resolve()
  await settle()
  expect(posts().at(-1)).toEqual({ method: 'POST', path: 'cleanup/manual/run', body: { token: 'manual-2', confirm: true } })
  expect(text()).toContain('Archive failed')
  await click(find(zh.close, '[role="dialog"] button'))
  await click('最近清理记录')
  expect(text()).toContain('手动强删 · test-42')
  expect(server.cleanup.settings.enabled).toBe(false)
})

it('offers no destructive action for a fully protected manual preview', async () => {
  await selectWorkspaces()
  await click('2026-11-02')
  await click(field('任务 1 · test-43'))
  server.preview.rows = [{ ...candidate, ticket: 'test-43', action: 'skip', result: 'protected', reason: 'Shared workspace' }]
  await click('预览删除')
  expect(text()).toContain('Shared workspace')
  expect(text()).not.toContain('确认永久删除')
  await click('返回选择')
  await click(zh.cancel)
  expect(posts()).toHaveLength(1)
})

it('previews occupancy, protection and expected changes without writing settings or running cleanup', async () => {
  server.cleanup.history = [{ ...candidate, ticket: 'test-41', result: 'failed', reason: 'Git unavailable', target: '/sandbox/worktree' }]
  await open()
  expect(text()).toContain('工作区清理')
  expect(find('自动清理').getAttribute('aria-checked')).toBe('false')
  expect(field<HTMLInputElement>('扫描间隔').value).toBe('6')
  await click('最近清理记录')
  expect(text()).toContain('Git unavailable')
  expect(text()).toContain('/sandbox/worktree')
  await click('预览清理')
  expect(posts()).toEqual([{ method: 'POST', path: 'cleanup/preview', body: { settings: server.cleanup.settings } }])
  for (const value of ['已完成', '/sandbox/test-42', '移除工作区', '受保护', 'Uncommitted changes', '6 KiB', '2 KiB']) {
    expect(text()).toContain(value)
  }
})

it('requires a fresh confirmed preview to enable or change automation, but not to disable it', async () => {
  await open()
  await click('自动清理')
  await click('保存清理设置')
  expect(posts().map(r => r.path)).toEqual(['cleanup/preview'])
  expect(text()).toContain('Uncommitted changes')
  await click(zh.cancel)
  expect(server.cleanup.settings.enabled).toBe(false)
  await type(field<HTMLInputElement>('扫描间隔'), '12')
  server.preview.token = 'preview-2'
  await click('保存清理设置')
  expect(posts().at(-1)?.body).toEqual({ settings: { ...server.cleanup.settings, enabled: true, intervalHours: 12 } })
  await click('确认保存并启用')
  expect(posts().at(-1)).toMatchObject({ path: 'cleanup/save', body: { settings: { enabled: true, intervalHours: 12 }, token: 'preview-2' } })
  await type(field<HTMLInputElement>('清理缓存'), '25')
  await click('保存清理设置')
  expect(posts().at(-1)?.path).toBe('cleanup/preview')
  await click('确认保存并启用')
  expect(server.cleanup.settings.cacheHours).toBe(25)
  await click('自动清理')
  await click('保存清理设置')
  expect(posts().at(-1)?.body).toEqual({ settings: { ...server.cleanup.settings, enabled: false } })
  expect(server.cleanup.settings.enabled).toBe(false)
})

it('only runs a confirmed preview once, without turning on automation, then shows failures', async () => {
  await open()
  await click('立即清理')
  expect(posts().map(r => r.path)).toEqual(['cleanup/preview'])
  expect(text()).toContain('/sandbox/test-42')
  await click(zh.cancel)
  expect(posts()).toHaveLength(1)
  server.preview.token = 'manual'
  await click('立即清理')
  expect(posts()).toHaveLength(2)
  server.cleanup.history = [{ ...candidate, result: 'failed', reason: 'Worker busy' }]
  await click('确认立即清理')
  expect(posts().at(-1)).toEqual({ method: 'POST', path: 'cleanup/run', body: { token: 'manual' } })
  expect(text()).toContain('Worker busy')
  expect(text()).not.toContain('确认立即清理')
  expect(server.cleanup.settings.enabled).toBe(false)
})

it('rejects invalid hours and unsafe retention ordering before attempting a preview or save', async () => {
  await open()
  for (const [label, invalid, reset] of [
    ['清理缓存', '73', '24'], ['归档执行会话', '167', '168'], ['扫描间隔', '597', '6'], ['扫描间隔', '1.5', '6'], ['清理缓存', '', '24'],
  ] as const) {
    const input = field<HTMLInputElement>(label)
    await type(input, invalid)
    expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    for (const button of ['预览清理', '立即清理', '保存清理设置']) await click(button)
    expect(posts()).toEqual([])
    await type(input, reset)
  }
  expect(document.querySelector('[role="alert"]')).toBeNull()
})

it('does not offer a destructive confirmation or report zero occupancy when all paths are unverified', async () => {
  await open()
  server.preview.rows = [{ ...candidate, action: 'skip', result: 'protected', reason: 'Missing registration', bytes: 0, totalBytes: 0 }]
  await click('立即清理')
  expect(text()).toContain('Missing registration')
  expect(text()).toContain('可执行 0')
  expect(text()).not.toContain('目录占用 0 B')
  await click('确认立即清理')
  expect(posts().map(r => r.path)).toEqual(['cleanup/preview'])
})

it('reads archived Worker messages in order and opens the Ticket without activating a Session or requiring recent audit rows', async () => {
  server.archives.items = [{ ticket: 't1', title: '归档任务' }]
  server.archivePage = (ticket, before) => ticket !== 't1' ? undefined : before === '42'
    ? { items: [{ role: 'user', text: '请检查历史' }], before: null }
    : { items: [{ role: 'assistant', text: '聊天仍可读' }, { role: 'user', text: '已核对' }], before: 42 }
  await open()
  expect(server.requests.some(r => r.path.startsWith('cleanup/archives'))).toBe(false)
  await click('已归档的 Worker')
  expect(text()).toContain('归档任务')
  expect(text()).not.toContain('聊天仍可读')
  await click('查看对话')
  expect(text()).toContain('聊天仍可读')
  expect(text()).not.toContain('请检查历史')
  await click('加载更早的消息')
  expect(document.querySelector('[role="dialog"]')?.textContent).toMatch(/用户请检查历史Worker聊天仍可读用户已核对/)
  expect(text()).not.toContain('加载更早的消息')
  await click(zh.openTicket)
  expect(text()).toContain(zh.mandateDetails)
  expect(server.requests.some(r => r.path === 'tickets/t1')).toBe(true)
  expect(server.opened).toEqual([])
  expect(posts()).toEqual([])
})

it('does not reopen an archived conversation if earlier messages arrive after dismissal', async () => {
  server.archives.items = [{ ticket: 't1', title: '归档任务' }]
  const gate = Promise.withResolvers<void>()
  server.archivePage = async (_ticket, before) => {
    if (before) await gate.promise
    return { items: [{ role: 'user', text: before ? 'Earlier message' : 'Latest message' }], before: before ? null : 1 }
  }
  await open()
  await click('已归档的 Worker')
  await click('查看对话')
  await click('加载更早的消息')
  await click(find(zh.close, '[role="dialog"] button'))
  expect(text()).not.toContain('Latest message')
  gate.resolve()
  await settle()
  expect(text()).not.toContain('Earlier message')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})
