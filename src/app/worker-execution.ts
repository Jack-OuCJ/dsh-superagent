import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { liveTicket, type Ticket } from '../core/index.ts'
import { delegationSessionId, delegationWorkerId } from '../delegation-id.ts'
import { ticketOfSession, workerSessionId } from '../executor/dsh.ts'
import type { SessionsHost } from './sessions.ts'

type Target = 'local' | 'remote' | 'subagent'
type Resolve = (agent: ToolExecution['agent'], target: Target) => Readonly<Record<string, string | undefined>> | undefined

/** The bundle also builds against pre-isolation DSH declarations. Never emulate a missing host policy. */
export interface ExecutionHost {
  registerExecutionEnv(contributor: { name: string; resolve: Resolve }): () => void
  requireExecutionEnv(name: string, sessionId: SessionId): void
  executionEnv: Resolve
}

export function executionHost(ctx: Context): ExecutionHost {
  const host = ctx.get('shellEnv') as ExecutionHost | undefined
  if (typeof host?.registerExecutionEnv !== 'function' || typeof host.requireExecutionEnv !== 'function'
    || typeof host.executionEnv !== 'function') {
    throw new Error('Incompatible host: upgrade DSH before enabling dsh-superagent (shellEnv execution policies required)')
  }
  return host
}

const policy = 'dsh-superagent'
const unavailable = () => new Error('Cannot verify Worker execution environment')

/** Only a validated delegation side Session links its children back to a Worker. Other side chats and rewinds are ordinary. */
function parentOf(id: SessionId, header: Agent['session']['header']): SessionId | undefined {
  const worker = delegationWorkerId(id)
  const origin: string | undefined = header.origin
  if (worker) {
    if (origin !== 'side' || header.parentSession !== worker) throw unavailable()
  } else if (origin && origin !== 'subagent') return undefined
  if (origin === 'subagent' && !header.parentSession) throw unavailable()
  return header.parentSession
}

/** Resolve immutable lineage once per Agent. Shell execution is synchronous: absence during recovery is not a negative lookup. */
export class WorkerExecution {
  private readonly owners = new WeakMap<Agent, string | null>()
  private readonly lookups = new Map<Agent, Promise<void>>()
  constructor(private readonly host: Pick<SessionsHost, 'shellEnv' | 'context' | 'store' | 'workerEnvironment' | 'lifetime'>) {}

  /** Keep the requirement, not the callback, across setup failures, stop and hot reload. */
  requireWorker(ticket: Ticket): void {
    if (ticket.releaseId) return
    const worker = workerSessionId(ticket.id)
    this.host.shellEnv.requireExecutionEnv(policy, worker as SessionId)
    this.host.shellEnv.requireExecutionEnv(policy, delegationSessionId(worker) as SessionId)
  }

  install(admitted: (agent: Agent) => boolean): () => Promise<void> {
    const { shellEnv, store, context } = this.host
    for (const ticket of store.tickets.list()) this.requireWorker(ticket)
    const dispose = shellEnv.registerExecutionEnv({ name: policy, resolve: (agent, target) => {
      if (!agent) return undefined
      const direct = ticketOfSession(agent.id)
      const owner = this.owners.get(agent)
      const ticket = owner ? store.tickets.get(owner) : direct ? store.tickets.get(direct) : undefined
      if (!ticket) {
        if (owner || admitted(agent) || (owner === undefined && parentOf(agent.id, agent.session.header))) throw unavailable()
        return undefined
      }
      if (!ticket.execution || ticket.releaseId || !liveTicket(ticket) || target === 'remote' || this.host.lifetime.aborted
        || context.agents.get(agent.id) !== agent || (!delegationWorkerId(agent.id) && !admitted(agent))) throw unavailable()
      return this.host.workerEnvironment
    } })
    const detach = context.on('agent/created', async ({ agent }) => { await this.track(agent); return undefined })
    // A bad pre-existing child is denied by resolve() and guarded by attachWorkers(), not a reason to fail unrelated Tickets.
    for (const agent of context.agents.list?.() ?? []) void this.track(agent).catch(() => {})
    return async () => {
      detach()
      await Promise.allSettled(this.lookups.values())
      dispose()
    }
  }

  async ticketForChild(agent: Agent): Promise<Ticket | undefined> {
    await this.track(agent)
    if (this.host.lifetime.aborted) return undefined
    const owner = this.owners.get(agent)
    return owner ? this.host.store.tickets.get(owner) : undefined
  }

  private async track(agent: Agent): Promise<void> {
    if (this.owners.has(agent)) return
    const lookup = this.lookups.get(agent)
    if (lookup) return lookup
    const pending = this.trace(agent, new Set([agent.id]), parentOf(agent.id, agent.session.header))
    if (!pending) return
    const checked = pending.catch(() => { throw unavailable() }).finally(() => this.lookups.delete(agent))
    this.lookups.set(agent, checked)
    return checked
  }

  /** A fully live chain, including an ordinary one, never waits on I/O. */
  private trace(agent: Agent, chain: Set<SessionId>, parent: SessionId | undefined): Promise<void> | void {
    const { context, store, shellEnv } = this.host
    while (parent) {
      if (chain.has(parent)) throw unavailable()
      const owner = ticketOfSession(parent)
      if (owner !== undefined && store.tickets.get(owner)) {
        for (const id of chain) shellEnv.requireExecutionEnv(policy, id)
        this.owners.set(agent, owner)
        return
      }
      chain.add(parent)
      const live = context.agents.get(parent)
      if (!live) return this.restore(agent, chain, parent)
      parent = parentOf(parent, live.session.header)
    }
    this.owners.set(agent, null)
  }

  private async restore(agent: Agent, chain: Set<SessionId>, id: SessionId): Promise<void> {
    const found = await this.host.context.sessionPersistence.stat(id, { signal: AbortSignal.timeout(30_000) })
    if (found?.header.id !== id) throw unavailable()
    return this.trace(agent, chain, parentOf(id, found.header))
  }
}
