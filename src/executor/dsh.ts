/** DSH executor: manages one persistent worker session and workspace directory per ticket. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FinishReason, LlmAttemptId, LlmCallConfig, LlmFailure, ResolvedRetryPolicy, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Scoped } from '@deepseek-ai/dsh-scope'
import { readdirSync, statSync } from 'node:fs'
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { STATUS_CODES } from 'node:http'
import { basename, dirname, join } from 'node:path'
import { compareTicketCreation, deliveredSinceReport, executionBranch, holdsInputs, humanFollowup, key, latestAssignment, latestReport, liveTicket, reviewInputEligible, runningAssignment, threadKey, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, EngineForExecutor, Execution, Executor, Mandate, PolicyEffect, Ticket, TicketInput, Trigger }
  from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import { runAsWorker, verifyDirectory } from '../infra/environment.ts'
import type { Settings } from '../policy.ts'
import { workflowPrepare } from '../workflow-debug.ts'
import { held, modelRecovered, recoveryState, reserveRecovery, retryLimit as TRANSIENT_TRIES, supervision, version } from '../watchdog/recovery.ts'
import { KV } from '../kv.ts'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import { executionRoot, type Variable } from '../app/execution-environment.ts'
import type { Sessions } from '../app/sessions.ts'
import { BranchSchema, WorktreeNameSchema } from '../app/assessment.ts'
import { reportRelay, resultRelay } from '../app/notices.ts'
import { currentPullCi, matchesGithubRepository, type GithubRepositoryNames } from '../sources/github-trigger.ts'
import type { HealthEntry } from '../infra/health.ts'
import { cancelled, collectJob, killJobs, runningJobs, stopBackground, stopSubagents, until, untilQuiet } from './background.ts'
import { workerErrorDetail } from './delegation.ts'

// Each SDK declares only one of these waterfalls. Hosts dispatch one, never both.
type RequestStep = { agent: Agent; turn: number; step: number; signal: AbortSignal; retryPolicy: ResolvedRetryPolicy | undefined }
type Retry = { kind: 'retry'; beforeResend?: () => Promise<void> } | undefined
declare module '@deepseek-ai/cordis' {
  interface Events {
    'agent/request-error'(this: Scoped<Agent>, payload: RequestStep & { provider: string; failure: LlmFailure },
      next: () => Promise<{ kind: 'retry' } | undefined>): Promise<{ kind: 'retry' } | undefined>
    'agent/request-finish'(this: Scoped<Agent>, payload: RequestStep & {
      reason: FinishReason; config: Readonly<LlmCallConfig>; attemptId: LlmAttemptId; startTime: number; endTime: number; usage?: Readonly<TokenUsage>
    }, next: () => Promise<Retry>): Promise<Retry>
  }
}

const now = (): string => new Date().toISOString()
/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
export const workerSessionId = (ticketId: string): string => `worker-${ticketId}`
/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
export const ticketOfSession = (sessionId: string): string | undefined => sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
const TRANSIENT_BACKOFF_MS = 15_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 30 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
function canDeliver(ticket: Ticket, id: string) {
  return (!ticket.pendingPull && !holdsInputs(ticket)) || humanFollowup(ticket.inputs.find(item => item.id === id))
}
/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch.
 * DshExecutor catches it to mark the ticket failed immediately rather than retrying automatically, because an existing directory counts as prepared and an automatic retry would treat whatever a failed prepare command left behind in the directory as a prepared workspace.
 */
class PrepareFailed extends Error {}
function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(done, ms)
    timer.unref?.()
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')
/** The adapter's failure facts survive on LlmError.failure when a request closes its turn. */
type ProviderError = { name?: string; code?: string; status?: number; message?: string; failure?: { status?: number; code?: string } }
function failureStatus(error: unknown): number | undefined {
  const outer = error as ProviderError | undefined
  const status = outer?.failure?.status ?? outer?.status
  return typeof status === 'number' ? status : undefined
}
const RETRYABLE_CLOSE_CODES = ['1001', '1006', '1011', '1012', '1013', '1014'] as const
type RecoveryReason = 'transient' | `websocket_${typeof RETRYABLE_CLOSE_CODES[number]}`
function recoveryReason(error: unknown): RecoveryReason | undefined {
  const outer = error as ProviderError | undefined
  const status = failureStatus(error)
  const code = outer?.failure?.code ?? outer?.code ?? ''
  if (outer?.name === 'AbortError' || /AUTH|CREDENTIAL|ABORT|CANCEL|QUOTA|FORBIDDEN|PERMISSION/i.test(code)) return
  if (typeof status === 'number' && status !== 408 && status !== 429 && (status < 500 || status >= 600)) return
  const message = outer?.message ?? String(error)
  const close = /\bWebSocket closed (\d+)\b/i.exec(message)?.[1]
  // A close reason is arbitrary text; never let it override a normal, policy or protocol close.
  if (close) {
    const allowed = RETRYABLE_CLOSE_CODES.find(code => code === close)
    return allowed && `websocket_${allowed}`
  }
  if (typeof status === 'number' || PASSING.test(`${outer?.name ?? ''} ${message} ${code}`)) return 'transient'
}
/** Whether the provider or connection failure can be retried. */
export function transient(error: unknown): boolean { return recoveryReason(error) !== undefined }

