import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Ticket } from '../core/model.ts'

import { cleanupSettings, hour, type CleanupSettings } from '../cleanup-settings.ts'
const defaults = { enabled: false, cacheHours: 24, completedHours: 72, stoppedHours: 168, archiveHours: 168, intervalHours: 6 }
export type { CleanupSettings }
export interface Row {
  ticket: string; endedAt?: string; status: string; directory: string
  action: 'skip' | 'cache' | 'remove' | 'archive' | 'remove+archive'
  reason?: string; bytes: number; totalBytes: number; at: string
  result: 'protected' | 'planned' | 'done' | 'failed' | 'waiting'
  manual?: true; manualScope?: string
  target?: string; fingerprint?: string; cacheScope?: string
}
export interface CleanupRequest {
  manual?: true
  ticket: Ticket; row: Row; preview: boolean; expected?: Row; cacheCompleted?: boolean
  allowed(): boolean
  audit(step: Pick<Row, 'action' | 'target' | 'result' | 'reason' | 'bytes'>): void
}
interface Ports {
  directory: string
  tickets(): Ticket[] | Promise<Ticket[]>
  process(request: CleanupRequest): Promise<Row>
  available?(): boolean
  now?(): number
  onError?(error: unknown): void
}

function archived(done: string[]) {
  return done.includes('archive') || done.includes('remove+archive')
}

function endTime(ticket: Ticket) {
  const at = ticket.ended?.at
  return at && z.iso.datetime({ offset: true }).safeParse(at).success ? Date.parse(at) : Infinity
}

function validate(input: unknown) {
  const result = cleanupSettings(input)
  if (result.error) throw new Error(result.error === 'cleanupHoursError'
    ? '清理周期应为正整数小时，扫描间隔最多 596 小时' : '清缓存不能晚于删除工作区，归档不能早于删除工作区')
  return result.data
}

type Scope = Map<string, { identity: string; expected: Row }>

/** Serializes scheduled and confirmed scans and keeps their audit history separate from Ticket state. */
export class Cleanup {
  private db?: DatabaseSync
  private settings = defaults
  private confirmation?: { token: string; settings: CleanupSettings; expires: number; scope: Scope }
  private selection?: { token: string; expires: number; scope: Scope; tickets: string[] }
  constructor(private readonly ports: Ports) {
    if (existsSync(this.path)) {
      const saved = this.database().prepare('SELECT value FROM settings').get()
      if (saved) this.settings = validate(JSON.parse(String(saved.value)))
    }
  }
  private get path() { return join(this.ports.directory, 'cleanup.sqlite') }
  private database() {
    if (!this.db) {
      mkdirSync(this.ports.directory, { recursive: true, mode: 0o700 })
      this.db = new DatabaseSync(this.path)
      chmodSync(this.path, 0o600)
      this.db.exec(`CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, cycle TEXT NOT NULL, completed TEXT, value TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS progress ON audit(cycle, completed) WHERE completed IS NOT NULL;`)
    }
    return this.db
  }
  private now() { return this.ports.now?.() ?? Date.now() }
  status() {
    const history = this.db?.prepare('SELECT value FROM audit ORDER BY id DESC LIMIT 200').all() ?? []
    return { settings: { ...this.settings }, history: history.map(item => JSON.parse(String(item.value)) as Row) }
  }
  private completed(ticket: Ticket) {
    const cycle = JSON.stringify([ticket.id, ticket.ended?.at])
    return ticket.ended && this.db ? this.db.prepare('SELECT completed FROM audit WHERE cycle = ? AND completed IS NOT NULL')
      .all(cycle).map(r => String(r.completed)) : []
  }
  async manualItems() {
    const items = (await this.ports.tickets()).flatMap(ticket => {
      if (!ticket.ended || !ticket.execution?.directory || archived(this.completed(ticket))) return []
      const { directory } = ticket.execution
      const parent = basename(dirname(directory))
      const created = new Date(ticket.createdAt)
      const day = /^\d{8}$/.test(parent) ? `${parent.slice(0, 4)}-${parent.slice(4, 6)}-${parent.slice(6)}`
        : Number.isFinite(created.getTime()) ? [created.getFullYear(), created.getMonth() + 1, created.getDate()]
          .map(part => String(part).padStart(2, '0')).join('-') : ''
      return [{ ticket: ticket.id, title: ticket.title, directory, day }]
    })
    return { items: items.sort((a, b) => b.day.localeCompare(a.day) || a.ticket.localeCompare(b.ticket)) }
  }
  private record(row: Row, step = false) {
    const { ticket, endedAt, status, directory, action, reason, bytes, totalBytes, target, result } = row
    const at = new Date(this.now()).toISOString()
    // A worktree receipt alone must never unlock archiving. Persist progress and its audit record atomically.
    const whole = !step || target === directory || action === 'archive'
    const completed = result === 'done' && action !== 'skip' && whole ? action : null
    this.database().prepare('INSERT INTO audit(cycle, completed, value) VALUES(?, ?, ?)').run(JSON.stringify([ticket, endedAt]), completed, JSON.stringify({
      ticket, endedAt, status, directory, action, reason, bytes, totalBytes, target, result, at, manual: row.manual,
    }))
  }
  private started = false
  private stopped = false
  private timer?: NodeJS.Timeout
  private active?: Promise<Row[]>

