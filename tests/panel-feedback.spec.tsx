// @vitest-environment jsdom
import { act } from 'react'
import { expect, it } from 'vitest'
import type { Period } from '../src/client/feedback-report.ts'
import { all, click, field, mount, settle, text, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
const asOf = '2026-04-12T00:00:00Z'
const cuts = [1, 2, 3, 4].map(month => `2026-0${month}-01T00:00:00Z`)
function period(workflow: string, prefix: string, valid = 10): Period {
  const rows = Array.from({ length: valid }, (_, i) => ({ ticket: prefix + i, refs: [`event-${prefix}${i}`] }))
  return { workflow, rows, valid, total: 10, missing: [], incomparable: [], unfinished: [], cancelled: [], overflow: [],
    M1: 600000, M2: 900000, M3: 30, M4: { perTicket: 2, perJob: 1 }, M5: {},
    M6: { rate: 1, reviewed: 10, passed: 10, blocked: [], missing: [] }, M7: { rate: 1, delivered: 10, verified: 10 },
    M10: null, M11: null, immature: [], missingVerification: [], missingReview: [], escapes: [] }
}
function cohort(last = period('new', 'C')) {
  return { asOf, cuts, gaps: ['quality'], decision: 'extend', violations: [], shortfalls: [], history: [], collector: 'v2',
    groups: [{ key: ['feature', 'L2', 'model-a'], periods: [period('old', 'A'), period('new', 'B'), last] }] }
}
async function load(value: unknown) {
  const input = field<HTMLInputElement>('打开脱敏报告')
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([JSON.stringify(value)], 'pilot.json')] })
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
  await settle()
}

it('opens a local deployment audit without collecting or sending it, and clears stale results on invalid input', async () => {
  await mount()
  expect(text()).toContain('未载入报告')
  const requests = server.requests.length
  const cases = ['on-time', 'late', 'late', 'unknown'].map((M9, i) => ({ merge: `merge-${i}`, target: 'demo',
    M8: i === 2 ? 'no-ticket' : 'tracked', M9, delaySec: [30, 31, null, 1][i] }))
  await load({ asOf: '2026-01-05T00:00:00Z', gaps: ['noCohort'], shortfalls: ['M9'], violations: ['M8'], decision: 'pause', history: [],
    deployments: { M8: { due: 4, missed: 1 }, M9: { eligible: 3, late: 2 }, cases } })
  expect(all('[role="alert"]').some(row => row.textContent?.includes('暂停试点评价'))).toBe(true)
  for (const label of ['30 s · 准时', '31 s · 超时', '到期无单', '1 s · 未知']) expect(text()).toContain(label)
  await load({ log: 'private-input' })
  expect(text()).toContain('无法读取')
  expect(text()).not.toMatch(/private-input|merge-0/)
  expect(server.requests).toHaveLength(requests)
})

it('keeps all deliveries separate from efficiency samples, showing missing evidence and immature windows', async () => {
  await mount()
  const last = { ...period('new', 'C', 6), M1: 420000, missing: ['partial', 'absent'], incomparable: ['wrong-version'],
    unfinished: ['running'], immature: ['C1'], missingVerification: ['absent'], M7: { rate: 0.9, verified: 9, delivered: 10 } }
  await load({ ...cohort(last), decision: 'pause', violations: ['missingVerification'] })
  for (const label of ['暂停试点评价', '90% (9/10)', '6/10', '缺测：partial、absent', '不可比：wrong-version', '未满 14 天：C1', '未知']) {
    expect(text()).toContain(label)
  }
  expect(text()).not.toContain('建议同类推广')
})

it('separates repeated background queries from dependencies and applies strict trend thresholds per cohort', async () => {
  await mount()
  const report = cohort()
  const [base, first, last] = report.groups[0]!.periods as [Period, Period, Period]
  const replay = (i: number, trigger: string) => ({ sample: { ticket: `C${i}`, workflow: 'new', collector: 'v2', refs: [`event-C${i}`] },
    segments: [{ jobs: [{ job: `job-${i}`, mode: 'background', queries: [{ call: `call-${i}`, trigger,
      result: trigger === 'none' ? 'extra' : 'excluded', terminal: trigger === 'none' }] }] }] })
  const replays = [replay(0, 'none'), replay(1, 'none'), replay(1, 'none'), replay(3, 'dependency')]
  first.M3 = last.M3 = 36
  await load({ ...report, replays })
  expect(text()).not.toMatch(/复发候选|退化候选/)
  replays.push(replay(2, 'none'))
  first.M3 = last.M3 = 37
  await load({ ...report, replays })
  expect(text().match(/复发候选/g)).toHaveLength(1)
  expect(text()).toContain('3/10')
  expect(text()).toContain('退化候选：M3')
  base.M3 = 0
  await load({ ...report, replays })
  expect(text()).not.toContain('退化候选')
  last.valid = 6; last.rows.length = 6; base.M3 = 30
  await load({ ...report, replays })
  expect(text()).not.toMatch(/复发候选|退化候选/)
})

