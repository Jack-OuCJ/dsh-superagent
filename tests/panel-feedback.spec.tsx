// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { act } from 'react'
import { beforeEach, expect, it } from 'vitest'
import type { Period } from '../src/client/feedback-report.ts'
import { all, click, field, find, mount, remount, settle, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
beforeEach(() => { Object.defineProperty(crypto, 'subtle', { configurable: true, value: webcrypto.subtle }) })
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

it('shows local completed Tickets on open and reopens with fresh counts independent of trial reports', async () => {
  server.retrospective = { complete: 5, partial: 2, missing: 3, failed: 1, delivery: { count: 4, p50Ms: 45000, p90Ms: 125500 },
    review: { pass: 2, fail: 1, blocked: 1 } }
  await mount()
  for (const label of ['本机已授权', '最近一次收尾', '完整观测 5', '部分观测 2', '缺测 3', '读取失败 1', '交付样本 4',
    '交付 P50 45 s', '交付 P90 125.5 s', '首审通过率 66.67% (2/3)', '首审阻塞 1', '首审缺证 3']) expect(text()).toContain(label)
  await click('模拟回放')
  await click('关闭')
  await load(cohort())
  await click('关闭')
  expect(text()).toContain('首审通过率 66.67% (2/3)')
  expect(server.requests.filter(r => r.path === 'retrospective')).toEqual([{ path: 'retrospective', method: 'GET' }])
  server.retrospective.complete++
  await remount()
  expect(text()).toContain('完整观测 6')
})

it('distinguishes no authorized Tickets, unreadable summaries and incomplete evidence from measured zeros', async () => {
  await mount()
  expect(text()).toContain('本机暂无可用的已完成工单复盘数据')
  server.retrospective.failed = 2
  await remount()
  expect(text()).toContain('读取失败 2')
  expect(text()).not.toMatch(/本机暂无|交付 P50|首审通过率/)
  server.retrospective.partial = 1
  server.retrospective.missing = 4
  await remount()
  for (const label of ['暂无完整观测', '部分观测 1', '缺测 4', '读取失败 2']) expect(text()).toContain(label)
  server.retrospective.complete = 1
  server.retrospective.review.blocked = 1
  await remount()
  for (const label of ['交付 P50 未知', '交付 P90 未知', '首审通过率 未知', '首审阻塞 1']) expect(text()).toContain(label)
  server.retrospective.delivery = { count: 1, p50Ms: 0, p90Ms: 0 }
  server.retrospective.review = { pass: 0, fail: 1, blocked: 0 }
  await remount()
  expect(text()).toContain('交付 P50 0 s')
  expect(text()).toContain('首审通过率 0% (0/1)')
})

it('keeps independently verified results visible without a complete sample and distinguishes unknown roles', async () => {
  server.retrospective = { complete: 0, partial: 3, missing: 0, failed: 0,
    delivery: { count: 1, p50Ms: 4000, p90Ms: 4000 }, review: { pass: 1, fail: 0, blocked: 1 },
    selfChecks: { passed: 1, missing: 0 },
    activity: { tickets: 2, decisions: 1, self: 0, delegated: 1, stages: 1, runs: 4, sessions: 3, unknownRoleRuns: 2,
      comparableAttempts: 10, differingAttempts: 3, roles: { spec: 2, unknown: 2 } } }
  await mount()
  for (const label of ['交付 P50 4 s', '首审通过率 100% (1/1)', '自检通过 1', '首审缺证 0', '阶段自报 1/2',
    '委派实现 1', '子会话 3', '角色未知 2', '模型与绑定不符 3/10', 'spec 2']) expect(text()).toContain(label)
  expect(text()).not.toContain('暂无完整观测')
})

it('clears stale metrics on a failed refresh without exposing host errors or disabling manual replay', async () => {
  server.retrospective.complete = 2
  await mount()
  expect(text()).toContain('完整观测 2')
  server.retrospectiveError = 'private-path'
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
  expect(text()).toContain('无法读取工单复盘数据')
  expect(text()).not.toMatch(/private-path|完整观测 2|本机暂无/)
  expect(all('.dt-feedback [role="alert"]')).toHaveLength(0)
  server.retrospectiveError = undefined
  server.retrospective.failed = 1
  await click('重新读取')
  expect(text()).toContain('完整观测 2')
  expect(text()).toContain('读取失败 1 单，请检查本机文件和读取权限')
  await click('模拟回放')
  expect(text()).toContain('模拟数据 · 仅供回放')
})

it('opens a local deployment audit without collecting or sending it, and clears stale results on invalid input', async () => {
  await mount()
  expect(text()).toContain('试点回放（可选）')
  expect(text()).not.toContain('未载入报告')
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

function regression() {
  const report = cohort()
  for (const [i, p] of report.groups[0]!.periods.entries()) {
    p.M1 = i ? 800000 : 600000
    p.M11 = 0
  }
  return { ...report, decision: 'hold', shortfalls: ['M1'], gaps: [] }
}
async function advice() {
  await mount()
  await load(regression())
  await click('建议')
}

it('requires an explicit scope and confirmation, never treating evidence or reading advice as a dispatch', async () => {
  await advice()
  expect(text()).toMatch(/OPT-[0-9a-f]{64}/)
  expect(find('确认范围并派单')).toHaveProperty('disabled', true)
  await type(field('实施范围'), '减少构建等待')
  expect(server.requests.every(r => r.method === 'GET')).toBe(true)
  await click('确认范围并派单')
  const posts = server.requests.filter(r => r.method === 'POST')
  expect(posts).toHaveLength(1)
  expect(posts[0]?.body).toMatchObject({ action: 'confirm', confirmed: true, scope: '减少构建等待', asOf })
  expect(JSON.stringify(posts)).not.toContain('event-C0')
  expect(text()).toContain('等待派单结果')
})

it('keeps merge, observed workflow, gaps, quality incidents and resampling distinct under one linked Ticket', async () => {
  await advice()
  await type(field('已有工单编号'), 't1')
  await click('关联工单')
  await click('历史')
  expect(text()).toContain('实施工单 · t1')
  await type(field('合入版本'), 'revision-42')
  await type(field('预期流程指纹'), 'v3')
  await type(field('合入时间（含时区）'), '2026-04-15T10:00:00Z')
  await click('登记合入')
  expect(text()).toContain('尚未证实启用')
  expect(text()).not.toContain('建议保留')
  const periods = [period('new', 'D'), period('v3', 'E'), period('v3', 'F')]
  for (const [i, p] of periods.entries()) {
    p.M11 = 0
    if (i) { p.M1 = 450000; p.M2 = 700000; p.M3 = 24 }
    p.M4 = { perTicket: 2 - i, perJob: (2 - i) / 2 }
    p.M5 = Object.fromEntries(p.rows.map(row => [row.ticket, 0.01]))
  }
  const next = { ...regression(), decision: 'expand', shortfalls: [], asOf: '2026-08-20T00:00:00Z',
    cuts: [4, 5, 6, 7].map(month => `2026-0${month}-01T00:00:00Z`), groups: [{ key: ['feature', 'L2', 'model-a'], periods }] }
  const review = async (value: unknown, expected: string) => {
    const input = field<HTMLInputElement>('打开后续报告')
    Object.defineProperty(input, 'files', { configurable: true, value: [new File([JSON.stringify(value)], 'followup.json')] })
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
    await settle()
    expect(all('[role="status"]').some(el => el.textContent?.includes(expected))).toBe(true)
    await click('追加复核记录')
  }
  const unused = periods.map((p, i) => i ? { ...p, workflow: 'different' } : p)
  await review({ ...next, groups: [{ ...next.groups[0], periods: unused }] }, '尚未证实启用')
  await review({ ...next, decision: 'extend', gaps: ['quality'] }, '延长观察')
  await review({ ...next, groups: [{ ...next.groups[0], periods: periods.map(p => ({ ...p, M5: {} })) }] }, '延长观察')
  await review(next, '建议保留')
  await review({ ...next, decision: 'hold', shortfalls: ['M1'] }, '建议调整')
  const reused = periods.map((p, i) => i ? period('v3', 'C') : p).map(p => ({ ...p, M11: 0 }))
  await review({ ...next, groups: [{ ...next.groups[0], periods: reused }] }, '尚未证实启用')
  await review({ ...next, decision: 'pause', violations: ['escapes'] }, '延长观察')
  await review({ ...next, outside: { M7: { delivered: 2, verified: 1, rate: 0.5 }, missingVerification: [] } }, '延长观察')
  await review({ ...next, decision: 'hold', shortfalls: ['M6'], groups: [{ ...next.groups[0], shortfalls: ['M6'] }] }, '建议暂停并回退')
  const mixed = periods.map((p, i) => i === 1 ? { ...p, total: 11, incomparable: ['old-ticket'], missingVerification: ['old-ticket'],
    excluded: [{ ticket: 'old-ticket', workflow: 'new' }], M7: { verified: 10, delivered: 11, rate: 10/11 } } : p)
  await review({ ...next, decision: 'pause', violations: ['missingVerification'], groups: [{ ...next.groups[0], periods: mixed }] }, '延长观察')
  for (const ticket of ['E0', 'new-excluded']) {
    const currentFailure = mixed.map((p, i) => i === 1 ? { ...p, total: 12, missingVerification: [ticket],
      excluded: [...p.excluded ?? [], { ticket: 'new-excluded', workflow: 'v3' }] } : p)
    await review({ ...next, decision: 'pause', violations: ['missingVerification'], groups: [{ ...next.groups[0], periods: currentFailure }] }, '建议暂停并回退')
  }
  const failed = periods.map((p, i) => i === 2 ? { ...p, M11: 1, escapes: ['incident'] } : p)
  await review({ ...next, decision: 'pause', violations: ['escapes'], groups: [{ ...next.groups[0], periods: failed }] }, '建议暂停并回退')
  await review(next, '独立复核并重新采样')
  await click('异常'); await click('历史')
  for (const label of ['revision-42', '建议保留', '延长观察', '建议调整', '建议暂停并回退']) expect(text()).toContain(label)
  expect(server.requests.some(r => (r.body as { action?: string })?.action === 'confirm')).toBe(false)
})

it('does not dispatch or offer confirmation from simulated, untraceable or incomplete candidates', async () => {
  await mount()
  const emptyRefs = regression()
  emptyRefs.groups[0]!.periods[1]!.rows[0]!.refs = []
  for (const item of [{ ...regression(), gaps: ['simulation'] }, { ...regression(), gaps: ['quality'] }, emptyRefs]) {
    await load(item)
    await click('建议')
    expect(all('button').some(el => el.textContent === '确认范围并派单')).toBe(false)
    expect(server.requests.some(r => r.path.includes('feedback/'))).toBe(false)
  }
})

it('lets a nine-of-ten quality incident link remediation independently of efficiency sampling', async () => {
  await mount()
  const last = { ...period('new', 'C', 9), missingVerification: ['gap'], M7: { delivered: 10, verified: 9, rate: 0.9 } }
  await load({ ...cohort(last), decision: 'pause', violations: ['missingVerification'] })
  await click('建议')
  expect(find('关联工单')).toBeDefined()
  expect(text()).not.toContain('确认范围并派单')
})

it('keeps recurrence and trend decisions separate even if both affect M4', async () => {
  await mount()
  const report = regression()
  for (const [i, p] of report.groups[0]!.periods.entries()) p.M4.perTicket = i ? 3 : 2
  const replays = [1, 2, 3].map(i => ({ sample: { ticket: `C${i}`, workflow: 'new', collector: 'v2', refs: [`event-C${i}`] },
    segments: [{ jobs: [{ job: 'job', mode: 'background', queries: [{ call: 'call', trigger: 'none', result: 'extra', terminal: true }] }] }] }))
  await load({ ...report, replays })
  await click('M4 多余查询 / 单'); await click('建议')
  await click('继续观察')
  await click('连续退化'); await click('忽略建议')
  expect(new Set(server.requests.filter(r => r.method === 'POST').map(r => r.path)).size).toBe(2)
})

it('retains corrected verification evidence from the first trial even when the ratio is unchanged', async () => {
  await mount()
  for (const ticket of ['X', 'Y']) {
    const report = cohort()
    report.groups[0]!.periods[1]!.missingVerification = [ticket]
    await load({ ...report, decision: 'pause' })
    await click('M7 最终验证覆盖率'); await click('建议'); await click('继续观察')
  }
  expect(new Set(server.requests.filter(r => r.method === 'POST').map(r => (r.body as { evidence: string }).evidence)).size).toBe(2)
})