  async start() {
    if (this.stopped) return
    if (this.started) { await this.active; return }
    this.started = true
    this.schedule()
    await this.tick()
  }
  private schedule() {
    clearInterval(this.timer)
    if (this.started && this.settings.enabled && !this.stopped) {
      this.timer = setInterval(() => void this.tick(), this.settings.intervalHours * hour).unref()
    }
  }
  private async tick() {
    if (this.active || this.stopped || !this.settings.enabled) return
    try { await this.scan(this.settings, false) } catch (error) { this.ports.onError?.(error) }
  }
  async stop() {
    this.stopped = true
    clearInterval(this.timer)
    this.confirmation = undefined
    this.selection = undefined
    try { await this.active } finally { this.db?.close(); this.db = undefined }
  }

  private confirm(token: unknown) {
    const plan = this.confirmation
    if (!plan || plan.token !== token || plan.expires <= this.now()) throw new Error('请重新预览并确认清理范围')
    this.confirmation = undefined
    if (this.ports.available?.() === false) throw new Error('工作区保护检查不可用')
    return plan
  }
  save(input: unknown, token?: unknown) {
    if (this.stopped) throw new Error('清理服务已停止')
    const settings = validate(input)
    if (settings.enabled && JSON.stringify(this.confirm(token).settings) !== JSON.stringify(settings)) throw new Error('设置有变，请重新预览')
    this.database().prepare('INSERT OR REPLACE INTO settings VALUES(1, ?)').run(JSON.stringify(settings))
    this.settings = settings
    this.schedule()
    this.selection = undefined
    this.confirmation = undefined
    return this.status()
  }

  private plan(ticket: Ticket, settings: CleanupSettings, now: number, done: string[], manual?: true): Row {
    const status = ticket.ended?.outcome ?? 'active', directory = ticket.execution?.directory ?? ''
    const row: Row = { ticket: ticket.id, endedAt: ticket.ended?.at, status, directory, at: new Date(now).toISOString(),
      action: 'skip', result: 'protected', bytes: 0, totalBytes: 0 }
    if (manual) row.manual = true
    const age = (now - endTime(ticket)) / hour
    if (!ticket.ended) return { ...row, reason: '工单未结束' }
    if (!Number.isFinite(age) || age < 0) return { ...row, reason: '结束时间无效' }
    if (!directory) return { ...row, reason: '缺少工作区登记' }
    if (manual) {
      if (archived(done)) return { ...row, reason: '本周期已归档' }
      return { ...row, action: done.includes('remove') ? 'archive' : 'remove+archive', result: 'planned' }
    }
    const completed = status === 'merged' || status === 'completed'
    if (!completed && status !== 'stopped' && status !== 'dropped') return { ...row, reason: '未确认可清理的结束状态' }
    if (age < settings.cacheHours) return { ...row, result: 'waiting', reason: '未到清理时间' }
    const removeAt = completed ? settings.completedHours : settings.stoppedHours
    if (archived(done)) return { ...row, result: 'done', reason: '本周期已归档' }
    if (age >= settings.archiveHours) return { ...row, result: 'planned', action: done.includes('remove') ? 'archive' : 'remove+archive' }
    if (done.includes('remove')) return { ...row, result: 'waiting', reason: '工作区已清理，等待归档' }
    if (age >= removeAt) return { ...row, result: 'planned', action: 'remove' }
    if (done.includes('cache')) return { ...row, result: 'waiting', reason: '缓存已清理，等待删除工作区' }
    return { ...row, result: 'planned', action: 'cache' }
  }

