import { isDeepStrictEqual } from 'node:util'
import { UserError, executionBranch, runningAssignment, type PendingPull, type Ticket } from '../core/index.ts'
import { held, deliveryVersion } from './recovery.ts'
import type { ExecutorToolsHost } from '../app/tools/executor.ts'
import { claimPull, findPendingPull, matchesPendingPull, pullFact, ticketScopeOf, type Pull } from '../sources/github-pull.ts'
import type { SourceContext } from '../sources/host.ts'

type Host = Pick<ExecutorToolsHost, 'store' | 'github' | 'permitted' | 'engine'>

function intent(host: Host, ticket: Ticket, sha: string): PendingPull | undefined {
  const { github, store } = host
  const assignment = runningAssignment(ticket)
  if (held(ticket) || ticket.review || !ticket.execution || !assignment || store.settings().paused || host.permitted?.(ticket) !== true
    || !github.configured() || !github.config('github') || !github.triggers.get(ticket.origin.triggerId)) return
  const scope = ticketScopeOf(github, ticket)
  if (!scope) return
  return { repository: scope.repository, branch: executionBranch(ticket.execution), sha, account: github.deployment.github.login,
    assignment: assignment.id, revision: ticket.acceptance?.revision ?? 0, version: deliveryVersion(ticket) }
}

/** In the progress report transaction, before the Worker receives the go-ahead to attempt creation. */
export function registerPendingPull(host: Host, ticket: Ticket, sha: string) {
  if (ticket.pendingPull) throw new UserError('notAdmissible', { reason: 'PR creation pending verification; do not repeat it' })
  const pending = intent(host, ticket, sha)
  if (!pending) throw new UserError('notAdmissible', { reason: 'No active development assignment with an enabled GitHub repository' })
  const known = ticket.pullReceipts?.find(r => r.repository === pending.repository && r.branch === pending.branch && r.sha === sha)
  if (known) throw new UserError('notAdmissible', { reason: `Already verified ${known.repository}#${known.number}; do not create it again` })
  host.engine.recordPullCreation(ticket.id, pending)
  return pending
}

/** Verify the numbered response in the report transaction. Only a manual retry may report a previous Assignment's PR. */
export function pendingConfirmation(host: Host, snapshot: Ticket, github?: SourceContext, pull?: Pull) {
  const fresh = host.store.tickets.get(snapshot.id), pending = fresh?.pendingPull
  if (!isDeepStrictEqual(snapshot.pendingPull, pending)) throw new UserError('notAdmissible', { reason: 'Pending PR changed; re-read the ticket' })
  if (!fresh || !pending) return
  const expected = intent(host, fresh, pending.sha)
  const retried = fresh.assignments.some(a => a.id === pending.assignment && a.endedReason === 'retried')
  if (!github || !pull || !matchesPendingPull(github, pending, pull) || !expected
    || runningAssignment(snapshot)?.id !== expected.assignment || deliveryVersion(snapshot) !== expected.version
    || !isDeepStrictEqual(retried ? { ...pending, assignment: expected.assignment } : pending, expected)) {
    throw new UserError('notAdmissible', { reason: 'PR does not match pending creation; verify the repository, ticket branch and head SHA' })
  }
  const { number, thread } = pullFact(github, pull)
  return () => host.engine.recordPullCreation(fresh.id, pending, { number, thread })
}

/** Read-only remote reconciliation. Never start work, submit a report, or retry a write here. */
export async function reconcilePendingPull(host: Host, ticket: Ticket, signal: AbortSignal): Promise<boolean> {
  const pending = ticket.pendingPull
  if (!pending || signal.aborted) return false
  const current = () => {
    const fresh = host.store.tickets.get(ticket.id)
    if (!fresh || !isDeepStrictEqual(fresh.pendingPull, pending) || !isDeepStrictEqual(intent(host, fresh, pending.sha), pending)) return
    const github = host.github
    return { ...github, repositoryScope: ticketScopeOf(github, fresh), commands: github.commands.forRepository(pending.repository) }
  }
  const github = current()
  if (!github) return false
  const pull = await findPendingPull(github, pending, signal).catch(() => undefined)
  if (!pull || signal.aborted) return false
  return host.store.atomic(() => {
    const target = current()
    if (!target || !matchesPendingPull(target, pending, pull) || claimPull(target, ticket.id, pull, false, 'reconcile')) return false
    host.engine.recordPullCreation(ticket.id, pending, pullFact(target, pull))
    return true
  })
}
