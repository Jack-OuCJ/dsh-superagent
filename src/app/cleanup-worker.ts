import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import type { Ticket } from '../core/index.ts'
import { delegationSessionId, delegationWorkerId } from '../delegation-id.ts'
import { runningJobs } from '../executor/background.ts'
import { type DshExecutor, ticketOfSession, workerSessionId } from '../executor/dsh.ts'
import type { Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import type { CleanupRequest, Row } from './cleanup.ts'
import { checkedPulls, invokeWorkspace, type WorkspaceRequest } from './cleanup-workspace.ts'
import { WORKER_PRESET } from './sessions.ts'
import type { Store } from './store.ts'

// Older hosts do not declare the unarchive event or the execution guard.
declare module '@deepseek-ai/cordis' {
  interface Events {
    'workspace/session-unarchiving'(request: { sessionId: SessionId }): Promise<void> | void
  }
}

const home = join(homedir(), 'Projects', 'home-repo')
type Guarded = { registerSessionGuard?(guard: (id: SessionId) => boolean): () => void }

// The registry retains historical paths after removal. Other lookup errors cannot prove ownership.
function existingPath(path: string) {
  try { return realpathSync.native(path) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    return undefined
  }
}

function atOrBelow(directory: string, path: string | undefined) {
  return path === directory || path?.startsWith(directory + sep)
}

/** Couples one execution lease to the filesystem helper and the stable Worker identity. */
export class CleanupWorker {
  private installed = false
  private readonly script: string
  private readonly manualScript: string
  constructor(private readonly ctx: Context, private readonly store: Store, private readonly executor: DshExecutor,
    private readonly commands: Commands, private readonly ready: () => boolean, private readonly base = home) {
    this.script = join(base, 'scripts', 'cleanup-workspace.py')
    this.manualScript = join(base, 'scripts', 'manual-workspace.py')
  }
  install() {
    const registry = this.ctx.workspaceRegistry as typeof this.ctx.workspaceRegistry & Guarded
    const release = registry?.registerSessionGuard?.(session => {
      const id = ticketOfSession(delegationWorkerId(session) ?? session)
      if (!id) return false
      if (this.executor.isCleaning(id)) return true
      const removed = this.store.get(KV.cleanup.removed(id))
      return removed !== undefined && this.store.tickets.get(id)?.ended?.at === removed
    })
    this.installed = !!release
    const unsubscribe = this.ctx.on('workspace/session-unarchiving', ({ sessionId }) => {
      const id = ticketOfSession(sessionId)
      if (!id) return
      const ticket = this.store.tickets.get(id)
      if (ticket?.ended && ticket.execution && registry.list().some(w => w.path === ticket.execution?.directory && w.sessionIds.includes(sessionId))) {
        this.store.set(KV.cleanup.archived(id), ticket.ended.at)
      }
    })
    return () => { this.installed = false; unsubscribe(); release?.() }
  }
  available(manual?: true) {
    try {
      return this.installed && this.ready() && !!this.ctx.get('jobs') && !!this.ctx.get('subagents')
        && typeof this.ctx.workspaceRegistry.archiveSession === 'function' && typeof this.ctx.sessionPersistence.open === 'function'
        && this.store.settings().executor.directory === join(this.base, 'work') && realpathSync(this.script) === this.script
        && (!manual || realpathSync(this.manualScript) === this.manualScript)
    } catch { return false }
  }
  private current(ticket: Ticket, manual?: true) {
    const stored = this.store.tickets.get(ticket.id)
    return this.available(manual) && !!stored?.ended && JSON.stringify(stored) === JSON.stringify(ticket)
      && !this.executor.cleanupBusy(ticket.id) && !stored.attention && !stored.deferredAttention && !stored.delivery
      && !stored.releaseId && stored.assignments.some(item => item.startedAt) && !stored.assignments.at(-1)?.questionHandoff
      && !this.store.tickets.list().some(other => other.id !== ticket.id && other.execution?.directory === stored.execution?.directory)
  }
  private idle(id: SessionId) {
    const agent = this.ctx.agents.get(id)
    return (!agent || agent.status === 'idle' && !agent.inbox.nextTurn.length && !agent.inbox.nextStep.length)
      && !runningJobs(this.ctx, id).length
  }
  /** Read a cold inbox without activating the Session or replaying any input. */
  private async quiet(id: SessionId) {
    if (!this.idle(id)) return false
    const activity = await this.ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
    if (activity.length) return false
    await using log = await this.ctx.sessionPersistence.open(id, 'read')
    if (log.header.id !== id) return false
    if (this.ctx.agents.get(id)) return (await log.read(0, 1)).events.length === 1 && this.idle(id)
    const queues = { 'next-turn': 0, 'next-step': 0 }
    let running = false, claimed = false
    for (let offset = 0; ; ) {
      const { events } = await log.read(offset, 512)
      if (!events.length) return offset > 0 && !running && !claimed && !queues['next-step'] && !queues['next-turn']
      for (const event of events) {
        if (event.type === 'turn/start') running = true
        if (event.type === 'turn/end') running = false
        if (event.type === 'step/start') claimed = false
        if (event.type !== 'agent/inbox/spliced') continue
        const { target, start, removedCount = 0, inserted, outcome } = event.data
        if (!(target in queues) || start < 0 || start + removedCount > queues[target]) return false
        queues[target] += inserted.length - removedCount
        if (removedCount && outcome !== 'canceled') claimed = true
      }
      offset += events.length
    }
  }
  private async treeIdle(id: SessionId) {
    const trees = this.ctx.get('subagents') as { listDescendants(root: SessionId): Promise<{
      kind: string; id: SessionId; activity?: string
    }[]> }
    for (const child of await trees.listDescendants(id)) {
      if (child.kind !== 'child' || child.activity !== 'inactive' || !this.idle(child.id)) return false
    }
    return this.quiet(id)
  }
  private ownsWorkspace(directory: string, id: SessionId, manual?: true) {
    const physical = manual && existingPath(directory)
    const matches = this.ctx.workspaceRegistry.list().filter(item => item.path === directory || item.sessionIds.includes(id)
      || manual && atOrBelow(directory, resolve(item.path))
      || physical && atOrBelow(physical, existingPath(item.path)))
    const workspace = matches[0]
    return matches.length === 1 && workspace?.path === directory && workspace.sessionIds.includes(id)
      && workspace.sessionIds.every(other => other === id)
  }
  private async worker(ticket: Ticket, id: SessionId) {
    const record = await this.ctx.sessionPersistence.stat(id)
    const header = record?.header
    if (!header || header.id !== id || header.parentSession || header.agentPreset !== WORKER_PRESET
      || !header.cwd || header.cwd !== ticket.execution?.directory) return false
    if (!this.ownsWorkspace(header.cwd, id)) return false
    const delegate = delegationSessionId(id) as SessionId
    if ((this.ctx.agents.get(delegate) || await this.ctx.sessionPersistence.stat(delegate)) && !await this.treeIdle(delegate)) return false
    return this.treeIdle(id)
  }
  async process(request: CleanupRequest): Promise<Row> {
    const { ticket, row, preview, manual, expected } = request
    const skip = (reason: string): Row => ({ ...row, action: 'skip', result: 'protected', reason, bytes: 0 })
    const execution = ticket.execution
    if (row.manual !== manual || expected && expected.manual !== manual) return skip('清理方式与预览不一致')
    if (manual && (row.action !== 'remove+archive' && row.action !== 'archive' || row.ticket !== ticket.id
      || row.directory !== execution?.directory || row.endedAt !== ticket.ended?.at
      || !preview && (expected?.ticket !== ticket.id || expected.result !== 'planned'))) return skip('未确认手动清理范围')
    const root = join(this.base, 'work')
    if (execution?.root !== root || !resolve(execution.directory).startsWith(root + sep)) return skip('工作区不在批准的工作根目录内或缺少根目录登记')
    if (!execution.branch || basename(execution.directory) !== execution.name
      || !execution.name.endsWith(`-${ticket.id.slice(0, 12)}`)) return skip('工作区登记或归属不明确')
    if (!this.available(request.manual)) return skip('缺少清理脚本、会话保护或运行服务')
    const release = preview ? undefined : this.executor.tryCleanup(ticket.id)
    if (!preview && !release) return skip('工单正在执行或等待处理')
    const id = workerSessionId(ticket.id) as SessionId
    try {
      if (!this.current(ticket, request.manual)) return skip('工单已变化或有待处理工作')
      const work = async (signal?: AbortSignal) => {
        if (!await this.worker(ticket, id)) return skip('会话归属不明确或仍有活动')
        return this.perform({ ...request, allowed: () => !signal?.aborted && request.allowed() }, id, skip)
      }
      const agent = this.ctx.agents.get(id)
      // Release before maintenance replays a wake latched during the checks. A removal marker still vetoes that wake.
      return await (!preview && agent ? agent.runMaintenance(signal => work(signal).finally(release)) : work())
    } catch { return skip('无法核实会话或工作区状态') }
    finally { release?.() }
  }
  private async perform(request: CleanupRequest, id: SessionId, skip: (reason: string) => Row): Promise<Row> {
    const { ticket, row, preview, expected, audit, manual } = request
    const script = manual ? this.manualScript : this.script
    const { directory, root, branch } = ticket.execution!
    const ended = ticket.ended!.at
    const trees = KV.cleanup.trees(ticket.id, ended), removed = KV.cleanup.removed(ticket.id)
    const archived = KV.cleanup.archived(ticket.id)
    const registry = this.ctx.workspaceRegistry
    let action: WorkspaceRequest['action'] = row.action === 'cache' ? 'cache' : 'remove'
    let cacheReason: string | undefined
    const wasArchived = manual && registry.archivedSessionIds.includes(id)
    const archiveMarker = manual && this.store.get(archived)
    const unchanged = () => this.current(ticket, manual) && this.idle(id) && this.idle(delegationSessionId(id) as SessionId)
      && (!manual || this.ownsWorkspace(directory, id, manual) && registry.archivedSessionIds.includes(id) === wasArchived
        && this.store.get(archived) === archiveMarker)
    const allowed = () => request.allowed() && unchanged()
    const cleared = KV.cleanup.cleared(ticket.id), recovery = KV.cleanup.recovery(ticket.id, ended)
    const complete = (names: string[]) => this.store.atomic(() => {
      this.store.set(cleared, ended)
      this.store.set(trees, [...new Set(names)])
      this.store.delete(recovery)
    })
    let first = true, workspaceRemoved = row.action === 'archive' || this.store.get(cleared) === ended
    let remaining: Map<string, string | undefined> | undefined
    for (;;) {
      if (!unchanged()) return skip('工单或会话状态已变化')
      const prs = manual ? [] : await checkedPulls(ticket, this.store, this.commands).catch(() => undefined)
      if (!prs) return skip('关联 PR 未关闭或远端无法核实')
      const input: WorkspaceRequest = { ticket: ticket.id, directory, root: root!, branch: branch!, action, preview: true,
        manual, prs, removed: this.store.get(trees) ?? [], workspaceRemoved, recovery: this.store.get(recovery) }
      const removalStarted = workspaceRemoved || this.store.get(removed) === ended || input.removed.length > 0 || input.recovery !== undefined
      if (action === 'cache' && removalStarted) return skip('工作区已开始移除，不能改为清理缓存')
      const { stateDir } = this.commands.deployment
      const plan = await invokeWorkspace(script, input, stateDir, () => false)
      // A refused removal grants no permission. Recheck the independent cache plan and stay on that tier.
      if (!manual && first && action === 'remove' && !removalStarted && !request.cacheCompleted && !plan.ok && plan.cacheOnly && plan.reason) {
        cacheReason = plan.reason
        action = 'cache'
        continue
      }
      if (!plan.ok || !plan.fingerprint) return { ...skip(plan.reason ?? '无法确认工作区归属'), totalBytes: plan.totalBytes }
      const wantsArchive = action === 'remove' && (row.action === 'remove+archive' || row.action === 'archive')
      if (!unchanged()) return skip('工单或会话状态已变化')
      const next = plan.missing && wantsArchive ? 'archive' : action === 'cache' ? 'cache' : row.action
      if (plan.missing && !wantsArchive && !plan.recovered) return skip('目录不存在，尚未满足归档条件')
      if (!plan.missing && workspaceRemoved) return skip('已清理路径重新出现')
      const reason = cacheReason ?? plan.reason
      const cacheScope = first && action === 'cache'
        ? createHash('sha256').update(JSON.stringify([plan.targets, plan.targetFingerprints])).digest('hex') : undefined
      const manualScope = first && manual ? createHash('sha256').update(JSON.stringify([
        ticket, input, wasArchived, archiveMarker, plan.targets, plan.targetFingerprints, plan.recovery,
      ])).digest('hex') : undefined
      if (first && expected && (next !== expected.action || plan.fingerprint !== expected.fingerprint || cacheScope !== expected.cacheScope
        || manualScope !== expected.manualScope || plan.bytes !== expected.bytes || plan.totalBytes !== expected.totalBytes
        || reason !== expected.reason)) return skip('清理范围已变化，请重新预览')
      const proposed = { ...row, action: next, reason, bytes: plan.bytes, totalBytes: plan.totalBytes,
        fingerprint: plan.fingerprint, cacheScope, manualScope } satisfies Row
      if (plan.missing) {
        if (plan.recovered && input.recovery) {
          if (preview) return proposed
          if (!allowed()) return skip('清理已取消')
          complete([...input.removed, ...plan.removed ?? []])
          const step = { action: 'remove', target: directory, result: 'done', bytes: 0 } as const
          if (!wantsArchive) return { ...row, ...step }
          audit(step)
          workspaceRemoved = true
        }
        if (!workspaceRemoved && this.store.get(removed) === ended) return skip('清理曾中断，缺少完整移除记录')
        if (!manual && (registry.archivedSessionIds.includes(id) || this.store.get(archived) === ended)) {
          if (!preview && allowed()) this.store.set(archived, ended)
          return skip('本周期已归档或已取消归档')
        }
        if (preview) return proposed
        break
      }
      const target = plan.targets[0]
      if (!target) return { ...skip(reason ?? '没有可清理的登记缓存'), totalBytes: plan.totalBytes }
      if (preview) return proposed
      // Each deletion changes the whole plan. Keep the initial identity of every remaining target.
      remaining ??= new Map(plan.targets.map((path, index) => [path, plan.targetFingerprints?.[index]]))
      if ((manual || action === 'cache') && (remaining.size !== plan.targets.length
        || plan.targets.some((path, index) => remaining!.get(path) !== plan.targetFingerprints?.[index]))) {
        return skip(manual ? '工作区目标或内容发生变化' : '缓存目标或内容发生变化')
      }
      if (!remaining.delete(target) || plan.targets.slice(1).some(path => !remaining!.has(path))) return skip('清理目标发生变化')
      if (!allowed() || !await this.worker(ticket, id)) return skip('清理已取消或会话仍有活动')
      let started = false
      const step = await invokeWorkspace(script, { ...input, preview: false, fingerprint: plan.fingerprint }, stateDir, () => {
        if (!allowed()) return false
        if (action === 'remove') {
          if (target === directory && !plan.recovery) return false
          this.store.atomic(() => {
            this.store.set(removed, ended)
            if (target === directory) this.store.set(recovery, plan.recovery!)
          })
        }
        started = true
        return true
      }).catch(() => undefined)
      if (!step?.ok || !started) {
        if (started && step?.intact && action === 'remove' && !input.removed.length) this.store.atomic(() => {
          this.store.delete(removed)
          this.store.delete(recovery)
        })
        const reason = step?.reason ?? '清理未完成，保留剩余文件'
        return { ...row, action, result: 'failed', target, reason, bytes: 0 }
      }
      if (manual && (step.fingerprint !== plan.fingerprint || step.recovery !== plan.recovery
        || JSON.stringify(step.targets) !== JSON.stringify(plan.targets)
        || JSON.stringify(step.targetFingerprints) !== JSON.stringify(plan.targetFingerprints)
        || target !== directory && !step.removed?.includes(basename(target)))) {
        return { ...row, action, result: 'failed', target, reason: '移除回执与预览不一致，请重新核验', bytes: 0 }
      }
      if (step.done && action === 'remove') complete([...input.removed, ...step.removed ?? []])
      else if (step.removed?.length) this.store.set(trees, [...new Set([...input.removed, ...step.removed])])
      if (!step.done || action === 'remove' && wantsArchive) audit({ action, target, result: 'done', reason, bytes: step.bytes })
      if (step.done && (action === 'cache' || !wantsArchive)) return { ...row, action, result: 'done', target, reason, bytes: step.bytes }
      workspaceRemoved = !!step.done
      first = false
    }
    if (!await this.worker(ticket, id) || !allowed() || !manual && this.store.get(archived) === ended) return skip('归档前状态已变化')
    try {
      if (!workspaceRemoved) this.store.set(cleared, ended)
      this.store.set(removed, ended)
      if (!wasArchived) await registry.archiveSession(id)
      if (manual && !registry.archivedSessionIds.includes(id)) throw new Error('Archive not confirmed')
      this.store.set(archived, ended)
      return { ...row, action: 'archive', target: id, result: 'done', bytes: 0 }
    } catch {
      return { ...row, action: 'archive', target: id, result: 'failed', reason: '归档失败，保留会话并稍后重试', bytes: 0 }
    }
  }
}
