import { randomUUID } from 'node:crypto'
import { latestAssignment, type Ticket } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { mergeCenterPull, panelAudit, panelLatest, panelNotice, readCenterPull, requireMergeable, type PanelMerge } from '../sources/github-center.ts'
import { boundPull, ownsBranch, recordPanelMerge } from '../sources/github-pull.ts'
import { githubPage } from '../sources/github-trigger.ts'
import type { SourceContext } from '../sources/host.ts'
import { dispatcherOf, LOCAL, OWNER } from '../sources/local.ts'
import type { CenterPull, CenterTarget, MergePreview } from './api.ts'

function bindings(source: SourceContext, ticket: Ticket) {
  if (!source.configured()) return []
  return (ticket.follows ?? []).flatMap(follow => {
    const bound = boundPull(source, ticket, follow.thread)
    if (!bound || bound.thread.context?.includes(ticket.id)) return []
    const { scope, number, prior } = bound, { repository } = scope
    const item = ticket.acceptance?.items.find(item => item.pull?.thread === follow.thread)
    const state = follow.closed?.outcome ?? prior?.state ?? item?.pull?.state ?? 'unknown'
    const active = follow.own && !ticket.review && !ticket.releaseId && !ticket.ended && !follow.closed && state !== 'merged' && state !== 'closed'
      && bound.thread.subscriptions.includes(ticket.id) && (!!prior || bound.thread.meta.isPr === true)
      && (!ticket.acceptance || !!item && item.status !== 'replaced' && item.pull?.state === 'open'
        && item.pull.number === number && item.pull.repository === repository)
    const draft = prior && typeof bound.thread.meta.pullDraft === 'boolean' ? bound.thread.meta.pullDraft
      : item?.pull?.draft ?? false
    const pull: CenterPull = { repository, number, url: githubPage(repository, number, true), state,
      sha: prior?.head_sha ?? item?.pull?.sha, actionable: active && !draft, ...active && draft && { error: '草稿 PR 不可合入' } }
    return [{ pull, scope, active, thread: follow.thread, key: `${ticket.id}:${repository}:${number}:${pull.sha}:${draft}` }]
  })
}

function binding(source: SourceContext, ticket: Ticket, target: CenterTarget) {
  if (latestAssignment(ticket)?.report?.state === 'handoff') throw new Error('请先处理待接手事项')
  const match = bindings(source, ticket).find(({ pull }) => pull.repository === target.repository && pull.number === target.number)
  if (!match?.active) throw new Error('工单没有此 PR 的有效合入绑定，请刷新')
  return match
}

type Version = CenterTarget & { id: string; head: string; base: string; sha: string; account: string }
type Confirmation = Version & { ticketId: string; origin: string; dispatcher: string; thread: string; expires: number; previous?: string }
type Snapshot = Awaited<ReturnType<typeof readCenterPull>>

function matches(version: Version, { pr, pull, account }: Snapshot) {
  return version.id === pr.id && version.account === account && version.repository === pull.repository && version.number === pull.number
    && version.head === pull.head && version.base === pull.base && version.sha === pull.sha
}

function revalidate(source: SourceContext, ticket: Ticket, confirmation: Confirmation) {
  const { ticketId, origin, thread, account } = confirmation
  const request = source.triggers.get(ticket.origin.triggerId)
  if (ticket.id !== ticketId || request?.id !== origin || request.actor.source !== LOCAL || dispatcherOf(request) !== confirmation.dispatcher
    || binding(source, ticket, confirmation).thread !== thread || source.deployment.github.login !== account) {
    throw new Error('工单归属、账号或 PR 绑定已变更，请重新确认')
  }
  if (Date.now() >= confirmation.expires) throw new Error('确认已过期，请重新确认')
  if (!ownsBranch(source, ticket, confirmation.head)) throw new Error('PR 来源分支与工单不符，请重新确认')
}

