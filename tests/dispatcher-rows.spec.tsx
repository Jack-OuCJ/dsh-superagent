// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { DispatcherTicket } from '../src/app/api.ts'
import { DispatcherRows, useDispatcherExpansion } from '../src/client/dispatcher-rows.tsx'
import { zh } from '../src/client/locales.ts'

import { translator } from './fixtures/panel.tsx'

const ticket = (title: string, day = 1) => ({ id: title, title, updatedAt: `2026-01-0${day}` })

it('resorts by update within each stage and promotes a new question ahead of running and queued work', () => {
  const rows: DispatcherTicket[] = [
    { ...ticket('后台', 5), stage: 'idle' },
    { ...ticket('同步'), stage: 'working', action: 'queued' },
    { ...ticket('草案'), stage: 'person', action: 'handoff' },
    { ...ticket('输入', 2), stage: 'person', action: 'delivery', reason: '连接中断' },
    { ...ticket('构建'), stage: 'working' },
  ]
  const { view, update } = panel(...rows, { ...ticket('搜索', 2), stage: 'working' })
  expect(view.textContent).toMatch(/待你处理\s*2.*输入.*输入未送达.*连接中断.*草案.*草稿已提交，待接手.*执行中\s*2.*搜索.*构建.*排队或等待中\s*2.*后台.*等待触发.*同步.*排队中/)
  update(...rows, { ...ticket('搜索', 3), stage: 'person', action: 'answer', reason: '需要全文搜索吗？' })
  expect(view.textContent).toMatch(/待你处理\s*3.*搜索.*待答复.*需要全文搜索吗？.*输入.*执行中\s*1.*构建/)
})

const running = { ...ticket('搜索'), stage: 'working', sessionId: 'worker' } as const
const completed = (count: number) => Array.from({ length: count }, (_, i) => ({ content: `完成步骤${i}`, status: 'completed' as const }))
const current = { content: '执行回归测试', status: 'in_progress' } as const
const pending = { content: '创建 PR', status: 'pending' } as const

it('shows only the current step until expanded and navigates only via a separate accessible Worker button', () => {
  const { view, openSession } = panel(
    { ...running, progress: { previous: false, todos: [...completed(3), current, pending] } },
    { ...ticket('排队任务'), stage: 'working', action: 'queued' },
    { ...ticket('不可访问'), stage: 'idle', sessionId: 'denied' },
  )
  expect(view.textContent).toMatch(/3\/5\s*60%.*执行回归测试/)
  expect(view.textContent).not.toContain('创建 PR')
  expect(view.querySelectorAll('button')).toHaveLength(2)
  act(() => view.querySelector<HTMLButtonElement>('button[aria-expanded=false]')!.click())
  expect([...view.querySelectorAll('li')].map(item => item.textContent?.trim())).toEqual([
    '已完成 完成步骤0', '已完成 完成步骤1', '已完成 完成步骤2', '进行中 执行回归测试', '待开始 创建 PR',
  ])
  expect(openSession).not.toHaveBeenCalled()
  act(() => view.querySelector<HTMLButtonElement>('button[aria-label*="打开执行会话"]')!.click())
  expect(openSession.mock.calls).toEqual([['worker']])
})

it('replaces a previous checklist in place without showing its active step as current', () => {
  const { view, update } = panel({ ...running, progress: { previous: true, todos: [...completed(4), current] } })
  expect(view.textContent).toMatch(/4\/5\s*80%.*上轮进度/)
  expect(view.textContent).not.toContain(current.content)
  act(() => view.querySelector('button')!.click())
  expect(view.textContent).toContain(current.content)
  update({ ...running, progress: { previous: false, todos: [...completed(4), pending, pending, pending, pending] } })
  expect(view.textContent).toMatch(/4\/8\s*50%/)
  expect(view.textContent).not.toContain('上轮进度')
  expect(view.textContent).not.toContain(current.content)
  expect(view.querySelectorAll('li')).toHaveLength(8)
})

