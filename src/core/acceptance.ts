import { UserError } from './errors.ts'

function refuse(reason: string): never {
  throw new UserError('notAdmissible', { reason })
}

/** Facts from the owning Source, never fields of a Worker report. */
export interface PullFact {
  repository: string
  number: number
  sha: string
  state: 'open' | 'closed' | 'merged'
  draft: boolean
  thread: string
}

interface Stamp { id: string; version: string; revision: number }
interface Declaration {
  id: string
  repository: string
  criterion: string
  endpoint: 'artifact' | 'reviewable' | 'merged' | 'deployed'
  required?: boolean
  reviewRequired?: boolean
  artifact?: string
  fingerprint?: string
  environment?: string
  replaces?: string
  dependsOn?: string[]
}
type Terms = Pick<Declaration, 'id' | 'required' | 'endpoint' | 'environment' | 'criterion' | 'reviewRequired'>
interface Change {
  trigger: string
  revision: number
  items: string[]
  modules: string[]
  requirement: string
  amendments?: (Partial<Terms> & { id: string })[]
}
type Evidence = Stamp & { receipt: string } & (
  | { kind: 'verification' | 'review' }
  | { kind: 'deployment'; environment: string; trigger: string }
)
export interface PendingDelivery {
  item: Declaration
  integrationRequired?: boolean
}
export interface AcceptanceUpdate {
  item?: Declaration
  seal?: true
  evidence?: Evidence
  integrationRequired?: boolean
  integration?: { versions: Stamp[]; receipt: string }
  checkpoint?: {
    summary: string
    verifiedAt: string
    wait?: { target: string; event: string; nextCheckAt: string; observation?: { until: string; actions: string[] } }
  }
  change?: Change
}
type Status = 'met' | 'pending' | 'decision'
interface Delivery extends Declaration {
  pull?: PullFact
  revision: number
  status: Status | 'replaced'
  evidence: Evidence[]
}
export interface Acceptance {
  revision: number
  status: Status
  partial: boolean
  sealed: boolean
  items: Delivery[]
  changes: (Change & { previousRevision: number; repositories: string[]; previousTerms: Terms[] })[]
  integrationRequired: boolean
  integration?: AcceptanceUpdate['integration']
  checkpoint?: AcceptanceUpdate['checkpoint']
}

function current(items: Delivery[], candidate: Stamp) {
  return items.find(i => i.status !== 'replaced' && i.id === candidate.id && i.revision === candidate.revision
    && (i.pull?.sha ?? i.fingerprint) === candidate.version)
}

function outcome(item: Delivery, required: boolean): Status {
  if (item.pull?.state === 'closed') return required ? 'decision' : 'pending'
  if (!item.evidence.some(e => e.kind === 'verification') || (item.reviewRequired && !item.evidence.some(e => e.kind === 'review'))) return 'pending'
  if (item.endpoint === 'deployed' && !item.evidence.some(e => e.kind === 'deployment')) return 'pending'
  if (item.endpoint === 'artifact' || item.pull?.state === 'merged') return 'met'
  return item.endpoint === 'reviewable' && item.pull && !item.pull.draft ? 'met' : 'pending'
}

/** Resolve old IDs through the replacement chain, then visit prerequisites before their consumers. */
function dependencies(items: Delivery[]) {
  const latest = new Map(items.map(item => [item.id, item]))
  for (const item of items.toReversed()) if (item.replaces) latest.set(item.replaces, latest.get(item.id)!)
  const visiting = new Set<Delivery>(), graph = new Map<Delivery, Delivery[]>()
  function visit(item: Delivery) {
    if (graph.has(item)) return
    if (visiting.has(item)) refuse('Cyclic delivery dependency')
    visiting.add(item)
    const inputs = (item.dependsOn ?? []).map(id => {
      const input = latest.get(id)
      if (!input) refuse(`Unknown dependency: ${id}`)
      visit(input)
      return input
    })
    visiting.delete(item)
    graph.set(item, inputs)
  }
  for (const item of latest.values()) visit(item)
  const needed = new Set([...graph.keys()].filter(i => i.required !== false))
  for (const item of needed) for (const input of graph.get(item)!) needed.add(input)
  return { graph, needed }
}

/** Include transitive prerequisites and follow replacements; unrelated optional items cannot block delivery. */
export function requiredIds(plan: Acceptance): Set<string> {
  return new Set([...dependencies(plan.items).needed].map(item => item.id))
}