/** One runtime per deployment. Confirmation secrets never leave memory or enter the audit log. */
export class CenterPulls {
  private readonly cache = new Map<string, { expires: number; value: Promise<CenterPull> | CenterPull }>()
  private readonly confirmations = new Map<string, Confirmation>()
  private refreshing = 0

  constructor(private readonly verifyOwner: typeof import('./owner-presence.ts').verifyOwner) {}

  /** No waiting or backlog: the next panel poll picks up results and fills any free slots. */
  panelList(source: SourceContext, ticket: Ticket, detail: boolean): Promise<CenterPull[]> {
    return this.rows(source, ticket, detail ? 'refresh' : 'cached')
  }

  list(source: SourceContext, ticket: Ticket, detail: boolean): Promise<CenterPull[]> {
    return this.rows(source, ticket, detail ? 'wait' : 'cached')
  }

  private rows(source: SourceContext, ticket: Ticket, mode: 'refresh' | 'cached' | 'wait') {
    return Promise.all(bindings(source, ticket).map(async ({ pull, active, thread, key }) => {
      if (!active) return pull
      const known = this.cache.get(key)
      let value = known && known.expires > Date.now() ? known.value : undefined
      if (!value && (mode === 'wait' || mode === 'refresh' && this.refreshing < 4)) {
        const commands = source.commands.forRepository(pull.repository)
        if (mode === 'refresh') this.refreshing++
        const pending: Promise<CenterPull> = readCenterPull(commands, pull.number).then(result => result.pull,
          (error: Error): CenterPull => ({ ...pull, state: 'unknown', error: error.message })).then(fresh => {
          if (mode === 'refresh') this.refreshing--
          const latest = this.cache.get(key)
          if (latest?.value === pending) latest.value = fresh
          return latest?.value instanceof Promise ? fresh : latest?.value ?? fresh
        })
        this.remember(key, pending)
        value = pending
      }
      if (value instanceof Promise && mode === 'wait') value = await value
      const result = !value || value instanceof Promise ? pull : value
      // A code-only handoff is a single decision, even if GitHub later stops marking the PR as a draft.
      if (latestAssignment(ticket)?.report?.state === 'handoff') return { ...result, actionable: false }
      const operation = source.state.get(panelNotice(thread))
      const last = operation && source.state.get(panelAudit(operation))
      if (result.actionable && last && last.ticketId === ticket.id && (last.state === 'sending' || last.state === 'unknown')) {
        return { ...result, error: '合入正在进行或结果未知，请先核实 GitHub 状态' }
      }
      return result
    }))
  }