it('keeps a simulated case and metric through evidence, advice, history and definitions without writing', async () => {
  await mount()
  await click('模拟回放')
  await click('M4 多余查询 / 单')
  expect(text()).toContain('重复收取终态')
  expect(text()).toContain('服务地址')
  expect(text()).toContain('不能证明因果')
  for (const label of ['建议', '历史', '口径', '异常']) {
    await click(label)
    expect(text()).toContain('模拟数据 · 仅供回放')
    expect(text()).toContain('OPT-012 · M4 · Q-01')
  }
  await click('交付漏验')
  expect(text()).toContain('90% (9/10)')
  expect(text()).toContain('OPT-013 · M7 · V-10')
  expect(text()).not.toContain('Q-01')
  await click('样本缺口')
  await click('建议')
  expect(text()).toContain('OBS-014')
  expect(text()).toContain('6/10')
  expect(text()).not.toContain('V-10')
  await load(cohort())
  expect(text()).not.toMatch(/模拟数据 · 仅供回放|OBS-014/)
  expect(server.requests.every(r => r.method === 'GET')).toBe(true)
})

it('does not promote a rounded 20% change or an inconsistent report', async () => {
  await mount()
  const report = cohort()
  report.groups[0]!.periods.forEach((p, i) => { p.M4.perTicket = i ? 1.8 : 1.5 })
  await load(report)
  expect(text()).not.toContain('退化候选')
  await load({ ...report, gaps: ['simulation'], decision: 'expand' })
  expect(text()).not.toContain('建议同类推广')
  expect(text()).toContain('无法读取')
})

it('counts deliveries outside cohorts and separates blocked, missing and repeated reviews', async () => {
  await mount()
  const report = cohort()
  for (const p of report.groups[0]!.periods) {
    p.M7 = { delivered: 3, verified: 3, rate: 1 }
    p.M6 = { reviewed: 8, passed: 7, rate: 0.875, blocked: ['blocked-id'], missing: ['missing-id'] }
  }
  await load({ ...report, violations: ['missingVerification'], decision: 'pause', unassigned: [{ ticket: 'X' }],
    outside: { M7: { delivered: 1, verified: 0, rate: 0 }, missingVerification: ['X'] } })
  expect(text()).toContain('全部交付 90% (9/10)')
  expect(text()).toContain('组外漏验：X')
  expect(text()).toContain('首审阻塞：blocked-id')
  expect(text()).toContain('首审缺证：missing-id')
})

it('uses the most recent comparable Tickets including overflow and links to an affected sample', async () => {
  await mount()
  const last = period('new', 'C')
  last.total = 13
  last.overflow = ['C10', 'C11', 'C12']
  last.excluded = last.overflow.map(ticket => ({ ticket, workflow: 'new', refs: [`event-${ticket}`] }))
  last.M6.missing = ['C8']
  const report = cohort(last)
  const replay = (ticket: string) => ({ sample: { ticket, workflow: 'new', collector: 'v2', refs: [`event-${ticket}`] },
    segments: [{ jobs: [{ job: 'background', mode: 'background', queries: [{ call: ticket, trigger: 'none', result: 'extra', terminal: true }] }] }] })
  await load({ ...report, replays: ['C0', 'C1', 'C2'].map(replay) })
  expect(text()).not.toContain('复发候选')
  await click('M4 多余查询 / 单')
  expect(text()).toContain('M4 · C0')
  expect(text()).toContain('重复收取终态')
  await load({ ...report, replays: ['C5', 'C11', 'C12'].map(replay) })
  await click('M4 多余查询 / 单')
  expect(text()).toContain('复发候选')
  expect(text()).toContain('M4 · C5')
  expect(text()).not.toContain('M4 · C0')
  await click('M6 首审通过率')
  expect(text()).toContain('M6 · C8')
  expect(text()).not.toContain('M6 · C5')
  expect(text()).not.toContain('重复收取终态')
})

it('opens a separate review dialog with consistent query counts and readable deployment states', async () => {
  await mount()
  await click('模拟回放')
  expect(all('[role="dialog"]')).toHaveLength(1)
  expect(text()).toContain('每作业: 0.7')
  await click('口径')
  expect(text()).toContain('有效检查点')
  await click('关闭')
  expect(all('[role="dialog"]')).toHaveLength(0)
  await load({ asOf, gaps: ['noCohort'], violations: ['M8'], shortfalls: [], history: [], decision: 'pause',
    deployments: { M8: { due: 1, missed: 1 }, M9: { eligible: 0, late: 0 },
      cases: [{ merge: 'id', target: 'test', M8: 'not-started', M9: 'busy', delaySec: null }] } })
  expect(text()).toContain('到期未启动')
  expect(text()).toContain('资源忙')
  expect(text()).not.toContain('noCohort')
})