type RecoveryStatus = 'scheduled' | 'recovered' | 'exhausted' | 'cancelled' | 'failed'
interface Recovery {
  version: string
  ticket: Ticket
  assignmentId: string
  agent: Agent
  turn: number
  step: number
  reason: RecoveryReason
  ordinal: number
  plannedMs: number
  pending: boolean
  stop: AbortController
}
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (short: string, id: string): string => `${short}-${id.slice(0, 12)}`
/** Formats a ticket creation timestamp as local `YYYYMMDD` for the dated workspace subdirectory; falls back to today when unparseable. */
export function ticketDateSegment(timestamp: string): string {
  const parsed = Date.parse(timestamp)
  const date = Number.isFinite(parsed) ? new Date(parsed) : new Date()
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}${month}${day}`
}
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'wake' | 'assignmentStarted' | 'inputDiscarded' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'threads' | 'triggers' | 'get' | 'set' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  readonly workerEnvironment: NodeJS.ProcessEnv
  readonly lifetime: AbortSignal
  /** Revalidate a ticket's origin before execution; an added repository also needs a matching checkout, if prepared. */
  target?(ticket: Ticket): GithubRepositoryNames | undefined
  /** A temporary setup hold, not a failed launch or a reason to spend the recovery budget. */
  deferred?(ticket: Ticket): boolean
  release?(ticket: Ticket): Promise<void>
  alert?(ticket: Ticket, question: string): void
  permitted?(ticket: Ticket): boolean
  reconcile?(ticket: Ticket, signal: AbortSignal): Promise<string | undefined>
  recovery?(ticket: Ticket, fields: { status: RecoveryStatus; reason: RecoveryReason; ordinal: number; plannedMs?: number }): void
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'relay' | 'holds'> & Partial<Pick<Sessions, 'delegation'>>
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to small internal changes within the rule scope; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/** Use the first available suffix starting at 2, and only on collision. */
export function ticketBranchName(base: string, taken: ReadonlySet<string>): string {
  let branch = base
  for (let n = 2; taken.has(branch); n++) branch = `${base}-${n}`
  return branch
}
/** Reconstruct the review brief even for older tickets whose stored assignment includes a routing note. */
export const workerAssignment = (ticket: Ticket, assignment = ticket.execution?.assignment ?? '') => ticket.review
  ? `Independent pr-review: ${ticket.review.repository}#${ticket.review.number}.` : assignment