function evaluate(next: Acceptance, changed: Set<string>, { evidence, integration }: AcceptanceUpdate = {}): Acceptance {
  const { graph, needed } = dependencies(next.items)
  for (const [item, inputs] of graph) {
    // Even an unchanged SHA can carry stale evidence when a prerequisite changed.
    if (!changed.has(item.id) && inputs.some(i => changed.has(i.id))) {
      changed.add(item.id)
      item.revision = Math.max(next.revision, item.revision + 1)
      item.evidence = []
    }
  }
  if (evidence) {
    const target = current(next.items, evidence)
    if (!target) refuse('Stale evidence')
    if (evidence.kind === 'deployment' && (target.pull?.state !== 'merged' || target.environment !== evidence.environment)) {
      refuse('Deployment requires a merged PR in the agreed environment')
    }
    target.evidence = [...target.evidence.filter(e => e.kind !== evidence.kind), evidence]
  }
  for (const [item, inputs] of graph) {
    item.status = outcome(item, needed.has(item))
    if (item.status === 'met' && inputs.some(i => i.status !== 'met')) item.status = 'pending'
  }
  const required = [...needed]
  const combination = integration ?? next.integration
  if (combination) {
    const ids = new Set(combination.versions.map(v => v.id))
    if (ids.size === combination.versions.length && required.every(i => ids.has(i.id)) && combination.versions.every(v => current(next.items, v))) {
      next.integration = combination
    } else if (integration) refuse('Stale or incomplete integration evidence')
    else delete next.integration
  }
  const integrated = !next.integrationRequired || next.integration
  next.status = required.some(i => i.status === 'decision') ? 'decision'
    : next.sealed && required.length && integrated && required.every(i => i.status === 'met') ? 'met' : 'pending'
  next.partial = next.status !== 'met' && required.some(i => i.status === 'met' || i.pull?.state === 'merged')
  return next
}

const samePull = (a: PullFact | undefined, b: PullFact) => a?.number === b.number && a.repository.toLowerCase() === b.repository.toLowerCase()

function sameTerms(a: Declaration, b: Declaration) {
  return a.repository === b.repository && a.criterion === b.criterion && a.endpoint === b.endpoint && a.environment === b.environment
    && a.required === b.required && a.reviewRequired === b.reviewRequired
}

/** A declaration names a relative file. The executor still has to establish containment and verify its bytes. */
export function validArtifact({ artifact, fingerprint }: Declaration): boolean {
  return !!artifact && !/^(?:[/\\]|[a-z]:)/i.test(artifact) && !artifact.includes('\0')
    && !artifact.split(/[/\\]/).includes('..') && !!fingerprint && /^[a-f0-9]{64}$/i.test(fingerprint)
}

function register(next: Acceptance, item: Declaration, pull?: PullFact) {
  if ('pull' in item) refuse('PR facts must come from the owning Source')
  if (item.endpoint === 'artifact') {
    if (pull || !validArtifact(item)) refuse('A local artifact requires a relative file and SHA-256, not a PR')
  } else if (item.artifact || item.fingerprint || !pull?.sha.trim() || pull.repository.toLowerCase() !== item.repository.toLowerCase()) {
    refuse('Missing or mismatched PR')
  }
  return declareItem(next, item, pull)
}

/** Check the declaration against a private copy before creation, without inventing a PR fact. */
export function validatePendingDelivery(previous: Acceptance | undefined, { item, integrationRequired }: PendingDelivery) {
  const preview = applyAcceptance(previous, { integrationRequired })
  if (preview.items.some(entry => entry.id === item.id)) refuse('Cannot overwrite a delivery item')
  declareItem(preview, structuredClone(item))
  dependencies(preview.items)
}

function declareItem(next: Acceptance, item: Declaration, pull?: PullFact) {
  const prior = next.items.find(i => i.id === item.replaces)
  item.required ??= prior?.required ?? true
  item.reviewRequired ??= prior?.reviewRequired ?? false
  item.dependsOn ??= prior?.dependsOn ?? []
  const existing = next.items.find(i => i.id === item.id)
  if (existing) {
    if (existing.status === 'replaced' || (pull && !samePull(existing.pull, pull))
      || !sameTerms(existing, item) || existing.artifact !== item.artifact || existing.fingerprint !== item.fingerprint || existing.replaces !== item.replaces
      || JSON.stringify(existing.dependsOn) !== JSON.stringify(item.dependsOn)) {
      refuse('Cannot overwrite a delivery item')
    }
    return pull ? refresh(existing, pull) : new Set<string>()
  }
  if (next.sealed && !item.replaces) refuse('Cannot add unrelated items to a sealed delivery plan')
  if (pull && next.items.some(i => samePull(i.pull, pull))) refuse('PR already bound')
  if (item.replaces) {
    if (!prior || prior.status === 'replaced' || !sameTerms(prior, item) || prior.dependsOn?.some(id => !item.dependsOn?.includes(id))) {
      refuse('Replacement must preserve the original obligation')
    }
    prior.status = 'replaced'
  }
  next.items.push({ ...item, revision: next.revision, status: 'pending', evidence: [], ...(pull && { pull: { ...pull } }) })
  return new Set([item.id])
}