  private remember(key: string, value: Promise<CenterPull> | CenterPull) {
    if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!)
    this.cache.set(key, { expires: Date.now() + 60_000, value })
  }

  async preview(source: SourceContext, ticket: Ticket, target: CenterTarget, recheck: () => Ticket): Promise<MergePreview> {
    const { thread, key, pull: address } = binding(source, ticket, target)
    const dispatcher = dispatcherOf(source.triggers.get(ticket.origin.triggerId))
    if (!dispatcher) throw new Error('无法核实工单归属，请刷新')
    const snapshot = await readCenterPull(source.commands.forRepository(address.repository), address.number)
    const { pull, pr, account } = snapshot
    this.remember(key, pull)
    requireMergeable(snapshot)
    const previous = source.state.get(panelLatest(pr.id))
    if (previous) {
      const attempt = source.state.get(panelAudit(previous))
      if (!attempt || attempt.state === 'merged') throw new Error('已有合入记录，请核实 GitHub 状态')
      // A new preview is the only retry path. Allow time for an interrupted request to settle first.
      if (attempt.state !== 'rejected' && Date.now() - Date.parse(attempt.startedAt) < 120_000) {
        throw new Error('此 PR 正在合入或结果未知，请稍后重新核实')
      }
    }
    const { repository, number, head, base, sha } = pull
    const confirmation = { repository, number, head, base, sha, account, id: pr.id, ticketId: ticket.id,
      origin: ticket.origin.triggerId, dispatcher, thread, expires: Date.now() + 120_000, previous }
    revalidate(source, recheck(), confirmation)
    for (const [token, entry] of this.confirmations) if (Date.now() >= entry.expires) this.confirmations.delete(token)
    const token = randomUUID()
    this.confirmations.set(token, confirmation)
    return { pull, token }
  }

  async merge(source: SourceContext, ticket: Ticket, token: string, recheck: () => Ticket,
    signal: AbortSignal = AbortSignal.timeout(120_000)): Promise<CenterPull> {
    const confirmed = this.confirmations.get(token)
    this.confirmations.delete(token)
    if (!confirmed || confirmed.ticketId !== ticket.id) throw new Error('确认无效或已使用，请重新确认')
    const { key, scope } = binding(source, ticket, confirmed)
    signal.throwIfAborted()
    revalidate(source, recheck(), confirmed)
    const { repository, number, head, base, sha, id, thread, ticketId } = confirmed
    await this.verifyOwner({ repository, number, head, base, sha }, signal)
    signal.throwIfAborted()
    revalidate(source, recheck(), confirmed)
    const commands = source.commands.forRepository(repository)
    const latest = await readCenterPull(commands.withSignal(signal), number)
    this.remember(key, latest.pull)
    if (!matches(confirmed, latest)) throw new Error('PR 分支或提交已更新，请重新确认')
    requireMergeable(latest)

    const operation = randomUUID()
    const audit: PanelMerge = { operation, actor: OWNER, account: confirmed.account, dispatcher: confirmed.dispatcher, ticketId, thread, id, repository, number,
      head: confirmed.head, base: confirmed.base, sha, startedAt: new Date().toISOString(), state: 'sending' }
    source.atomic(() => {
      revalidate(source, recheck(), confirmed)
      signal.throwIfAborted()
      if (source.state.get(panelLatest(id)) !== confirmed.previous) throw new Error('此 PR 已有新的合入操作，请刷新')
      source.state.set(panelAudit(operation), audit)
      source.state.set(panelLatest(id), operation)
      source.state.set(panelNotice(thread), operation)
    })
    const response = await mergeCenterPull(commands, number, sha)
    // Even an acknowledged PUT is not evidence that the confirmed PR and target were merged.
    const verified = await readCenterPull(commands, number).catch(() => undefined)
    if (verified) this.remember(key, verified.pull)
    const other = verified?.pull.state === 'merged' && verified.pr.mergedBy && !sameName(verified.pr.mergedBy.login, confirmed.account)
    const refused = other ? 'PR 已由其他账号合入，请刷新查看 GitHub 状态' : response.rejected
    if (refused) {
      source.state.set(panelAudit(operation), { ...audit, state: 'rejected', reason: refused, finishedAt: new Date().toISOString() })
      throw new Error(refused)
    }
    if (!verified || !matches(confirmed, verified) || verified.pull.state !== 'merged' || !verified.pr.mergeCommit
      || (response.commit ? response.commit !== verified.pr.mergeCommit.oid : !verified.pr.mergedBy)) {
      const reason = '合入结果未知，请先核实 GitHub 状态，勿重复提交'
      source.state.set(panelAudit(operation), { ...audit, state: 'unknown', reason })
      throw new Error(reason)
    }
    const { pull, pr } = verified
    source.atomic(() => {
      source.state.set(panelAudit(operation), { ...audit, state: 'merged', commit: pr.mergeCommit!.oid, finishedAt: new Date().toISOString() })
      recordPanelMerge({ ...source, commands, repositoryScope: scope }, { number, repository, html_url: pull.url, state: 'closed',
        merged: true, draft: pr.isDraft, merged_at: pr.mergedAt, closed_at: pr.closedAt, user: { login: confirmed.account },
        head: { sha, ref: pull.head, repo: { full_name: repository } } })
    })
    return pull
  }
}
