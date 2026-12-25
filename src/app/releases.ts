import { z } from 'zod'
import { key, UserError, latestAssignment, type DomainEvent, type Engine, type Ticket, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { allowedSender, listedBot } from '../policy.ts'
import { afterReviewConflict, conversationReviews, parseReviewIntent, parseReviewRevocation, reviewReplyError, reviewReplyText, reviewTarget } from '../sources/review-intent.ts'
import type { SourceContext } from '../sources/host.ts'
import type { Store } from './store.ts'
import { recordDeployment } from './acceptance.ts'
import { ReleaseLedger, type Release } from './release-ledger.ts'

interface Host {
  store: Pick<Store, 'triggers' | 'tickets' | 'receipts' | 'get' | 'set' | 'delete' | 'keys' | 'afterCommit' | 'atomic' | 'settings'>
  engine: Pick<Engine, 'assessRelease' | 'report' | 'recordAcceptance'>
  github: Pick<SourceContext, 'notify' | 'config' | 'commands' | 'deployment' | 'threads'>
  signal: AbortSignal
  paused(): boolean
  record(ticketId: string, fields: Record<string, string | boolean>): void
  problem(): void
}

const { inbox, proof } = KV.release
const refusal = (reason: string) => new UserError('notAdmissible', { reason })
const remote = z.object({ state: z.enum(['OPEN', 'CLOSED', 'MERGED']), headRefOid: z.string().regex(/^[a-f0-9]{40}$/),
  mergeCommit: z.object({ oid: z.string().regex(/^[a-f0-9]{40}$/) }).nullish(), mergedAt: z.iso.datetime().nullish() })
const terminal = (r: Release) => ['succeeded', 'failed', 'cancelled'].includes(r.status)
const rejected: Record<string, string> = {
  unconfigured: '未配置部署入口，不自动部署。', invalid: '部署配置无效，请管理员核对。', forbidden: '没有该环境的部署权限。',
  ambiguous: '请在原话题明确部署目标。', revoked: '部署许可已撤销。', replay: '本次部署授权已处理。',
}

/** Only the host can turn verified original replies into grants. Reconciliation runs independently of PR watchers and Debug. */
export class Releases {
  private readonly ledger: ReleaseLedger
  private checking?: Promise<void>
  private requested = false
  private readonly executing = new Set<string>()
  constructor(private readonly host: Host, stateDir: string) { this.ledger = new ReleaseLedger(stateDir) }

  completed(id: string): Release | undefined {
    const grant = this.ledger.get(id)
    return grant?.status === 'succeeded' ? grant : undefined
  }

  start(): void {
    const timer = setInterval(() => this.refresh(), 10_000)
    timer.unref?.()
    this.host.signal.addEventListener('abort', () => clearInterval(timer), { once: true })
    this.refresh()
  }
  async drain(): Promise<void> { await this.checking }
  refresh(): void { void this.check().catch(() => this.host.problem()) }

  event(event: DomainEvent): void {
    const { store } = this.host
    if (event.type === 'ticket.ended') {
      const ticket = store.tickets.get(event.data.ticketId)
      if (ticket?.review || ticket?.releaseId) {
        if (ticket.review && event.data.by !== 'human' && store.keys(inbox).some(k => store.get(k)?.ticketId === ticket.id)) {
          throw refusal('Deployment intent has not been saved; retain the review and retry reconciliation')
        }
        store.afterCommit(() => this.refresh())
      }
      return
    }
  }
  retain(reply: Trigger, tickets: Ticket[]): boolean {
    if (!reply.human || !['feishu', 'local'].includes(reply.source)) return false
    let retained = false
    for (const ticket of tickets) {
      if (!ticket.review?.published) continue
      const intent = this.intent(ticket, reply)
      if (!intent || (intent.deploy === undefined && !['deploy', 'both'].includes(intent.revoke ?? ''))) continue
      this.host.store.set(inbox(key(ticket.id, reply.id)), { ticketId: ticket.id, triggerId: reply.id })
      retained = true
    }
    if (retained) this.host.store.afterCommit(() => this.refresh())
    return retained
  }
  private intent(ticket: Ticket, reply: Trigger) {
    const text = reviewReplyText(reply, ticket.id)
    if (!text || !ticket.review) return
    return parseReviewIntent(text, ticket.review.number, ticket.review.repository) ?? parseReviewRevocation(text)
  }
  beforeMerge(ticketId: string, triggerId: string): void {
    const { store } = this.host
    const ticket = store.tickets.get(ticketId), reply = store.triggers.get(triggerId)
    if (!ticket || !reply) throw refusal('Missing source confirmation')
    const intent = this.intent(ticket, reply)
    if (intent?.deploy === undefined && !intent?.revoke) return
    this.consume()
    const result = store.get(proof(ticketId, triggerId))
    if (!result || !['authorized', 'revoked', 'unconfigured', 'forbidden', 'ambiguous', 'invalid'].includes(result)) {
      throw refusal('Deployment intent not verified')
    }
  }
  private notice(triggerId: string, id: string, text: string, ticketId?: string): void {
    const channel = this.host.store.triggers.get(triggerId)?.channel
    if (channel) this.host.github.notify({ id: key('release-notice', triggerId, id), channel, kind: 'notice', sourceOnly: true, text,
      ...channel.source === 'local' && ticketId && { ticketId } })
  }
  private consume(): void {
    const { store } = this.host
    for (const k of store.keys(inbox)) {
      const { ticketId, triggerId } = store.get(k)!
      const ticket = store.tickets.get(ticketId), reply = store.triggers.get(triggerId)
      const review = ticket?.review, published = review?.published
      if (!ticket || !reply || !review || !published) throw new Error('Missing deployment evidence')
      const intent = this.intent(ticket, reply)
      const error = intent && reviewReplyError(store, ticket, reply, intent)
      let result: string = error?.code ?? 'inactive'
      if (error?.code === 'ambiguous') {
        this.notice(triggerId, 'ambiguous', '请在原话题写明仓库全名和 PR 编号。')
      } else if (intent && !error && !published.invalidated && ticket.ended?.by !== 'human'
        && (intent.deploy === undefined || afterReviewConflict(ticket, reply))) {
        const { repository, number } = review
        const origin = { ticketId, repository, number, source: reply.source, actor: reply.actor.id, at: reply.at }
        try {
          if (intent.deploy !== undefined) {
            const grant = this.ledger.grant({ ...origin, receivedAt: store.triggers.disposition(triggerId)!.at,
              receipt: published.receipt, triggerId, sha: published.sha, target: intent.deploy })
            result = grant.ok ? 'authorized' : grant.reason
            if (grant.ok) this.record(this.ledger.get(grant.id)!)
            if (!grant.ok) this.notice(triggerId, result, `${repository}#${number}：${rejected[result] ?? '未获部署授权。'}`, ticketId)
          } else {
            // A superseding report must not hide an earlier grant from a withdrawal in this conversation.
            for (const prior of conversationReviews(store, reply, number)) {
              if (prior.review?.repository === repository) this.ledger.revoke({ ...origin, ticketId: prior.id })
            }
            result = 'revoked'
          }
        } catch {
          this.notice(triggerId, 'storage', '部署授权暂时无法保存，已保留请求并暂停相关操作。请管理员检查本地存储。', ticketId)
          throw new Error('Deployment authorization storage unavailable')
        }
      }
      store.atomic(() => { store.set(proof(ticketId, triggerId), result); store.delete(k) })
      this.host.record(ticketId, { triggerId, status: ['revoked', 'authorized'].includes(result) ? result : 'rejected', reason: result })
    }
  }
  check(): Promise<void> {
    this.requested = true
    return this.checking ??= Promise.resolve().then(async () => {
      while (this.requested && !this.host.signal.aborted) {
        this.requested = false
        this.consume()
        const pending = this.ledger.pending()
        if (this.host.paused()) {
          for (const r of pending) if (r.reason !== 'paused') this.ledger.hold(r.id, 'paused')
          return
        }
        // Bound concurrent remote reads without making every grant wait behind a stalled PR.
        const next = pending.values()
        const worker = async () => {
          for (const r of next) {
            if (this.host.signal.aborted || this.host.paused()) return
            try { await this.reconcile(r) } catch { this.host.problem() }
          }
        }
        await Promise.all(Array.from({ length: Math.min(pending.length, 4) }, worker))
      }
    }).finally(() => { delete this.checking })
  }
  private admitted(r: Release): boolean {
    const { store, github } = this.host
    const ticket = store.tickets.get(r.ticketId), review = ticket?.review?.published
    const reply = store.triggers.get(r.triggerId), settings = store.settings()
    return !!ticket && ticket.ended?.by !== 'human' && !!reply?.human && afterReviewConflict(ticket, reply) && reply.actor.id === r.actor && reply.source === r.source
      && conversationReviews(store, reply, r.number).find(t => t.review?.repository === r.repository)?.id === ticket.id
      && review?.receipt === r.receipt && review.sha === r.sha && !review.invalidated
      && !!allowedSender(settings, reply.actor) && !listedBot(settings, reply.actor) && !!github.config(reply.source)
      && !!github.config('github') && ticket.review?.number === r.number && reviewTarget(github, ticket, 'deploy') === r.repository
  }
  private async reconcile(item: Release): Promise<void> {
    const { store, engine, github, signal } = this.host
    let r = this.ledger.get(item.id)!
    if (terminal(r)) return this.finish(r)
    // Source plugins register after the runtime is ready. Absence during startup is not a revocation.
    if (!github.config('github') || (!github.config(r.source) && store.settings().sources[r.source]?.enabled)) return
    if (!this.admitted(r)) this.ledger.cancel(r.id, 'permission_lost')
    r = this.ledger.get(r.id)!
    if (terminal(r)) return this.finish(r)
    if (r.status === 'waiting') {
      const cli = github.commands.forRepository(r.repository).withSignal(AbortSignal.any([signal, AbortSignal.timeout(10_000)]))
      const pr = remote.parse(await cli.gh(['pr', 'view', String(r.number), '--repo', r.repository, '--json', 'state,headRefOid,mergeCommit,mergedAt']))
      if (signal.aborted || this.host.paused()) return
      this.consume()
      r = this.ledger.get(r.id)!
      if (terminal(r)) return this.finish(r)
      if (pr.headRefOid !== r.sha || pr.state === 'CLOSED') {
        this.ledger.cancel(r.id, pr.headRefOid !== r.sha ? 'head_changed' : 'closed')
        return this.finish(this.ledger.get(r.id)!)
      }
      if (pr.state !== 'MERGED') return
      this.ledger.discover(r.id)
      if (!pr.mergeCommit || !pr.mergedAt) return
      r = this.ledger.merged(r.id, pr.mergeCommit.oid, pr.mergedAt)
      this.record(r)
    }
    if (!r.executionId || terminal(r)) return this.finish(r)
    const previous = r.deploymentTicketId && store.tickets.get(r.deploymentTicketId)
    const renewed = previous && previous.ended && r.status === 'queued' && r.receivedAt && r.receivedAt > previous.ended.at
      && r.triggerId !== previous.origin.triggerId ? previous.id : undefined
    if (!r.deploymentTicketId || renewed) {
      const decision = engine.assessRelease(r.triggerId, r.executionId, r.repository, `部署 ${r.repository}#${r.number} 到 ${r.target}`, renewed)
      if (!decision.ticketId) return
      r = renewed ? this.ledger.rebind(r.id, renewed, decision.ticketId) : this.ledger.bind(r.id, decision.ticketId)
    }
    const task = store.tickets.get(r.deploymentTicketId!)
    if (!task || task.releaseId !== r.executionId) throw new Error('Deployment binding unavailable')
    if (task.ended) this.ledger.cancel(r.id, 'stopped')
    if (latestAssignment(task)?.state === 'pending' && r.reason !== 'queued') this.ledger.hold(r.id, 'queued')
    if (task.ended || latestAssignment(task)?.state === 'running') await this.run(task)
  }
  /** Called by the normal launch effect after reserving a slot, or to query an interrupted deployment. */
  async run(task: Ticket): Promise<void> {
    if (!task.releaseId || this.executing.has(task.releaseId)) return
    this.executing.add(task.releaseId)
    try {
      const { store, signal } = this.host
      for (const r of this.ledger.pending().filter(row => row.executionId === task.releaseId)) {
        this.consume()
        if (signal.aborted || this.host.paused()) return
        if (!this.host.github.config('github') || (!this.host.github.config(r.source) && store.settings().sources[r.source]?.enabled)) continue
        const bound = r.deploymentTicketId ?? this.ledger.bind(r.id, task.id).deploymentTicketId
        if (bound !== task.id) continue
        if (!this.admitted(r) || store.tickets.get(task.id)?.ended) this.ledger.cancel(r.id, 'stopped')
        const current = this.ledger.get(r.id)!
        const mayStart = () => {
          this.consume()
          const latest = store.tickets.get(task.id)
          if (!latest || latest.ended) this.ledger.cancel(r.id, 'stopped')
          const assignment = latest && latestAssignment(latest)
          return !!latest && !latest.ended && assignment?.state === 'running' && assignment.report?.state !== 'failed'
            && !signal.aborted && !this.host.paused() && this.admitted(r)
        }
        if (current.status === 'queued' && !mayStart()) continue
        const result = terminal(current) ? current : await this.ledger.run(r.id, signal, mayStart)
        if (!signal.aborted) { this.record(result); this.finish(result) }
        if (!terminal(result)) break
      }
    } finally { this.executing.delete(task.releaseId) }
  }
  private record(r: Release): void {
    const fields = { releaseId: r.id, triggerId: r.triggerId, authorizedAt: r.at,
      status: r.status === 'unknown' ? 'unconfirmed' : r.status }
    for (const name of ['executionId', 'commit', 'mergedAt', 'discoveredAt', 'queuedAt', 'startedAt', 'reason',
      'receivedAt', 'persistedAt', 'checkedAt', 'reportedAt', 'reportStatus'] as const) {
      if (r[name]) Object.assign(fields, { [name]: r[name] })
    }
    if (r.snapshot) {
      const { healthy, workerFree, resourceFree } = r.snapshot
      Object.assign(fields, { healthy, workerFree, resourceFree })
    }
    this.host.record(r.ticketId, fields)
  }
  private finish(r: Release): void {
    if (!terminal(r)) return
    const { store, engine } = this.host
    const outcome = r.status === 'succeeded' ? '部署成功' : r.status === 'failed' ? '部署失败' :
      r.reason === 'head_changed' ? '提交已变更，未部署，请重新审查' : '部署已取消'
    const text = `${r.repository}#${r.number} · ${r.target}：${outcome}。`
    const receiptId = key('release-notice', r.triggerId, r.id)
    if (!store.receipts.get(receiptId)) store.atomic(() => {
      const task = r.deploymentTicketId && store.tickets.get(r.deploymentTicketId)
      const shared = r.status === 'cancelled' && r.executionId && this.ledger.pending().some(other =>
        other.id !== r.id && other.executionId === r.executionId && other.status !== 'cancelled')
      if (task && !task.ended && !shared) engine.report(task.id, { state: r.status === 'succeeded' ? 'ready' : 'dropped', summary: text })
      if (r.status === 'succeeded') recordDeployment(store, engine, r)
      // A shared execution may belong to another Dispatcher. Only identify its task to the originating grant.
      this.notice(r.triggerId, r.id, text, task && task.origin.triggerId === r.triggerId ? task.id : r.ticketId)
    })
    const receipt = store.receipts.get(receiptId)
    if (!receipt || receipt.status === 'pending') return
    this.ledger.ack(r.id, { status: receipt.status, sentAt: receipt.sentAt })
    this.record(this.ledger.get(r.id)!)
  }
}
