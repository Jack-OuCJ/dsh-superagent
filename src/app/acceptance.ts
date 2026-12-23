import { ArtifactMismatch } from '../executor/repositories.ts'
import { isDeepStrictEqual } from 'node:util'
import { applyAcceptance, artifactInvalidated, observeAcceptance, requiredIds, type AcceptanceUpdate, type PullFact } from '../core/acceptance.ts'
import { UserError, followupOwners, liveTicket, missingDeliveries, runningAssignment, threadKey, type PendingPull, type Ticket } from '../core/index.ts'
import { chooseExecutionRepository, claimPull, pullFact, readPull } from '../sources/github-pull.ts'
import { githubRepositoryScope } from '../sources/github-trigger.ts'
import type { SourceContext } from '../sources/host.ts'
import type { Release } from './release-ledger.ts'
import type { Store } from './store.ts'
import type { ExecutorToolsHost } from './tools/executor.ts'

type Storage = Pick<Store, 'tickets'>

type Writer = Pick<ExecutorToolsHost['engine'], 'recordAcceptance'>

export function observedDelivery(store: Storage, engine: Writer, fact: PullFact) {
  for (const ticket of store.tickets.open()) {
    const previous = ticket.acceptance
    if (!previous?.items.some(item => item.pull?.thread === fact.thread && item.repository === fact.repository)) continue
    const next = observeAcceptance(previous, fact)
    if (!isDeepStrictEqual(previous, next)) engine.recordAcceptance(ticket.id, next)
  }
}

/** The release ledger can finish before the GitHub poll that closes the subscription. */
export function recordDeployment(store: Storage, engine: Writer, grant: Release) {
  if (!verifiedRelease(store, grant)) return
  for (const ticket of store.tickets.open()) {
    const plan = ticket.acceptance
    const item = plan?.items.find(i => i.status !== 'replaced' && i.endpoint === 'deployed' && i.environment === grant.target
      && i.repository === grant.repository && i.pull?.number === grant.number && i.pull.sha === grant.sha)
    if (!plan || !item?.pull) continue
    const merged = observeAcceptance(plan, { ...item.pull, state: 'merged' })
    engine.recordAcceptance(ticket.id, applyAcceptance(merged, { evidence: { kind: 'deployment', id: item.id, version: grant.sha,
      revision: item.revision, environment: grant.target, trigger: grant.triggerId, receipt: grant.id } }))
  }
}

function verifiedRelease(store: Storage, grant: Release) {
  const review = store.tickets.get(grant.ticketId)?.review
  return grant.status === 'succeeded' && !!grant.commit && review?.number === grant.number && review.repository === grant.repository
    && !review.invalidated && !!review.published && !review.published.invalidated
    && review.published.receipt === grant.receipt && review.published.sha === grant.sha
}

function refused(reason: string) { return new UserError('notAdmissible', { reason }) }

export function deliveryGithub(ctx: SourceContext, ticket: Ticket, repository: string): SourceContext {
  const origin = ctx.triggers.get(ticket.origin.triggerId), ref = origin?.threads[0]
  if (!origin) throw refused('Unknown delivery origin')
  const choice = chooseExecutionRepository(ctx.deployment, origin, ref && ctx.threads.get(threadKey(ref)), repository)
  if ('refused' in choice) throw refused(choice.refused)
  const scope = githubRepositoryScope(ctx.deployment, repository)
  if (!scope || scope.repository !== repository) throw refused('Use the configured canonical owner/name')
  return { ...ctx, repositoryScope: scope, commands: scope.legacyKeys ? ctx.commands : ctx.commands.forRepository(scope.repository) }
}

export function checksFullPlan(update: AcceptanceUpdate | undefined, ready: boolean) {
  return ready || !!update?.seal || !!update?.integration
}