/**
 * Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, branch, and assignment text.
 * Reserve earlier branches (including ended tickets) and legacy names in the proposed namespace:
 * a PR whose last segment matches a ticket's full name can also bind to that ticket (see `ticketBranch`).
 */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string, others: readonly Pick<Ticket, 'execution'>[] = []): Execution {
  const short = WorktreeNameSchema.parse(outcome.name ?? '')
  const name = ticketWorktreeName(short, ticket.id)
  const proposed = BranchSchema.parse(outcome.branch)
  const type = proposed.split('/')[0]
  const branch = ticketBranchName(proposed, new Set(others.flatMap(other => other.execution
    ? [executionBranch(other.execution), `${type}/${other.execution.name}`] : [])))
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
  const assignment = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : workerAssignment(ticket, note.trim())
  const root = executionRoot(settings, stateDir)
  const directory = join(root, ticketDateSegment(ticket.createdAt), name)
  return { name, directory, root, assignment, branch, workflowDebug: settings.executor.workflowDebug,
    ...outcome.sessionTitle ? { sessionTitle: outcome.sessionTitle } : {},
    ...outcome.repository ? { repository: outcome.repository } : {} }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger) {
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...link, ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
/** Formats a policy-change input for the worker; inputs recorded before `effect` existed fall back to a general notice. */
function policyMessage(effect?: PolicyEffect): string {
  if (!effect) return 'Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.'
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `text` input as written.
 * Returns `undefined` for legacy `reopen` inputs, which are historical only because the schema 11 migration converted pending reopen inputs into text inputs.
 */
export function inputMessage(input: TicketInput, trigger?: object): string | undefined {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.kind === 'text' ? input.text : undefined
}
/**
 * Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
 * worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that worker.
 * DshExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last slot,
 * and allows one extra slot beyond the limit for human follow-ups (`by === 'person'`) so they never wait behind new launches.
 */
export class WorkerSlots {
  /** Tickets currently holding a startup slot, mapped to whether the start is a launch, a wake, or a wake for a person's message. */
  private readonly starting = new Map<string, 'launch' | 'wake' | 'person'>()
  /**
   * @param running - Returns the ticket IDs whose worker holds a slot (see `DshExecutor.running`).
   * @param max - Returns the configured maximum number of concurrent worker slots.
   */
  constructor(private readonly running: () => string[], private readonly max: () => number) {}
  /** Number of slots currently in use across running workers and starting reservations. */
  used(): number { return new Set([...this.running(), ...this.starting.keys()]).size }
  /** How many launches may run concurrently: the slots not held by a running worker or a wake reservation. */
  launches(): number {
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : [])
    return this.max() - new Set([...this.running(), ...wakes]).size
  }
  /**
   * Reserves a startup slot for `ticketId`; idempotent if `ticketId` already holds a starting slot.
   * A wake for a person's message (`by === 'person'`) may use one extra slot beyond `max()`.
   * Call `free(ticketId)` once the worker turn is running or the launch/wake attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: 'launch' | 'wake' | 'person'): void {
    if (this.starting.has(ticketId)) return
    if (this.used() >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free')
    this.starting.set(ticketId, by)
  }
  /** Releases `ticketId`'s starting slot once its worker session is running or the launch/wake attempt has ended. */
  free(ticketId: string): void { this.starting.delete(ticketId) }
}

/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor implements Executor {
  private readonly disposers: (() => void)[] = []
  private readonly slots: WorkerSlots
  /** One consecutive failure streak per ticket, shared by open-step retries and Session wakes. */
  private readonly recoveries = new Map<string, Recovery>()
  /** DSH can emit more than one terminal error for a turn, including while closing it. */
  private readonly failedTurn = new WeakMap<Agent, number>()
  /** A transport failure is not a Worker electing to leave a job unattended. Applies to one idle only. */
  private readonly interruptedJobs = new WeakSet<Agent>()
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  private readonly left = new Map<string, { jobs: Set<string>; collect: AbortController }>()
  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  private readonly personal = new Map<string, string>()
  private readonly cleaning = new Set<string>()
  private readonly inFlight = new Map<string, number>()
  private readonly inspect: ReturnType<typeof supervision>
  private eventFailure?: string
  private overdue?: string
  supervise(paused: boolean): void {
    const overdue = this.inspect(paused)
    if (overdue !== this.overdue) {
      this.overdue = overdue
      this.updateHealth(this.eventFailure)
    }
  }
  private updateHealth(failure?: string): void {
    this.eventFailure = failure
    const detail = [failure, this.overdue].filter(Boolean).join('; ')
    if (detail || this.host.health.get()?.state === 'error') {
      this.host.health.set({ state: detail ? 'error' : 'ready', detail: detail || 'Worker events are handled', at: now() })
    }
  }
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost) {
    this.inspect = supervision(host.store, id => this.hasWork(id))
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => host.store.settings().executor.maxWorkers)
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.withWorker(payload.ticketId, () => this.launchQueued(payload)), { limit: () => host.paused() ? 0 : this.slots.launches(),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', ({ ticketId, verify }) => this.withWorker(ticketId,
      () => verify ? this.reconcile(ticketId, verify) : this.deliverQueued(ticketId)), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  /** Health observation does not claim, wait for, cancel or consume job results. */
  private hasWork(id: string): boolean {
    return this.settling.has(id) || runningJobs(this.host.context, workerSessionId(id), this.left.get(id)?.jobs).length > 0
  }
  workspaceRemoved(ticket: Ticket): boolean {
    if (!ticket.ended || ticket.releaseId) return false
    if (this.host.store.get(KV.cleanup.removed(ticket.id)) === ticket.ended.at) return true
    // Only an ended ticket is checked here: a new launch has no directory yet.
    const directory = ticket.execution?.directory
    if (!directory) return true
    try { return !statSync(directory, { throwIfNoEntry: false })?.isDirectory() && !this.archivedDirectory(directory) }
    catch { return true }
  }
  notifyRemoved(ticketId: string, triggerId: string, text: string): void {
    this.host.sessions.relay(key('workspace-removed', triggerId), JSON.stringify({ ticket_id: ticketId, trigger_id: triggerId, text }))
  }
  /** Count overlapping attempts: a cancelled launch may finish after its replacement. */
  private async withWorker(ticketId: string, work: () => Promise<void>): Promise<void> {
    if (this.isCleaning(ticketId)) throw new Later('Workspace cleanup is in progress')
    this.inFlight.set(ticketId, (this.inFlight.get(ticketId) ?? 0) + 1)
    try { await work() } finally {
      const remaining = this.inFlight.get(ticketId)! - 1
      if (remaining) this.inFlight.set(ticketId, remaining)
      else this.inFlight.delete(ticketId)
    }
  }
  isCleaning(ticketId: string): boolean { return this.cleaning.has(ticketId) }
  /** The ended state excludes retries and restart recovery. In-flight effects may still outlive that state transition. */
  cleanupBusy(ticketId: string): boolean {
    const ticket = this.host.store.tickets.get(ticketId)
    const agent = this.host.context.agents.get(workerSessionId(ticketId) as SessionId)
    return !ticket?.ended || !!ticket.undelivered.length || ticket.assignments.some(item => item.state !== 'ended')
      || this.inFlight.has(ticketId) || !!agent && agent.status !== 'idle' || this.stopping.has(ticketId) || this.settling.has(ticketId)
      || this.left.has(ticketId) || this.recoveries.has(ticketId)
  }
  /** Acquired synchronously against wake; only the holder can release, and only once. */
  tryCleanup(ticketId: string): (() => void) | undefined {
    if (this.isCleaning(ticketId) || this.cleanupBusy(ticketId)) return
    this.cleaning.add(ticketId)
    let released = false
    return () => {
      if (released) return
      released = true
      this.cleaning.delete(ticketId)
      if (!this.host.closing()) this.host.engine.wake(ticketId)
    }
  }
  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, branch, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    if (ticket.releaseId) return ticket // No workspace or branch for a host-only deployment.
    const others = this.host.store.tickets.list().filter(other => other.id !== ticket.id)
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir, others) }
  }
  /**
   * Runs the configured `executor.prepare` command for a new ticket workspace in the ticket's execution root (falling back
   * to the workspace's parent directory for legacy tickets without `execution.root`) with the ticket's execution environment
   * variables, ensuring the dated parent directory exists first. Launch verifies even an already prepared directory.
   * A failed prepare command throws `PrepareFailed`, which is not retried automatically; an empty workspace directory it left
   * is removed, while the shared dated parent directory is kept so concurrent launches on the same date cannot race on it.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    const parent = dirname(directory)
    const root = ticket.execution?.root || parent
    if (root !== parent) await mkdir(root, { recursive: true })
    await mkdir(parent, { recursive: true })
    const debug = ticket.execution?.workflowDebug
    const { command } = workflowPrepare(this.host.store.settings().executor.prepare, debug)
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    if (debug !== undefined) env.DSH_WORKFLOW_DEBUG = debug ? '1' : '0'
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    if (command) await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], root, signal, { ...env, ...this.host.workerEnvironment })
      .catch(async (error: unknown) => {
        // Remove an empty directory left by a failed prepare command so a later retry does not treat it as already prepared.
        await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which the output explains. */ })
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    await mkdir(directory, { recursive: true })
  }
  /** Also used inside the synchronous wake transaction, before clearing the old end time. */
  private archivedDirectory(directory: string): string | undefined {
    const parent = dirname(directory)
    if (/^\d{8}$/.test(basename(parent))) return
    const matches = readdirSync(parent, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d{8}$/.test(entry.name))
      .map(entry => join(parent, entry.name, basename(directory)))
      .filter(path => statSync(path, { throwIfNoEntry: false })?.isDirectory())
    return matches.length === 1 ? matches[0] : undefined
  }
  /** Rebind a legacy flat workspace to its unique dated location. */
  private relocateArchivedDirectory(ticket: Ticket): string | undefined {
    const execution = ticket.execution
    if (!execution?.directory) return
    let relocated: string | undefined
    try { relocated = this.archivedDirectory(execution.directory) } catch { return }
    if (!relocated) return
    const stored = this.host.store.tickets.get(ticket.id)
    if (!stored?.execution || stored.execution.directory !== execution.directory) return undefined
    this.host.store.tickets.save({ ...stored, execution: { ...stored.execution, directory: relocated, root: stored.execution.root ?? dirname(execution.directory) } })
    return relocated
  }
  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void {
    if (!ticket.releaseId) this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id })
  }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending' || waitsForPerson(ticket)) return
    // A failed launch has no Session to receive the human reply until we launch it.
    if (assignment.questionHandoff && !ticket.inputs.some(input => humanFollowup(input) && ticket.undelivered.includes(input.id))) return
    if (this.host.deferred?.(ticket)) throw new Later('Awaiting execution target verification')
    this.slots.reserve(ticketId, 'launch')
    try { await this.launch(ticket, assignment) }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command is not retried automatically because an existing directory counts as prepared, so retrying
      // would treat whatever a failed prepare command left behind in the directory as a prepared workspace; instead the
      // ticket is marked failed and waits until new human input or an explicit retry arrives.
      if (this.host.closing() || error instanceof Later) throw error
      if (!(error instanceof PrepareFailed) && transient(error)) {
        const current = this.host.store.tickets.get(ticketId)
        if (!current || held(current) || latestAssignment(current)?.id !== assignmentId) return
        if (reserveRecovery(this.host.store, current, 'launch')) throw error
        return this.failed(ticketId, 'Launch exhausted the shared recovery budget', '执行会话启动失败，恢复次数已用完。请检查服务和网络连接后重试。')
      }
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.slots.free(ticketId) }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    const first = this.host.store.tickets.get(ticketId)
    const target = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !target || !first.undelivered.length) return
    if (this.host.deferred?.(first)) throw new Later('Awaiting execution target verification')
    try { this.executionTarget(first) }
    catch (error) { this.failed(first.id, String(error)); return }
    let woken = false
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered.find(id => canDeliver(ticket, id))
        if (!ticket || !assignment || inputId === undefined) return
        const input = ticket.inputs.find(item => item.id === inputId)
        if (input && !this.currentInput(ticket, input)) {
          this.host.engine.inputDiscarded(ticketId, assignment.id, inputId)
          continue
        }
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = workerSessionId(ticketId)
        if (!woken && !this.running(ticket)) {
          // A person's message wakes its worker ahead of new launches, in the slot kept for it.
          const person = ticket.undelivered.some(id => fromPerson(ticket.inputs.find(item => item.id === id)))
          this.slots.reserve(ticketId, person ? 'person' : 'wake')
          woken = true
        }
        try {
          // Recreate the worker session if it was externally deleted.
          if (!this.host.context.agents.get(sessionId as SessionId)) {
            await this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', ticket.execution?.sessionTitle ?? ticket.title, 'worker')
          }
          if (input) await this.deliverInput(ticket, assignment, input)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) return
          if (!current.undelivered.includes(inputId)) continue
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
          throw error
        }
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
      }
    } finally { if (woken) this.slots.free(ticketId) }
  }
  private currentInput(ticket: Ticket, input: TicketInput): boolean {
    const { store } = this.host
    return input.kind !== 'trigger' || input.human || currentPullCi(ticket, store.triggers.get(input.triggerId), store.threads)
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) throw new Error('The ticket ended or another Assignment took it over')
      if (!current.undelivered.includes(input.id)) throw new Error('Input was withdrawn')
      if (!this.currentInput(current, input)) {
        this.host.engine.inputDiscarded(ticket.id, assignment.id, input.id)
        throw new Error('CI no longer matches this assignment')
      }
      if (!canDeliver(current, input.id)) throw new Later('Awaiting a person or PR verification')
      if (this.host.paused()) throw new Later('Processing is paused')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
    }
    live()
    // Also quarantine context queued before independent review input filtering was introduced.
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note, input.context) : undefined
    if (ticket.review && (input.kind === 'note' || (input.kind === 'trigger' && !trigger))) return
    const message = inputMessage(input, trigger)
    if (message === undefined) return
    const text = message.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    await this.host.sessions.prompt(workerSessionId(ticket.id), input.id, text, 'steer', live)
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string, context = false): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    if (ticket.review) {
      if (!reviewInputEligible(ticket, trigger, context)) return undefined
      return triggerMessage(trigger, await this.host.sourceLink(trigger))
    }
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready`, `handoff` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    const report = assignment.report
    const busy = deliveredSinceReport(assignment)
    const ownTurn = (report?.state === 'ready' || report?.state === 'handoff' || report?.state === 'dropped') && !busy
    const sessionId = workerSessionId(ticket.id)
    this.host.store.afterCommit(() => {
      const recovery = this.recoveries.get(ticket.id)
      if (recovery?.assignmentId === assignment.id) this.finish(recovery, 'cancelled')
      this.settling.get(ticket.id)?.abort()
      if (!ownTurn) this.host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
      // Its shell jobs and subagents stop with it, also those of a worker that ends its own turn.
      this.stopWork(ticket.id, reason)
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
    })
  }
  /** Stop what a ticket's worker runs in the background (see `stopBackground`). */
  private stopWork(ticketId: string, reason: string, keepInbox = false): void {
    this.track(ticketId, stopBackground(this.host.context, workerSessionId(ticketId), reason, keepInbox, this.host.sessions.delegation))
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
    if (this.host.sessions.delegation?.supported()) {
      void until(entry, undefined, SHUTDOWN_STOP_MS).then(result => {
        if (result === false && this.stopping.get(ticketId) === entry) {
          const detail = `Worker ${ticketId} is still waiting for background cleanup`
          this.updateHealth(detail)
        }
      })
    }
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }
  /**
   * On a host stop, for a bounded time: stop each loaded worker's background work, keeping its inbox; then end the collecting
   * of the jobs left to a person, which were killed, and cancel a worker turn that started meanwhile, keeping its inbox.
   */
  async shutdown(): Promise<void> {
    const agents = this.host.store.tickets.list().map(ticket => this.host.context.agents.get(workerSessionId(ticket.id) as SessionId))
      .filter((agent): agent is Agent => agent !== undefined)
    const stop = async () => {
      const stops = agents.map(agent => stopBackground(this.host.context, agent.id, 'dsh-superagent stopped', true, this.host.sessions.delegation))
      const delegation = this.host.sessions.delegation
      if (delegation) stops.push(delegation.shutdown())
      await Promise.allSettled(stops.map(work => this.background(work)))
      for (const { collect } of this.left.values()) collect.abort()
      const running = agents.filter(agent => agent.status !== 'idle')
      for (const agent of running) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled(running.map(agent => agent.whenIdle()))
    }
    await until(stop(), undefined, SHUTDOWN_STOP_MS)
  }
  /** Number of open tickets whose worker holds a worker slot: its turn runs, or its shell jobs or subagents still run after its turn ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Whether a ticket's worker holds a worker slot: its turn runs, or its shell jobs or subagents do after its turn ended. */
  private running(ticket: Ticket): boolean {
    if (!runningAssignment(ticket)) return false
    if (ticket.releaseId) return latestAssignment(ticket)?.report?.state !== 'failed'
    return this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.status === 'running' || this.settling.has(ticket.id)
  }
  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, String(error))
  }
  /** Records a `failed` report on the ticket and relays the failure to the main Session in one transaction. */
  private failed(ticketId: string, summary: string, retryQuestion?: string): void {
    this.host.store.atomic(() => {
      const report = { state: 'failed' as const, summary, ...retryQuestion ? { question: retryQuestion, retryRequested: true } : {} }
      const updated = this.host.engine.report(ticketId, report)
      if (retryQuestion) this.host.alert?.(updated, retryQuestion)
      this.relay(reportRelay(updated, report)!)
    })
  }
  private relay({ id, text }: { id: string; text: string }): void { this.host.sessions.relay(id, text) }
  private executionTarget(ticket: Ticket): GithubRepositoryNames | undefined {
    try { return this.host.target?.(ticket) }
    catch (error) { throw new PrepareFailed(error instanceof Error ? error.message : String(error)) }
  }
  /** A prepare script written for the old single-repository setup must not silently launch a worker in the wrong checkout. */
  private async verifyRepository(directory: string, target: GithubRepositoryNames): Promise<void> {
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(30_000)])
    const git = (...args: string[]) => runAsWorker(this.host.context.subprocess, ['git', ...args], directory, signal, this.host.workerEnvironment)
    const root = await git('rev-parse', '--show-toplevel').catch((error: unknown) => {
      if (String(error).includes('not a git repository')) return ''
      throw error
    })
    if (!root.trim()) return
    const repository = (url: string) => /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim())?.[1]
    const remotes = await Promise.all([git('remote', 'get-url', 'origin'), git('remote', 'get-url', '--push', '--all', 'origin')]).catch(() => [])
    if (remotes.length < 2 || remotes.some(value => !value.trim() || value.trim().split('\n').some(url => {
      const name = repository(url)
      return !name || !matchesGithubRepository(name, target)
    }))) throw new PrepareFailed(`The checkout’s origin does not match ${target.repository}. Update the prepare command to use DSH_SUPERAGENT_GITHUB_REPOSITORY.`)
  }
  private async launch(ticket: Ticket, assignment: Assignment): Promise<void> {
    const recovering = ticket.assignments.at(-2)?.endedReason === 'hostRestarted' || !!recoveryState(this.host.store, ticket)?.attempts
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      const stored = this.host.store.tickets.get(ticket.id)
      if (!stored || !liveTicket(stored) || latestAssignment(stored)?.id !== assignment.id) return false
      if (recovering && (!this.permitted(stored) || version(ticket) !== version(stored))) {
        throw new PrepareFailed('The recovery mandate is no longer valid')
      }
      return true
    }
    // Source plugins may be attached by Runtime.ready subscribers. Defer the first
    // recovery check until these subscriptions have run, without preparing any work.
    if (recovering && !this.permitted(ticket)) {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    const source = sourceTrigger(this.host, ticket)
    let workspace = ticket.execution?.directory ?? ''
    if (!current()) return
    if (ticket.releaseId) {
      if (!this.host.release) throw new Error('Deployment adapter unavailable')
      this.host.engine.assignmentStarted(ticket.id, assignment.id)
      return this.host.release(ticket)
    }
    const target = this.executionTarget(ticket)
    // Prepare the workspace directory once; an existing directory counts as already prepared, including worktrees created before `prepare` commands existed
    // and legacy flat workspaces archived under a `<YYYYMMDD>` subdirectory.
    if (!await stat(workspace).then(() => true, () => false)) {
      const archived = this.relocateArchivedDirectory(ticket)
      if (!current()) return
      if (archived) {
        workspace = archived
      } else {
        await this.prepareDirectory(ticket)
        if (!current()) return
      }
    }
    if (!current()) return
    // A rejected or previously prepared checkout can still be present on retry.
    await verifyDirectory(workspace, this.host.context.subprocess, this.host.lifetime, this.host.workerEnvironment)
    if (!current()) return
    if (target) await this.verifyRepository(workspace, target)
    if (!current()) return
    this.executionTarget(ticket)
    const sessionId = workerSessionId(ticket.id)
    const agent = await this.host.sessions.ensure(sessionId, workspace, ticket.execution?.sessionTitle ?? ticket.title, 'worker')
    if (!current()) return
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    for (const id of this.host.store.tickets.get(ticket.id)?.undelivered ?? []) agent.inbox.remove(this.host.sessions.promptedId(id))
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = workerAssignment(ticket)
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const receipt = ticket.pullReceipts?.at(-1)
    const external = ticket.pendingPull ? { pending_pull: ticket.pendingPull, instruction: 'Verify the pending PR read-only. Never repeat the creation.' }
      : receipt ? { verified_pull: receipt, instruction: 'This PR already exists. Do not repeat the creation.' } : {}
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...external, ...retried })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...external, ...retried })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { this.host.engine.assignmentStarted(ticket.id, assignment.id) })
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
  }
  /** Returns the stored ticket for `agent` when it is a worker session, or undefined otherwise. */
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /** Subscribes to host `agent/status`, `agent/inbox/claimed`, `session/event` and `agent/error` events for worker sessions. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      // A turn that starts ends the look at its worker's background work; the turn's own idle looks afresh.
      if (status === 'running') {
        this.interruptedJobs.delete(agent)
        const id = ticketOfSession(agent.id) ?? ''
        this.settling.get(id)?.abort()
        // Another input got there first. Our own wake clears pending at the delivery boundary.
        const recovery = this.recoveries.get(id)
        if (recovery?.pending) this.finish(recovery, 'cancelled')
        return
      }
      // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's.
      if (status !== 'idle' || cancelled.delete(agent) || this.host.closing()) return
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      // A reload cancellation must not turn a deferred interruption into a settled 'waiting' report.
      if (ticket && assignment && liveTicket(ticket) && !this.host.deferred?.(ticket)) void this.background(this.workerIdle(ticket, assignment, agent))
    }))
    // A person's message typed into a worker's Session, which the ticket does not record.
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const ticketId = ticketOfSession(agent.id)
      if (ticketId !== undefined && message.source.kind === 'user') this.personal.set(ticketId, now())
    }))
    // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
    // history: a step that claimed it may be cancelled or fail before, which drops it.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      const ticketId = ticketOfSession(session.id)
      if (ticketId === undefined || this.host.closing()) return
      const recovery = this.recoveries.get(ticketId)
      if (recovery?.agent.session === session) {
        // DSH can start the next queued turn without an intervening idle/running pair.
        if (event.type === 'turn/start' && recovery.pending && event.data.turn > recovery.turn) this.finish(recovery, 'cancelled')
        if (event.type === 'turn/end' && event.data.reason.kind === 'aborted') this.finish(recovery, 'cancelled')
        if (event.type === 'assistant/message' && !event.data.interrupted && event.data.message.source.kind === 'model'
          && (event.data.turn > recovery.turn || event.data.turn === recovery.turn && event.data.step === recovery.step)) {
          this.finish(recovery, 'recovered')
        }
      }
      if (!recovery && event.type === 'assistant/message' && !event.data.interrupted && event.data.message.source.kind === 'model'
        && ctx.agents.get(session.id)?.session === session) {
        const ticket = this.host.store.tickets.get(ticketId)
        if (ticket && runningAssignment(ticket)) modelRecovered(this.host.store, ticket)
      }
      if (event.type !== 'user/message' || event.data.source.kind !== 'dsh-superagent') return
      const message = event.data
      void this.background(Promise.resolve().then(() => {
        const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
          && this.host.sessions.promptedId(input.id) === message.id).map(input => input.id) ?? []
        if (read.length) this.host.engine.inputsRead(ticketId, read)
      }))
    }))
    const retryFailure = async ({ agent, turn, step, signal }: RequestStep, failure: LlmFailure, next: () => Promise<Retry>): Promise<Retry> => {
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      const decision = await next()
      if (decision || !ticket || !assignment || signal.aborted || !this.authorized(agent, assignment.id)
        || version(ticket) !== version(this.ticketOf(agent)!)) return decision
      if (ticket.pendingPull) return
      const reason = recoveryReason(failure)
      if (!['PI_AI_ERROR', 'UNKNOWN'].includes(failure.code) || !reason || reason === 'transient') return
      const recovery = this.schedule(ticket, assignment, agent, turn, step, reason, 'step')
      // No decision closes this step. DSH then emits agent/error, which owns the single failure report.
      if (!recovery) return
      const stop = AbortSignal.any([signal, recovery.stop.signal, this.host.lifetime])
      await delay(recovery.plannedMs, stop)
      while (!stop.aborted && this.current(recovery) && this.host.paused()) await delay(SLOT_WAIT_MS, stop)
      if (stop.aborted || !this.current(recovery)) { this.finish(recovery, 'cancelled'); return }
      recovery.pending = false
      return { kind: 'retry' }
    }
    this.disposers.push(ctx.on('agent/request-error', (request, next) => retryFailure(request, request.failure, next), { prepend: true }))
    this.disposers.push(ctx.on('agent/request-finish', (request, next) => {
      const { reason } = request
      if (reason.kind !== 'error' && reason.kind !== 'aborted') return next()
      return retryFailure(request, reason.failure, next)
    }, { prepend: true }))
    this.disposers.push(ctx.on('agent/error', ({ agent, turn, step, error }) => {
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !assignment || !this.authorized(agent, assignment.id)) return
      if ((this.failedTurn.get(agent) ?? -1) >= turn) return
      this.failedTurn.set(agent, turn)
      const previous = this.recoveries.get(ticket.id)
      if (previous?.pending) {
        if (turn <= previous.turn) return
        this.finish(previous, 'cancelled')
      }
      if (ticket.pendingPull) {
        this.finish(previous, 'cancelled')
        this.verifyWrite(ticket, assignment)
        return
      }
      const reason = recoveryReason(error)
      // A generic transport failure during a live job is not proof of a stalled turn.
      // The job's own completion will wake the Session; explicit provider closes remain actionable.
      const wait = ticket.checkpoint?.wait
      const jobs = runningJobs(ctx, agent.id, this.left.get(ticket.id)?.jobs)
      if (reason === 'transient' && ((wait && Date.parse(wait.nextCheckAt) > Date.now()) || jobs.length)) {
        if (jobs.length) this.interruptedJobs.add(agent)
        this.finish(previous, 'cancelled')
        return
      }
      if (reason) {
        const recovery = this.schedule(ticket, assignment, agent, turn, step, reason, 'wake')
        if (recovery) { void this.background(this.withWorker(ticket.id, () => this.resumeAfter(recovery))); return }
      }
      this.finish(previous, reason ? 'exhausted' : 'failed')
      void this.background(Promise.resolve().then(() => {
        if (!this.authorized(agent, assignment.id)) return
        if (!reason) return this.failed(ticket.id, String(error))
        const question = '执行会话连续三次恢复未成功，请检查模型服务和网络连接，恢复后重试此工单。'
        const status = failureStatus(error)
        const detail = status ? `HTTP ${status} ${STATUS_CODES[status] ?? ''}` : reason
        this.failed(ticket.id, `Worker recovery exhausted after ${TRANSIENT_TRIES} attempts: ${detail}`, question)
      }))
    }))
  }
  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const recovery of this.recoveries.values()) this.finish(recovery, 'cancelled')
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart: notifies Engine of interrupted
   * running assignments and re-queues pending launches (which earlier versions may have kept outside the effect queue),
   * while failed launches (`waitsForPerson`) wait for a person's message or a retry.
   */
  resume(): void {
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort(compareTicketCreation)) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running && ticket.releaseId) continue // Reconciled against the execution ID, not the Session inbox.
      if (running) {
        // A restart within this process left DSH's Sessions, jobs and subagents running: they stop first. The inbox keeps an
        // Input that was handed over but not yet taken.
        this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
        this.stopWork(ticket.id, 'dsh-superagent restarted', true)
        // Leave the persisted interruption for the next verified restart, including any uncertain PR write.
        if (this.host.deferred?.(ticket)) continue
        if (ticket.pendingPull && !held(ticket)) this.verifyWrite(ticket, running)
        else this.interrupted(ticket, running)
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
  }
  private verifyWrite(ticket: Ticket, assignment: Assignment) {
    this.host.effects.enqueue('delivery', 'verify:' + assignment.id, { ticketId: ticket.id, verify: { assignmentId: assignment.id, sha: ticket.pendingPull!.sha } })
  }
  private async reconcile(ticketId: string, { assignmentId, sha }: { assignmentId: string; sha: string }) {
    const { store, lifetime } = this.host
    const ticket = store.tickets.get(ticketId)
    if (!ticket || held(ticket) || runningAssignment(ticket)?.id !== assignmentId || ticket.pendingPull?.sha !== sha
      || this.host.closing()) return
    // Source plugins can register after Runtime.ready. Do not lose the durable request or
    // spend its budget while the owning policy cannot be revalidated.
    if (!this.permitted(ticket)) throw new Later('Awaiting recovery authorization')
    const agent = this.host.context.agents.get(workerSessionId(ticketId) as SessionId)
    const active = () => this.stopping.has(ticketId) || this.hasWork(ticketId) || agent && agent.status !== 'idle'
    if (active()) throw new Later('Worker is still active')
    const attempts = reserveRecovery(store, ticket, 'reconcile')
    const confirmed = attempts && await this.host.reconcile?.(ticket, AbortSignal.any([lifetime, AbortSignal.timeout(30_000)])).catch(() => undefined)
    if (lifetime.aborted) return
    const current = store.tickets.get(ticketId)
    if (!current || held(current) || runningAssignment(current)?.id !== assignmentId || !this.permitted(current)) return
    if (this.host.paused()) throw new Later('Processing is paused')
    if (active() || agent !== this.host.context.agents.get(workerSessionId(ticketId) as SessionId)
      || current.assignments.at(-1)?.deliveredAt !== ticket.assignments.at(-1)?.deliveredAt || version(current) !== (confirmed ?? version(ticket))) return
    if (confirmed && !current.pendingPull) {
      this.interrupted(current, runningAssignment(current)!, true)
    } else if (current.pendingPull?.sha === sha) {
      if (attempts && attempts < TRANSIENT_TRIES) throw new Later('PR not yet confirmed')
      this.failed(ticketId, 'Could not verify the PR creation receipt; no write replayed',
        '无法确认提交 ' + sha.slice(0, 12) + ' 的 PR 创建结果。请核对远端并提供 PR 链接，不要重复创建。')
      if (agent) this.handOff(ticketId, agent)
    }
  }
  private interrupted(ticket: Ticket, running: Assignment, reconciled = false): void {
    const { store, engine } = this.host
    store.atomic(() => {
      if (!held(ticket) && !reconciled && (recoveryState(store, ticket)?.attempts ?? 0) >= TRANSIENT_TRIES) {
        this.failed(ticket.id, 'Worker recovery exhausted before host restart', '宿主重启前已用完三次恢复机会，请核对最后的工作记录和连接后重试。')
        return
      }
      engine.assignmentInterrupted(ticket.id, running.id)
      const next = latestAssignment(store.tickets.get(ticket.id)!)
      if (!next || next.id === running.id) return
      const state = recoveryState(store, ticket)
      if (reconciled && state) store.set(KV.watchdog(ticket.id), { ...state, action: 'restart', assignment: next.id })
      else reserveRecovery(store, ticket, 'restart', next.id)
    })
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    return work.then(() => { if (this.eventFailure) this.updateHealth() },
      (error: unknown) => { this.updateHealth(workerErrorDetail(error)) })
  }
  private schedule(ticket: Ticket, assignment: Assignment, agent: Agent, turn: number, step: number, reason: RecoveryReason, action: 'step' | 'wake'): Recovery | undefined {
    const previous = this.recoveries.get(ticket.id)
    if (previous?.pending) return
    const ordinal = reserveRecovery(this.host.store, ticket, action)
    if (!ordinal) return
    const plannedMs = TRANSIENT_BACKOFF_MS * 2 ** (ordinal - 1)
    const recovery = { ticket, version: version(ticket), assignmentId: assignment.id, agent, turn, step, reason, ordinal, plannedMs, pending: true, stop: new AbortController() }
    this.recoveries.set(ticket.id, recovery)
    this.host.recovery?.(ticket, { status: 'scheduled', reason, ordinal, plannedMs })
    return recovery
  }
  private finish(recovery: Recovery | undefined, status: Exclude<RecoveryStatus, 'scheduled'>): undefined {
    if (!recovery || this.recoveries.get(recovery.ticket.id) !== recovery) return
    this.recoveries.delete(recovery.ticket.id)
    recovery.stop.abort()
    if (status === 'recovered') modelRecovered(this.host.store, recovery.ticket)
    this.host.recovery?.(recovery.ticket, { status, reason: recovery.reason, ordinal: recovery.ordinal })
  }
  private handedOff(ticket: Ticket): boolean {
    const assignment = runningAssignment(ticket), report = assignment?.report
    const since = deliveredSinceReport(assignment)
    return (report?.state === 'ready' && !since) || !!assignment?.questionHandoff || waitsForPerson(ticket)
  }
  private permitted(ticket: Ticket): boolean {
    return !this.host.deferred?.(ticket) && !ticket.review?.invalidated && this.host.permitted?.(ticket) !== false
  }
  private authorized(agent: Agent, assignmentId: string): boolean {
    if (this.host.closing() || this.host.context.agents.get(agent.id) !== agent) return false
    const ticket = this.ticketOf(agent)
    if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId || this.stopping.has(ticket.id)
      || held(ticket) || !this.permitted(ticket)) return false
    try { this.executionTarget(ticket); return true } catch { return false }
  }
  private current(recovery: Recovery): boolean {
    return this.recoveries.get(recovery.ticket.id) === recovery && this.authorized(recovery.agent, recovery.assignmentId)
      && !this.ticketOf(recovery.agent)?.pendingPull && version(this.ticketOf(recovery.agent)!) === recovery.version
  }
  /** A failed turn can only be resumed with a new message; never replay the assignment or its inputs. */
  private async resumeAfter(recovery: Recovery): Promise<void> {
    const { ticket, assignmentId, ordinal, agent, stop } = recovery
    // Idle skipped handoff while the wake was pending. A rejected wake has no new turn to emit idle.
    const settle = (status: 'cancelled' | 'failed') => {
      if (this.recoveries.get(ticket.id) !== recovery) return
      this.finish(recovery, status)
      if (this.host.closing() || agent.status !== 'idle' || this.host.context.agents.get(agent.id) !== agent) return
      const stored = this.ticketOf(agent)
      const assignment = stored && runningAssignment(stored)
      if (stored && assignment?.id === assignmentId && this.handedOff(stored)) return this.workerIdle(stored, assignment, agent)
    }
    const text = 'Your last turn failed for a passing reason. Check the Session, workspace and external state before continuing where you stopped. Do not repeat completed actions.'
    await delay(recovery.plannedMs, stop.signal)
    while (this.current(recovery)) {
      if (this.host.paused()) { await delay(SLOT_WAIT_MS, stop.signal); continue }
      const waking = !this.running(ticket)
      try { if (waking) this.slots.reserve(ticket.id, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        await delay(SLOT_WAIT_MS, stop.signal); continue
      }
      try {
        await this.host.sessions.prompt(agent.id, `retry:${assignmentId}:${recovery.turn}:${ordinal}`, text, 'queue', () => {
          if (!this.current(recovery)) throw new Error('Worker recovery authorization changed before delivery')
          if (this.host.paused()) throw new Later('Processing is paused')
          recovery.pending = false
        })
      } catch (error) {
        if (!this.current(recovery)) return settle('cancelled')
        if (error instanceof Later) continue
        this.failed(ticket.id, String(error))
        return settle('failed')
      } finally { if (waking) this.slots.free(ticket.id) }
      return
    }
    return settle('cancelled')
  }
  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its shell jobs, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit; their ends are
   * collected, so none wakes the worker outside a slot, and the worker reads of each at its next turn.
   */
  private handOff(ticketId: string, agent: Agent): void {
    this.track(ticketId, stopSubagents(this.host.context, agent, true, this.host.sessions.delegation))
    const left = this.left.get(ticketId) ?? { jobs: new Set<string>(), collect: new AbortController() }
    this.left.set(ticketId, left)
    for (const job of runningJobs(this.host.context, agent.id, left.jobs)) {
      left.jobs.add(job.id)
      void this.background(collectJob(this.host.context, agent.id, job, left.collect.signal).then(async ended => {
        if (!ended) return
        const note = `Your background job ${ended.name} ended: ${ended.status}.`
        await this.host.sessions.prompt(agent.id, `ended:${job.id}`, note, { inject: 'Background job ended' })
      }))
    }
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void> {
    const interrupted = this.interruptedJobs.delete(agent)
    await agent.whenIdle()
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.recoveries.get(ticket.id)?.pending || agent.status !== 'idle') return
    // A turn ending without a committed model response is not a successful recovery.
    const recovery = this.recoveries.get(ticket.id)
    if (recovery?.assignmentId === idle.id) this.finish(recovery, 'cancelled')
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    const before = live()
    if (!before || this.host.closing()) return
    // A turn a person started in the Session is the person's work, which goes on in the background as any turn's does.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (this.handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, agent)
      return
    }
    if (before.pendingPull) {
      this.verifyWrite(before, idle)
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    const timer = interrupted ? undefined : setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer?.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)?.jobs
    try { quiet = await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left, this.host.sessions.delegation) }
    finally { clearTimeout(timer); if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id) }
    const current = live()
    if (this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.recoveries.get(ticket.id)?.pending) return
    if (quiet) this.host.engine.turnEnded(ticket.id, idle.id)
    let stopped = ''
    if (!quiet) {
      // Its shell jobs that ran past the limit are killed, which it is told at its next turn; its subagents, whose stop would
      // wake it, go on.
      const sessionId = workerSessionId(ticket.id), minutes = BACKGROUND_LIMIT_MS / 60_000
      const jobs = runningJobs(this.host.context, sessionId, left).map(job => job.name)
      if (jobs.length) {
        void this.background(killJobs(this.host.context, sessionId, 'The job ran past its limit', left))
        const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
        void this.background(this.host.sessions.prompt(sessionId, `killed:${jobs.join(',')}`, note, { inject: 'Background jobs killed' }))
      }
      stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
        : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
    }
    // The worker may have reported while its turn ended; a blocked or failed report a person's message has lifted is stale.
    if (this.handedOff(current)) return
    const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
    const text = last?.type === 'assistant/message'
      ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
    const said = [text, stopped].filter(Boolean).join('\n\n')
    this.host.store.atomic(() => {
      const before = latestReport(current)?.summary ?? ''
      const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before })
      // A quiet final after orchestrator_report is not a new status or an empty handoff.
      if (said) this.relay(resultRelay(updated, 'waiting', said))
      else if (!before.trim()) {
        this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
      }
    })
  }
}