it('distinguishes absent and cleared lists from zero and almost complete progress', () => {
  const { view, update } = panel(running)
  expect(view.querySelector('progress')).toBeNull()
  expect(view.querySelector('article')!.textContent).not.toContain('0%')
  update({ ...running, progress: { previous: false, todos: [pending, pending, pending, pending] } })
  expect(view.textContent).toContain('0/4 0%')
  expect(view.querySelector('progress')?.value).toBe(0)
  update({ ...running, progress: { previous: false, todos: [] } })
  expect(view.querySelector('progress')).toBeNull()
  expect(view.querySelector('article')!.textContent).not.toContain('0%')
  update({ ...running, progress: { previous: false, todos: [...completed(200), current] } })
  expect(view.querySelector('progress')?.position).toBeCloseTo(200 / 201, 6)
  expect(view.textContent).toContain('200/201 99%')
})

it('keeps review, blocked and failed tickets actionable even at 100%', () => {
  const progress = { previous: false, todos: completed(5) }
  const { view } = panel(
    { ...ticket('连接'), stage: 'person', action: 'review', progress },
    { ...ticket('验证'), stage: 'person', action: 'blocked', progress, reason: '缺少权限' },
    { ...ticket('提交'), stage: 'person', action: 'failed', progress, reason: '构建错误' },
  )
  expect(view.textContent).toContain('待你处理 3')
  expect([...view.querySelectorAll('article')].map(row => row.textContent)).toEqual([
    '连接 待验收5/5 100%请确认是否接受交付结果', '验证 阻塞5/5 100%缺少权限', '提交 失败5/5 100%构建错误',
  ])
})

it('isolates a Worker read failure and preserves expanded tickets across updates and recovery', () => {
  const first = { ...running, progress: { previous: false, todos: [pending] } }
  const other: DispatcherTicket = { ...ticket('上传'), stage: 'working', progress: { previous: false, todos: [pending] } }
  const { view, update } = panel(first, other)
  for (const button of view.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')) act(() => button.click())
  update({ ...running, progress: 'unavailable' }, { ...other, progress: { previous: false, todos: completed(2) } })
  expect(view.textContent).toMatch(/搜索.*执行中.*进度暂不可用.*上传.*2\/2 100%.*完成步骤1/)
  expect(view.querySelectorAll('progress')).toHaveLength(1)
  update(first, other)
  expect(view.querySelectorAll('ol')).toHaveLength(2)
})

function panel(...tickets: DispatcherTicket[]) {
  const view = document.createElement('div')
  const root = createRoot(view)
  const openSession = vi.fn()
  const Rows = ({ rows }: { rows: DispatcherTicket[] }) => <DispatcherRows {...useDispatcherExpansion()}
    tickets={rows} t={translator(zh)} openSession={openSession} canOpen={id => id === 'worker'} />
  const update = (...rows: DispatcherTicket[]) => act(() => {
    root.render(<Rows rows={rows} />)
  })
  onTestFinished(() => { act(() => root.unmount()) })
  update(...tickets)
  return { view, update, openSession }
}

it('distinguishes a session with no tickets from a history of eleven actual outcomes', () => {
  const { view, update } = panel()
  expect(view.textContent).toContain('本会话暂无工单')
  update(...Array.from({ length: 11 }, (_, i): DispatcherTicket => ({
    id: String(i), title: `工单${i}`, updatedAt: '2026-01-01', stage: 'ended', outcome: i ? 'completed' : 'stopped',
  })))
  expect(view.textContent).not.toContain('本会话暂无工单')
  expect(view.textContent).not.toContain('工单0')
  const history = view.querySelector('button')!
  expect(history.textContent).toMatch(/已结束\s*11/)
  act(() => history.click())
  expect(view.textContent).toMatch(/工单0\s*人工停止/)
  expect(view.textContent?.match(/已完成/g)).toHaveLength(10)
  expect(view.querySelectorAll('button')).toHaveLength(1)
})
