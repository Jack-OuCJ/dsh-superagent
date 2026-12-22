import { isDeepStrictEqual } from 'node:util'
import { deliveryGithub } from '../app/acceptance.ts'
import { applyAcceptance, validatePendingDelivery } from '../core/acceptance.ts'
import { UserError, executionBranch, runningAssignment, type PendingPull, type Ticket } from '../core/index.ts'
import { held, deliveryVersion, version } from './recovery.ts'
import type { ExecutorToolsHost } from '../app/tools/executor.ts'
import { claimPull, findPendingPull, matchesPendingPull, pendingPullAbsent, pullFact, ticketScopeOf, type Pull } from '../sources/github-pull.ts'
import type { SourceContext } from '../sources/host.ts'

type Host = Pick<ExecutorToolsHost, 'store' | 'github' | 'permitted' | 'engine' | 'verifyDelivery'>

function intent(host: Host, ticket: Ticket, sha: string, delivery?: PendingPull['delivery']): PendingPull | undefined {
  const { github, store } = host
  const assignment = runningAssignment(ticket)
  if (held(ticket) || ticket.review || !ticket.execution || !assignment || store.settings().paused || host.permitted?.(ticket) !== true
    || !github.configured() || !github.config('github') || !github.triggers.get(ticket.origin.triggerId)) return
  const repository = delivery?.item.repository ?? ticketScopeOf(github, ticket)?.repository
  if (!repository) return
  return { repository, branch: executionBranch(ticket.execution), sha, account: github.deployment.github.login,
    assignment: assignment.id, revision: ticket.acceptance?.revision ?? 0, version: deliveryVersion(ticket), ...delivery && { delivery } }
}

/** In the progress report transaction, before the Worker receives the go-ahead to attempt creation. */
export function registerPendingPull(host: Host, ticket: Ticket, sha: string, delivery?: PendingPull['delivery']) {
  if (ticket.pendingPull) throw new UserError('notAdmissible', { reason: 'PR creation pending verification; do not repeat it' })
  const pending = intent(host, ticket, sha, delivery)
  if (!pending) throw new UserError('notAdmissible', { reason: 'No active development assignment with an enabled GitHub repository' })
  rejectReplay(ticket, pending)
  if (delivery) validatePendingDelivery(ticket.acceptance, delivery)
  host.engine.recordPullCreation(ticket.id, pending)
  return pending
}

function rejectReplay(ticket: Ticket, pending: PendingPull) {
  const known = ticket.pullReceipts?.find(r => r.repository === pending.repository && r.branch === pending.branch && r.sha === pending.sha)
  if (known) throw new UserError('notAdmissible', { reason: `Already verified ${known.repository}#${known.number}; do not create it again` })
}

/** Only a verified delivery binding can correct an unstaged execution-repository intent. */
export async function legacyCorrection(host: Host, ticket: Ticket, binding: { github: SourceContext; pull: Pull & { repository: string } }, signal: AbortSignal) {
  const pending = ticket.pendingPull
  if (!pending || pending.delivery || ticket.mandate.strength !== 'explicit') return
  const { github, pull } = binding
  const original = intent(host, ticket, pending.sha)
  if (!original || original.repository === pull.repository) return
  if (pending.repository !== original.repository && pending.repository !== pull.repository) return
  const corrected = { ...pending, repository: pull.repository }
  if (!matchesPendingPull(github, corrected, pull)) return
  rejectReplay(ticket, corrected)
  const source = deliveryGithub(host.github, ticket, original.repository)
  const absent = await pendingPullAbsent(source, ticket, original, signal)
  signal.throwIfAborted()
  if (!absent) throw new UserError('notAdmissible', { reason: 'Cannot rule out the pending creation in the execution repository' })
  return { from: original.repository, to: pull.repository }
}

/** Verify the numbered response in the report transaction. Only a manual retry may report a previous Assignment's PR. */
export function pendingConfirmation(host: Host, snapshot: Ticket, github?: SourceContext, pull?: Pull, correction?: { from: string; to: string }) {
  const fresh = host.store.tickets.get(snapshot.id), pending = fresh?.pendingPull
  if (!isDeepStrictEqual(snapshot.pendingPull, pending)) throw new UserError('notAdmissible', { reason: 'Pending PR changed; re-read the ticket' })
  if (!fresh || !pending) return
  const expected = intent(host, fresh, pending.sha, pending.delivery)
  const retried = fresh.assignments.some(a => a.id === pending.assignment && a.endedReason === 'retried')
  const receipt = correction ? { ...pending, repository: correction.to } : pending
  const original = correction ? { ...pending, repository: correction.from } : pending
  if (!github || !pull || !matchesPendingPull(github, receipt, pull) || !expected
    || runningAssignment(snapshot)?.id !== expected.assignment || deliveryVersion(snapshot) !== expected.version
    || !isDeepStrictEqual(retried ? { ...original, assignment: expected.assignment } : original, expected)) {
    throw new UserError('notAdmissible', { reason: 'PR does not match pending creation; verify the repository, ticket branch and head SHA' })
  }
  if (correction) rejectReplay(fresh, receipt)
  const { number, thread } = pullFact(github, pull)
  return () => host.engine.recordPullCreation(fresh.id, receipt, { number, thread })
}

/** Read-only remote reconciliation. Return the exact committed version, including the newly bound delivery. */
export async function reconcilePendingPull(host: Host, ticket: Ticket, signal: AbortSignal): Promise<string | undefined> {
  const pending = ticket.pendingPull
  if (!pending || signal.aborted || !ticket.execution) return
  const { delivery } = pending
  const current = () => {
    const fresh = host.store.tickets.get(ticket.id)
    if (!fresh || version(fresh) !== version(ticket) || !isDeepStrictEqual(fresh.execution, ticket.execution)
      || !isDeepStrictEqual(fresh.pendingPull, pending) || !isDeepStrictEqual(intent(host, fresh, pending.sha, delivery), pending)) return
    if (delivery && fresh.mandate.strength !== 'explicit') return
    return { fresh, github: deliveryGithub(host.github, fresh, pending.repository) }
  }
  const initial = current()
  if (!initial) return
  if (delivery) {
    if (!host.verifyDelivery) return
    await host.verifyDelivery(ticket.execution, signal, pending.repository)
  }
  const pull = await findPendingPull(initial.github, pending, signal)
  if (!pull || signal.aborted) return
  return host.store.atomic(() => {
    const target = current()
    if (!target || !matchesPendingPull(target.github, pending, pull)) return
    const fact = pullFact(target.github, pull)
    const plan = delivery && applyAcceptance(target.fresh.acceptance, delivery, fact)
    if (claimPull(target.github, ticket.id, pull, !!delivery, 'reconcile')) return
    if (plan) host.engine.recordAcceptance(ticket.id, plan)
    host.engine.recordPullCreation(ticket.id, pending, fact)
    return version(host.store.tickets.get(ticket.id)!)
  })
}