/** The report boundary verifies the requesting human and channel. Only a fresh confirmation can revise requirements. */
function revise(next: Acceptance, change: Change) {
  if (change.revision !== next.revision || next.changes.some(c => c.trigger === change.trigger)) refuse('Stale or replayed change')
  const changed = new Set(change.items)
  const targets = next.items.filter(i => i.status !== 'replaced' && changed.has(i.id))
  if (targets.length !== change.items.length) refuse('Expected distinct active items for a change')
  // Dependency invalidations can independently advance an item's evidence revision.
  next.revision = next.items.reduce((n, i) => Math.max(n, i.revision), next.revision) + 1
  const previousTerms: Terms[] = []
  for (const patch of change.amendments ?? []) {
    const item = targets.find(i => i.id === patch.id)
    if (!item || previousTerms.some(t => t.id === patch.id)) refuse('Amend each confirmed item at most once')
    const { id, required, endpoint, environment, criterion, reviewRequired } = item
    previousTerms.push({ id, required, endpoint, criterion, reviewRequired, ...(environment && { environment }) })
    item.endpoint = patch.endpoint ?? endpoint
    if ((item.endpoint === 'artifact') !== (endpoint === 'artifact')) refuse('Cannot switch between a PR and a local artifact')
    if (item.endpoint === 'deployed') {
      if (patch.environment) item.environment = patch.environment
      if (!item.environment) refuse('Missing deployment environment')
    } else {
      if (patch.environment) refuse('Only a deployment has an environment')
      delete item.environment
    }
    item.criterion = patch.criterion ?? criterion
    item.required = patch.required ?? required
    item.reviewRequired = patch.reviewRequired ?? reviewRequired
  }
  next.changes.push({ ...change, previousRevision: change.revision, revision: next.revision, previousTerms,
    repositories: [...new Set(targets.map(i => i.repository))] })
  for (const item of targets) {
    item.revision = next.revision
    item.evidence = []
  }
  return changed
}

export function applyAcceptance(previous: Acceptance | undefined, update: AcceptanceUpdate, pull?: PullFact): Acceptance {
  const next: Acceptance = previous ? structuredClone(previous) : {
    revision: 1, status: 'pending', partial: false, sealed: false, items: [], changes: [], integrationRequired: false,
  }
  const report = structuredClone(update)
  const { item, integrationRequired, change, checkpoint } = report
  if (change) {
    if (Object.values(report).filter(value => value !== undefined).length !== 1) refuse('Report requirement changes separately')
    return evaluate(next, revise(next, change))
  }
  if (checkpoint) {
    if (next.checkpoint && Date.parse(checkpoint.verifiedAt) < Date.parse(next.checkpoint.verifiedAt)) refuse('Stale checkpoint')
    next.checkpoint = checkpoint
  }
  if (integrationRequired === false && next.integrationRequired) refuse('Cannot remove required integration')
  if (integrationRequired) next.integrationRequired = true
  const changed = item ? register(next, item, pull) : new Set<string>()
  if (report.seal) {
    if (!next.items.length) refuse('Cannot seal an empty delivery plan')
    next.sealed = true
  }
  return evaluate(next, changed, report)
}

function refresh(item: Delivery, pull: PullFact) {
  const changed = pull.sha !== item.pull?.sha
  if (changed) item.evidence = []
  item.pull = { ...pull }
  return new Set(changed ? [item.id] : [])
}

/** A failed local recheck invalidates dependent evidence even if the original bytes are later restored. */
export function artifactInvalidated(previous: Acceptance, id: string): Acceptance {
  const next = structuredClone(previous)
  const item = next.items.find(i => i.id === id && i.endpoint === 'artifact' && i.status !== 'replaced')
  if (!item) return previous
  item.revision++
  item.evidence = []
  return evaluate(next, new Set([id]))
}

export function observeAcceptance(previous: Acceptance, pull: PullFact): Acceptance {
  const next = structuredClone(previous)
  const item = next.items.find(i => samePull(i.pull, pull))
  if (!item) return previous
  return evaluate(next, refresh(item, pull))
}