  async manualPreview(tickets: string[]) {
    if (!tickets.length || new Set(tickets).size !== tickets.length) throw new Error('请选择不重复的工单')
    const selected = [...tickets], scope: Scope = new Map()
    const rows = await this.scan(this.settings, true, scope, selected)
    const token = randomUUID()
    this.selection = { token, tickets: selected, scope, expires: this.now() + 15 * 60_000 }
    return { token, rows }
  }
  async manualRun(token: string) {
    const selection = this.selection
    if (!selection || selection.token !== token || selection.expires <= this.now()) throw new Error('请重新预览手动删除范围')
    this.selection = undefined
    return { rows: await this.scan(this.settings, false, selection.scope, selection.tickets) }
  }
  async preview(input: unknown) {
    const settings = validate(input), scope: Scope = new Map()
    const rows = await this.scan(settings, true, scope)
    const token = randomUUID()
    this.confirmation = { token, settings, scope, expires: this.now() + 15 * 60_000 }
    return { token, rows }
  }
  async run(token: unknown) {
    const { settings, scope } = this.confirm(token)
    return { rows: await this.scan(settings, false, scope) }
  }
  private async scan(settings: CleanupSettings, preview: boolean, scope?: Scope, selected?: string[]) {
    if (this.active || this.stopped) throw new Error('清理扫描进行中或已停止')
    const generation = this.settings
    const current = () => !this.stopped && this.settings === generation
    this.active = this.collect(settings, preview, current, scope, selected)
    try {
      const rows = await this.active
      if (preview && !current()) throw new Error('设置有变，请重新预览')
      return rows
    } finally { this.active = undefined }
  }
  private async collect(settings: CleanupSettings, preview: boolean, current: () => boolean, scope?: Scope, selected?: string[]) {
    const rows: Row[] = [], now = this.now()
    const allowed = () => !preview && current() && this.ports.available?.() !== false
    const all = await this.ports.tickets()
    const byId = new Map(all.map(ticket => [ticket.id, ticket]))
    const manual = selected ? true : undefined
    const ids = selected ?? [...all].sort((a, b) => endTime(a) - endTime(b)).map(ticket => ticket.id)
    for (const id of ids) {
      if (!current()) break
      const ticket = byId.get(id)
      if (!ticket) {
        if (preview) throw new Error('所选工单已不存在，请重新预览')
        const prior = scope?.get(id)?.expected
        const skipped: Row = { ticket: id, status: prior?.status ?? 'unknown', endedAt: prior?.endedAt,
          directory: prior?.directory ?? '', at: new Date(now).toISOString(), manual,
          action: 'skip', result: 'protected', bytes: 0, totalBytes: 0, reason: '确认后工单已不存在' }
        rows.push(skipped)
        this.record(skipped)
        continue
      }
      const done = this.completed(ticket)
      const row = this.plan(ticket, settings, now, done, manual)
      const identity = JSON.stringify([row.endedAt, row.status, row.directory, ticket.execution?.root,
        ticket.execution?.branch, ticket.updatedAt, row.action, manual && ticket.createdAt])
      const confirmed = scope?.get(ticket.id)
      let result = row, receipt: Row | undefined
      const removals: Row[] = []
      if (row.action !== 'skip') {
        if (!preview && scope && confirmed?.identity !== identity) {
          result = { ...row, action: 'skip', result: 'protected', reason: '不在确认范围内或预览后状态有变' }
        } else if (!preview && !allowed()) {
          result = { ...row, action: 'skip', result: 'protected', reason: '工作区保护检查不可用' }
        } else {
          if (!preview) this.database()
          try {
            result = await this.ports.process({ ticket, row, preview, manual, cacheCompleted: done.includes('cache'), expected: confirmed?.expected, allowed,
              audit: step => {
                if (preview) return
                const entry = { ...row, ...step }
                this.record(entry, true)
                if (manual && entry.action === 'remove' && entry.result === 'done') removals.push(entry)
                receipt = entry
              } })
          } catch {
            // Raw host errors can contain credentials or command output.
            result = { ...row, result: 'failed', reason: '工作区检查或清理意外中断，请检查服务后重试' }
          }
          if (preview && result.result === 'planned' && result.action !== 'skip') {
            scope?.set(ticket.id, { identity, expected: { ...result } })
          }
        }
      }
      const recorded = receipt && receipt.result === result.result && receipt.action === result.action && receipt.target === result.target
      if (!preview && !recorded) this.record(result)
      // The final archive receipt alone hides partial deletion and always reports zero bytes.
      // Summarize only in the response; the audit already contains the individual steps.
      const last = removals.at(-1)
      if (last?.target === row.directory) {
        rows.push({ ...last, bytes: removals.reduce((sum, step) => sum + step.bytes, 0), totalBytes: confirmed?.expected.totalBytes ?? 0 })
      } else rows.push(...removals)
      if (!recorded || !removals.length) rows.push(result)
    }
    return rows
  }
}