/** Read only the requested binding, or refresh the version set before accepting evidence or a final result. */
export async function prepareAcceptance(host: ExecutorToolsHost, ticket: Ticket, update: AcceptanceUpdate | undefined,
  number: number | null | undefined, ready: boolean, signal: AbortSignal, creating = false) {
  const staged = ticket.pendingPull?.delivery
  if (number && staged) {
    if (!isDeepStrictEqual(staged.item, update?.item) || (staged.integrationRequired !== undefined
      && update?.integrationRequired !== undefined && update.integrationRequired !== staged.integrationRequired)) {
      throw refused('Confirm the pending PR with the same delivery declaration')
    }
    update = { ...update, integrationRequired: staged.integrationRequired ?? update?.integrationRequired }
  }
  let previous = ticket.acceptance
  if (!update && !previous) return
  if (ticket.review || ticket.releaseId || !ticket.execution || ticket.mandate.strength !== 'explicit') throw refused('Expected an explicit development ticket')
  const item = update?.item
  if (item?.endpoint === 'artifact' && item.repository.includes('/')) throw refused('A local artifact requires its registered local name')
  let delivery: PendingPull['delivery']
  if (creating && update) {
    if (!item || item.endpoint === 'artifact' || Object.keys(update).some(key => key !== 'item' && key !== 'integrationRequired')) {
      throw refused('Register pending_pull only with a PR delivery item and optional integrationRequired')
    }
    delivery = { ...update, item }
  } else if (!!number !== (!!item && item.endpoint !== 'artifact')) throw refused('Bind each PR with its delivery item and pr_number')
  const targets = new Map<string, { repository: string; number?: number; artifact?: string; fingerprint?: string }>()
  const fullPlan = checksFullPlan(update, ready)
  const refresh = previous && fullPlan ? requiredIds(previous) : new Set<string>()
  const joint = update?.integration ?? (ready && previous?.integrationRequired ? previous.integration : undefined)
  for (const stamp of joint?.versions ?? []) refresh.add(stamp.id)
  // A new dependency can promote a formerly optional prerequisite into the required set.
  const expanding = (ready || update?.integration) && item?.dependsOn?.length
  for (const prior of previous?.items ?? []) {
    if (prior.status === 'replaced' || prior.id === item?.replaces) continue
    if (expanding || refresh.has(prior.id) || update?.evidence?.id === prior.id) {
      targets.set(prior.id, { ...prior, ...prior.pull && { number: prior.pull.number } })
    }
  }
  if (item) targets.set(item.id, { ...item, ...number && { number } })
  const authorize = (current: Ticket) => {
    if (host.permitted?.(current) !== true) throw refused('No active development assignment authorized for delivery')
  }
  if (targets.size) authorize(ticket)
  const reads: { id: string; github: SourceContext; pull: Awaited<ReturnType<typeof readPull>>; fact: PullFact }[] = []
  for (const [id, target] of targets) {
    const github = target.number || delivery ? deliveryGithub(host.github, ticket, target.repository) : undefined
    if (!host.verifyDelivery) throw refused('Workspace verification unavailable')
    if (!github && (!target.artifact || !target.fingerprint)) throw refused('A local artifact requires a path and SHA-256')
    try {
      await host.verifyDelivery(ticket.execution, signal, target.repository, target.artifact && target.fingerprint
        ? { artifact: target.artifact, fingerprint: target.fingerprint } : undefined)
    } catch (error) {
      const local = previous?.items.find(entry => entry.id === id && entry.artifact && entry.artifact === target.artifact
        && entry.repository === target.repository && entry.fingerprint === target.fingerprint)
      if (error instanceof ArtifactMismatch && previous && local && !signal.aborted) {
        const fresh = host.store.tickets.get(ticket.id)
        if (fresh && liveTicket(fresh) && isDeepStrictEqual(fresh.acceptance, previous)) {
          host.engine.recordAcceptance(ticket.id, artifactInvalidated(previous, id))
        }
      }
      throw error
    }
    if (github && target.number) {
      const pull = await readPull(github, target.number, signal)
      const fact = pullFact(github, pull)
      // A rejected report must not roll back an independently verified change to an existing PR.
      const known = previous?.items.find(entry => entry.pull?.thread === fact.thread)?.pull
      if (previous && known && !isDeepStrictEqual(known, fact)) {
        const refreshed = observeAcceptance(previous, fact)
        host.store.atomic(() => {
          const fresh = host.store.tickets.get(ticket.id)
          if (!fresh || !liveTicket(fresh) || !isDeepStrictEqual(fresh.acceptance, previous)) throw refused('Delivery changed; re-read the ticket')
          host.engine.recordAcceptance(fresh.id, refreshed)
        })
        previous = refreshed
      }
      reads.push({ id, github, pull, fact })
    }
  }
  // The receipt and the plan must use the same scoped read, even when other items were refreshed.
  const binding = reads.find(read => read.id === item?.id)
  const commit = () => {
    const { store } = host
    const current = store.tickets.get(ticket.id)
    if (!current || !liveTicket(current) || !isDeepStrictEqual(current.acceptance, previous)
      || !isDeepStrictEqual(current.execution, ticket.execution)) throw refused('Delivery changed during verification; re-read the ticket')
    if (targets.size) authorize(current)
    if (delivery) {
      if (runningAssignment(current)?.id !== runningAssignment(ticket)?.id || !isDeepStrictEqual(current.mandate, ticket.mandate)) {
        throw refused('Assignment changed during verification; re-read the ticket')
      }
      deliveryGithub(host.github, current, delivery.item.repository)
      return previous
    }
    if ((ready || update?.seal || update?.evidence || update?.integration || update?.change) && current.inputs.some(input =>
      input.kind === 'trigger' && input.human && !input.context && (input.readAt === null || current.undelivered.includes(input.id)))) {
      throw refused('Unread follow-up; reconcile the current requirements before reporting evidence')
    }
    const change = update?.change
    if (change) {
      const trigger = store.triggers.get(change.trigger), origin = store.triggers.get(ticket.origin.triggerId)
      if (!trigger?.human || !origin?.channel || trigger.channel?.thread !== origin.channel.thread || trigger.source !== origin.source
        || trigger.channel.address.session !== origin.channel.address.session || trigger.actor.id !== origin.actor.id
        || (trigger.meta.targetTicket !== undefined && trigger.meta.targetTicket !== ticket.id)
        || trigger.text.trim() !== change.requirement || !followupOwners(trigger, store).includes(ticket.id)
        || !current.inputs.some(input => input.kind === 'trigger' && input.triggerId === trigger.id && !input.context)) {
        throw refused('Requirement changes need the requester’s confirmed follow-up in the original conversation')
      }
      if (trigger.at <= origin.at) throw refused('Stale requirement follow-up')
      const prior = previous?.changes.at(-1)
      if (prior) {
        const last = store.triggers.get(prior.trigger)
        const position = (id: string) => current.inputs.findIndex(input => input.kind === 'trigger' && input.triggerId === id)
        if (!last || last.at >= trigger.at || position(prior.trigger) >= position(trigger.id)) throw refused('Stale requirement follow-up')
      }
    }
    let next = previous
    for (const { github, pull, fact } of reads) {
      deliveryGithub(host.github, current, fact.repository)
      const bound = current.follows?.some(follow => follow.thread === fact.thread)
      if (fact.state !== 'open' && !bound) throw refused('Cannot bind a closed PR')
      const refusal = claimPull(github, ticket.id, pull, true)
      if (refusal) throw refused(refusal)
    }
    // Repair only a missing, already owned obligation. Never open a sealed plan to unrelated items.
    if (next?.sealed && binding && item && !item.replaces && item.required !== false
      && missingDeliveries(current, next).some(f => f.thread === binding.fact.thread)) {
      next = applyAcceptance({ ...next, sealed: false }, { ...update, seal: true }, binding.fact)
    } else if (update) next = applyAcceptance(next, update, binding?.fact)
    if (!next) throw refused('Missing delivery plan')
    if (fullPlan && (next.items.length || next.integrationRequired)) {
      const [missing] = missingDeliveries(current, next)
      if (missing) throw refused(`Register a delivery item for ${missing.thread} before joint verification or sealing the plan`)
    }
    const evidence = update?.evidence
    if (evidence?.kind === 'deployment') {
      const grant = host.release?.completed?.(evidence.receipt)
      const target = next.items.find(entry => entry.id === evidence.id)
      if (!grant || !target?.pull || grant.triggerId !== evidence.trigger || grant.repository !== target.repository
        || grant.number !== target.pull.number || grant.sha !== target.pull.sha || grant.target !== evidence.environment
        || !verifiedRelease(store, grant)) throw refused('No matching confirmed deployment receipt')
    }
    if (ready && next.items.length && !next.sealed) next = applyAcceptance(next, { seal: true })
    if (ready && (next.items.length || next.integrationRequired) && next.status !== 'met') throw refused('Required deliveries or joint verification are incomplete')
    host.engine.recordAcceptance(ticket.id, next)
    return next
  }
  return { commit, delivery, binding, reads }
}
