/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, UserError, holdsAutomatic, key, latestAssignment, reasonText, threadKey, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { mayContinueDispatch, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import { Cleanup } from './cleanup.ts'
import { CleanupWorker } from './cleanup-worker.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, ticketOfSession, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { delegationSessionId, delegationWorkerId } from '../delegation-id.ts'
import { Releases } from './releases.ts'
import { installWorkflowEvents } from './workflow-events.ts'
import { WorkflowFinalizer } from './workflow-finalization.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects, Later } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import { dispatchToken } from './dispatch-token.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { panelMergeNotice, pullEndNotices } from '../sources/github-pull.ts'
import { dispatcherOf } from '../sources/local.ts'
import { parseReviewIntent, parseReviewRevocation } from '../sources/review-intent.ts'
import { githubChannelRepository, githubThreadTarget } from '../sources/github-channel.ts'
import { githubContextRepository } from '../sources/github-read.ts'
import { githubRepositoryScope, githubThreadAddress, recordedRepository } from '../sources/github-trigger.ts'
import { alertRecoveryBudget, startHeartbeat } from '../watchdog/heartbeat.ts'
import { recoveryState } from '../watchdog/recovery.ts'
import { reconcilePendingPull } from '../watchdog/pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions, WORKER_PRESET } from './sessions.ts'
import { alignWorkspaceTitles } from './workspace-titles.ts'
import { executionHost } from './worker-execution.ts'
import { isMasterCommand, MASTER_EFFECTS, MasterRebindError, type MasterRebindResult } from './master-command.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { modelCatalog } from './host-reads.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { verifyDeliveryRepository } from '../executor/repositories.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

// Hosts before permanent deletion have only the unrelated execution guard.
type DeletionRegistry = {
  registerSessionDeletionGuard?(guard: (id: SessionId) => boolean): () => void | Promise<void>
  setSessionDeletionProtection?(owner: string, ids: readonly SessionId[]): Promise<void>
  isSessionDeleting?(id: SessionId): boolean
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly cleanup: Cleanup
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly releases: Releases
  readonly ready: Promise<void>
  readonly workspaceNumbering: ReturnType<typeof alignWorkspaceTitles>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  private activeMasterId: string
  private adoptedMaster: boolean
  private rebinding: Promise<MasterRebindResult> | undefined
  private adoptingId?: string
  get masterId(): string { return this.activeMasterId }
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private readonly releaseDeletionGuard?: () => void | Promise<void>
  private readonly deletionRegistry: DeletionRegistry
  private readonly releaseExecution: () => Promise<void>
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void, shellEnv = executionHost(ctx)) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart,
        githubNames: () => [...store.settingsHistory(8).map(version => version?.settings?.sources?.github?.config?.repository),
          ...Object.keys(store.get(KV.runtime.githubNamespaces) ?? {}),
          ...store.read.subscribedThreads('github').flatMap(({ meta }) => [meta.repository,
            ...(Array.isArray(meta.repositoryCandidates) ? meta.repositoryCandidates as unknown[] : [])])]
          .filter((name): name is string => typeof name === 'string'),
        githubNamespaces: deployment => {
          if (!deployment.repositories?.length) return deployment
          const previous = store.get(KV.runtime.githubNamespaces) ?? {}, next = { ...previous }
          const unavailableRepositories = [...deployment.unavailableRepositories ?? []]
          const repositories = deployment.repositories.flatMap(target => {
            const canonical = target.repository.toLowerCase()
            const names = new Set([canonical, ...target.repositoryAliases?.map(alias => alias.toLowerCase()) ?? []])
            if (previous[canonical]?.repositoryId !== undefined && previous[canonical].repositoryId !== target.repositoryId) {
              unavailableRepositories.push({ repository: target.repository, detail: 'The repository name was previously used by a different GitHub repository' })
              return []
            }
            const retained = [...new Set([...names].flatMap(name => {
              const prior = previous[name]
              return prior && names.has(prior.key) && prior.repositoryId === target.repositoryId ? [prior.key] : []
            }))]
            const key = retained.length === 1 ? retained[0]! : canonical
            next[canonical] = { key, ...(target.repositoryId === undefined ? {} : { repositoryId: target.repositoryId }) }
            return [key === canonical ? target : { ...target, keyRepository: key }]
          })
          store.set(KV.runtime.githubNamespaces, next)
          return { ...deployment, repositories, unavailableRepositories }
        } })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      this.activeMasterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      this.adoptedMaster = store.get(KV.runtime.masterAdopted) ?? false
      const registry = this.deletionRegistry = ctx.workspaceRegistry as typeof ctx.workspaceRegistry & DeletionRegistry
      if (registry?.isSessionDeleting && this.boundSessions().some(id => registry.isSessionDeleting?.(id))) {
        throw new Error('Cannot restore a SuperAgent binding during permanent session deletion')
      }
      store.set(KV.runtime.masterId, this.masterId)
      const commands = this.commands = new Commands(() => setup.deployment, () => setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Save the Policy part a kind names senders in by default once startup completes, so the gate, which reads saved settings, sees it.
        if (kind.policy) void this.ready?.then(() => this.settings.seedPolicy(kind.kind))
          .catch((error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) })
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime,
        githubNames: () => setup.configured() ? setup.deployment : undefined }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const triggerThread = (trigger: Trigger) => trigger.threads[0] && store.threads.get(threadKey(trigger.threads[0]))
      const githubOrigin = ({ source }: { source: string }) => source === 'github' || source === 'github-issue'
      const githubPending = () => setup.configured() && setup.deployment.githubVerificationPending === true
      const githubReady = (trigger: Trigger) => !githubOrigin(trigger) || setup.configured()
        && !!githubContextRepository(trigger, setup.deployment, triggerThread(trigger))
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, context: ctx,
        get masterId() { return runtime.masterId },
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'),
        get masterId() { return runtime.masterId }, get masterAdopted() { return runtime.adoptedMaster },
        lifetime: this.lifetime, shellEnv, get workerEnvironment() { return setup.workerEnvironment },
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      const finalizer = new WorkflowFinalizer(store, this.lifetime)
      const info = (ticket?: Ticket) => finalizer.info(ticket)
      const workflow = installWorkflowEvents(ctx, session => {
        const id = ticketOfSession(delegationWorkerId(session) ?? session)
        return id ? info(store.tickets.get(id)) : undefined
      }, target => finalizer.authorized(target), (target, grant) => {
        store.set(KV.workflow.capture(target.ticket, target.segment), grant)
      })
      this.disposers.push(() => workflow.dispose())
      const observed = (ticket: Ticket | undefined, kind: string, fields: Record<string, string | number | boolean> = {}) => {
        const target = info(ticket)
        if (ticket && target?.grant && (kind === 'ticket.ready' || kind === 'ticket.ended')) {
          finalizer.terminal(workflow, ticket, target, kind === 'ticket.ready')
        } else if (target) store.afterCommit(() => workflow.record(target, kind, fields))
        else if (ticket && kind === 'ticket.ready') finalizer.excludeDelivered(ticket)
      }
      const pausedWorkers = new Set<string>()
      this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
        const id = ticketOfSession(agent.id)
        if (status === 'running' && id && pausedWorkers.delete(id)) observed(store.tickets.get(id), 'ticket.resumed')
      }))
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        get workerEnvironment() { return setup.workerEnvironment },
        permitted: ticket => policy().revalidate(ticket.mandate),
        alert: (ticket, question) => {
          // An unavailable main model must not strand the question. The normal attention ID
          // also deduplicates the Orchestrator's later reply; never post to a repository here.
          const channel = store.triggers.get(ticket.origin.triggerId)?.channel ?? ticket.channels[0]
          if (channel?.source === 'local' || channel?.source === 'feishu') {
            engine.reply({ purpose: 'attention', ticketId: ticket.id, question, text: question })
          } else {
            const action = recoveryState(store, ticket)?.action
            const evidence = ticket.pendingPull ? { action, sha: ticket.pendingPull.sha } : { action }
            store.afterCommit(() => alertRecoveryBudget(machine.stateDir, ticket.id, evidence))
          }
        },
        reconcile: (ticket, signal) => reconcilePendingPull(this.toolHost, ticket, signal),
        recovery: (ticket, fields) => observed(ticket, 'worker.recovery', { ...fields }),
        release: ticket => this.releases.run(ticket),
        deferred: ticket => {
          if (!githubPending()) return false
          const origin = store.triggers.get(ticket.origin.triggerId)
          return !!ticket.execution?.repository || !!ticket.pendingPull || (!!origin && githubOrigin(origin))
            || !!ticket.follows?.some(follow => !follow.closed && githubThreadAddress(follow.thread))
        },
        target: ticket => {
          const origin = store.triggers.get(ticket.origin.triggerId)
          if (!origin || !githubOrigin(origin)) {
            // The directory of a ticket not from GitHub need not be a checkout of its repository, which its worker may choose
            // later, so nothing is verified; a chosen repository removed from the settings stops it, as an origin's does.
            const chosen = ticket.execution?.repository
            if (chosen && (!setup.configured() || !githubRepositoryScope(setup.deployment, chosen))) {
              throw new Error(`The ticket’s GitHub repository ${chosen} is no longer available for execution`)
            }
            return undefined
          }
          if (!githubReady(origin)) throw new Error('The ticket’s GitHub repository is no longer available for execution')
          const repository = githubContextRepository(origin, setup.deployment, triggerThread(origin))!
          return setup.deployment.repositories?.find(target => target.repository === repository)
        }, repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => {
          const ref = trigger.threads[0]
          if (ref?.source === 'github' && setup.configured()
            && !githubContextRepository(trigger, setup.deployment, store.threads.get(threadKey(ref)))) return undefined
          return sources.threadContext(trigger)
        }, githubThread: key => store.threads.get(key),
        deliver: (id, text) => sessions.prompt(this.masterId, id, text, 'steer'), candidateCard: candidate => {
          if (githubPending() && githubOrigin(candidate.thread.ref)) throw new Later('Awaiting GitHub verification')
          return candidateCard(links, candidate)
        } })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(),
        targetAvailable: channel => {
          if (channel.source !== 'github' || !setup.configured()) return true
          if (githubPending()) throw new Later('Awaiting GitHub verification')
          return !!githubChannelRepository(channel, setup.deployment, store.threads.get(channel.thread))
        } })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor, dispatcherOf,
        outbox, acceptUnavailable: trigger => {
          // Reject this attempt without recording an irreversible unavailable Decision.
          if (githubPending() && githubOrigin(trigger)) throw new UserError('notAdmissible', { reason: 'Retry after GitHub verification' })
          return githubReady(trigger) ? undefined : { code: 'githubRepositoryUnavailable' }
        },
        reviewReply: (ticket, trigger) => {
          const parent = sources.repliesTo(trigger), review = ticket.review
          return !!parent && ticket.origin.triggerIds.includes(parent)
            || !!review && !!(parseReviewIntent(trigger.text, review.number, review.repository) ?? parseReviewRevocation(trigger.text))
        },
        retainRelease: (trigger, tickets) => this.releases.retain(trigger, tickets),
        prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          this.releases.event(event)
          if (event.type === 'ticket.created') {
            const ticket = store.tickets.get(event.data.ticketId)
            if (ticket) store.afterCommit(() => sessions.requireWorker(ticket))
          }
          if (event.type === 'ticket.resumed' || event.type === 'ticket.ended' || event.type === 'assignment.started') {
            const ticket = store.tickets.get(event.data.ticketId)
            if (event.type !== 'assignment.started') {
              observed(ticket, event.type === 'ticket.resumed' ? 'ticket.reopened' : 'ticket.ended', { at: event.at })
            } else if (ticket && latestAssignment(ticket)?.startedAt === event.at) {
              observed(ticket, 'ticket.active', { at: event.at })
            }
          }
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            const repositoryOf = (key: string) => {
              const thread = store.threads.get(key)
              return githubThreadTarget(key, setup.deployment, thread)?.repository ?? recordedRepository(thread?.meta ?? {})
            }
            const origins = ended.origin.triggerIds.flatMap(id => store.triggers.get(id) ?? [])
            const notified = (thread: string, session?: string) => panelMergeNotice(store, ended.id, thread, session)
            for (const message of pullEndNotices(ended, request, setup.deployment.repository, repositoryOf, origins, notified)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => {
        if (this.resumePending && !this.paused()) {
          executor.resume()
          this.resumePending = false
        }
        engine.evaluateDue(githubPending() ? githubOrigin : undefined)
        evals.set(evalsHealth(store))
        executor.supervise(this.paused())
      }
      const passes = this.passes = new Passes({ engine: { receive: trigger => {
        if (trigger.source === 'github' && setup.configured()) {
          const first = trigger.threads[0], thread = first && store.threads.get(threadKey(first))
          if (!githubContextRepository(trigger, setup.deployment, thread)) return 'filtered'
        }
        return engine.receive(trigger)
      }, evaluateDue }, effects, health: this.runtimeHealth, lifetime: this.lifetime,
        configured: () => setup.configured(), closing: () => this.closing() })
      const mayContinue = (ticket: Ticket) => mayContinueDispatch(store.settings(), sources, ticket.mandate)
      this.sourceDeps = { store, mayContinue, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger),
        mainSession: (id, text, summary) => sessions.prompt(this.masterId, `source:${id}`, text, { inject: summary }),
        session: async (session, id, text, summary, wake, authorize, accepted) => {
          try { await sessions.prompt(session, `source:${id}`, text, wake ? { wake: summary } : { inject: summary }, authorize, accepted) } catch (error) {
            if ((error as { code?: unknown } | undefined)?.code === 'session/not-found') return false
            throw error
          }
          return true
        } }
      this.releases = new Releases({ store, engine, signal: this.lifetime, paused: () => this.paused(),
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        record: (id, fields) => observed(store.tickets.get(id), 'release.state', fields),
        problem: () => ctx.logger.warn('dsh-superagent: deployment evidence unavailable; reconciliation pending') }, machine.stateDir)
      this.toolHost = { mayContinue, release: this.releases, permitted: ticket => policy().revalidate(ticket.mandate),
        verifyDelivery: (execution, signal, repository, artifact) => verifyDeliveryRepository(ctx, execution, signal, () => setup.workerEnvironment, repository, artifact),
        reported: (ticket, changed) => {
          if (changed) store.afterCommit(() => sessions.requirementsChanged(ticket))
          const report = latestAssignment(ticket)?.report
          if (report && (report.state === 'ready' || holdsAutomatic(report.state))) {
            if (report.state !== 'ready') store.afterCommit(() => { pausedWorkers.add(ticket.id) })
            observed(ticket, report.state === 'ready' ? 'ticket.ready' : 'ticket.paused', { at: report.at, status: report.state })
          }
        }, context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      const worker = new CleanupWorker(ctx, store, this.executor, commands, () => !this.paused() && !this.lifetime.aborted)
      this.cleanup = new Cleanup({ directory: machine.stateDir, tickets: () => store.tickets.list(),
        available: () => worker.available(), process: request => worker.process(request),
        onError: () => ctx.logger.warn('Workspace cleanup scan failed') })
      this.disposers.push(worker.install())
      this.releaseExecution = sessions.protectWorkers()
      this.workspaceNumbering = alignWorkspaceTitles(ctx, store, WORKER_PRESET, this.lifetime)
      this.releaseDeletionGuard = registry?.registerSessionDeletionGuard?.(session => {
        if (session === this.masterId || session === this.adoptingId) return true
        const id = ticketOfSession(delegationWorkerId(session) ?? session)
        const ticket = id ? store.tickets.get(id) : undefined
        return !!ticket?.execution && !ticket.releaseId && (this.recoverable(ticket)
          || this.executor.isCleaning(ticket.id) || this.executor.cleanupBusy(ticket.id))
      })
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  private recoverable(ticket: Ticket): boolean {
    // A follow-up can wake a completed ticket until removal and cleanup match that exact end.
    const end = ticket.ended
    return !end || end.by !== 'human' && (this.store.get(KV.cleanup.removed(ticket.id)) !== end.at
      || this.store.get(KV.cleanup.cleared(ticket.id)) !== end.at)
  }
  private boundSessions(): SessionId[] {
    const ids = [this.masterId as SessionId]
    for (const ticket of this.store.tickets.list()) {
      if (!ticket.execution || ticket.releaseId || !this.recoverable(ticket)) continue
      const worker = workerSessionId(ticket.id)
      ids.push(worker as SessionId, delegationSessionId(worker) as SessionId)
    }
    return ids
  }
  private protectOffline(ids: readonly SessionId[]): Promise<void> | undefined {
    return this.deletionRegistry?.setSessionDeletionProtection?.(`dsh-superagent:${key(this.machine.stateDir)}`, ids)
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    const ref = trigger?.threads[0]
    const originThread = ref && this.store.threads.get(threadKey(ref))
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {},
      ...originThread ? { originThread } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private resumePending = false
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // The live guard must own every recovered binding before clearing the offline list.
    if (this.releaseDeletionGuard) await this.protectOffline([])
    if (this.lifetime.aborted) return
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    dispatchToken(this.machine.stateDir)
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    const [configured, workspaces] = await Promise.all([this.setup.run(this.store.settings()), this.workspaceNumbering])
    this.ctx.logger.info('dsh-superagent numbering: %s', JSON.stringify({ ...this.store.numbering, workspaces }))
    if (!configured) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    if (this.lifetime.aborted) return
    this.sessions.install()
    this.executor.install()
    if (this.adoptedMaster) await this.sessions.restoreMaster()
    else await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    if (this.lifetime.aborted) return
    await this.sessions.attachWorkers()
    if (this.lifetime.aborted) return
    this.installMasterCommand()
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.lifetime.addEventListener('abort', startHeartbeat(this.machine.stateDir), { once: true })
    this.resumePending = this.paused()
    if (!this.resumePending) this.executor.resume()
    this.passes.start()
    this.releases.start()
    this.effects.start()
    void this.cleanup.start().catch(() => this.ctx.logger.warn('Workspace cleanup startup scan failed'))
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, ready, sourceLinks, cleanup: this.cleanup,
      get masterId() { return runtime.masterId }, rebindMaster: (id, expected) => runtime.rebindMaster(id, expected),
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      context: kind => runtime.context(kind),
      dispatchToken: () => dispatchToken(runtime.machine.stateDir),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => modelCatalog(this.ctx) }
  }
  /** The exact owner-authored command is host control, not an instruction passed to a model. */
  private installMasterCommand(): void {
    this.disposers.push(this.ctx.on('agent/pre-step', async ({ agent, messages, signal, step }, next) => {
      const [message] = messages
      if (step !== 1 || messages.length !== 1 || !message || !isMasterCommand(message)
        || ticketOfSession(agent.id) !== undefined || agent.session.header.parentSession !== undefined) return next()
      let text: string
      try {
        const result = await this.rebindMaster(agent.id, this.masterId, { agent, signal })
        text = result.changed ? `已将当前会话设为 SuperAgent 主 Session（${agent.id}）。飞书绑定和工单保持不变。`
          : `当前会话已经是 SuperAgent 主 Session（${agent.id}）。`
      } catch (error) {
        text = error instanceof MasterRebindError ? `未切换 SuperAgent 主 Session：${error.message}`
          : '未能完成 SuperAgent 主 Session 换绑，请检查插件日志。'
        if (!(error instanceof MasterRebindError)) this.ctx.logger.warn('SuperAgent master rebind failed: %s', String(error))
      }
      if (!signal.aborted && !this.closing()) {
        // `inject` queues a next-step context; this control turn has no model step. Publish the receipt directly.
        agent.session.append('user/message', freezeMessage({ role: 'user', id: MessageId(`dsh-superagent:master-command:${message.id}`),
          content: [{ type: 'text', text }], source: { kind: 'dsh-superagent', form: 'notice', summary: text } }), { surfaceOp: 'append' })
      }
      return { kind: 'reject' }
    }))
  }
  /** Compare-and-swap the live entry point, never the deployment, source instances, or worker sessions. */
  rebindMaster(sessionId: string, expectedMasterId: string, command?: { agent: Agent; signal: AbortSignal }): Promise<MasterRebindResult> {
    if (this.rebinding || expectedMasterId !== this.masterId) return Promise.reject(new MasterRebindError(409, '主会话正在切换或已变更，请重试。'))
    const previous = this.masterId
    if (sessionId === previous) return Promise.resolve({ masterId: previous, previousMasterId: previous, changed: false })
    return this.rebinding = this.switchMaster(sessionId, previous, command).finally(() => {
      this.adoptingId = undefined
      this.rebinding = undefined
    })
  }
  private async switchMaster(sessionId: string, previous: string, command?: { agent: Agent; signal: AbortSignal }): Promise<MasterRebindResult> {
    if (!this.configured() || this.closing()) throw new MasterRebindError(409, 'SuperAgent 未就绪。')
    if (ticketOfSession(sessionId) !== undefined) throw new MasterRebindError(400, '不能使用工单执行会话作为主会话。')
    // Pair the registry's synchronous deletion admission with ours before resolving either Agent.
    const registry = this.ctx.workspaceRegistry as typeof this.ctx.workspaceRegistry & DeletionRegistry
    if (registry?.isSessionDeleting?.(sessionId as SessionId)) throw new MasterRebindError(409, '目标会话正在删除。')
    this.adoptingId = sessionId
    const resumeDelivery = this.effects.hold(MASTER_EFFECTS)
    let resumeOnIdle = false
    try {
      const result = command ? { agent: command.agent } : await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
      if ('error' in result) throw new MasterRebindError(404, '目标会话不存在或无法打开。')
      const target = result.agent
      if (target.session.header.parentSession !== undefined || target.session.header.agentPreset === WORKER_PRESET) {
        throw new MasterRebindError(400, '不能使用子代理或工单执行会话作为主会话。')
      }
      await Promise.all(MASTER_EFFECTS.map(kind => this.effects.idle(kind)))
      const old = await this.ctx.sessionController.resolveAgent(previous as SessionId)
      if ('error' in old && old.error.code !== 'session/not-found') throw new MasterRebindError(409, '无法确认旧主会话的待处理消息。')
      const previousAgent = 'agent' in old ? old.agent : undefined
      const verify = () => {
        if (this.closing() || command?.signal.aborted) throw new MasterRebindError(409, '换绑已取消。')
        if (this.ctx.agents.get(target.id) !== target || (!command && target.status !== 'idle')) {
          throw new MasterRebindError(409, '目标会话正在运行或已关闭，请稍后重试。')
        }
        if (this.ctx.agents.get(previous as SessionId) !== previousAgent
          || (previousAgent && (previousAgent.status !== 'idle' || previousAgent.inbox.nextTurn.length
            // Passive notices were accepted by the old Session. They stay there, without blocking the handoff.
            || previousAgent.inbox.nextStep.some(message => !('form' in message.source) || message.source.form !== 'notice')))
          || this.store.threads.active().some(thread => thread.evaluating?.delivered)) {
          throw new MasterRebindError(409, '旧主会话还有待处理消息或研判，请处理完后重试。')
        }
      }
      verify()
      await this.sessions.adoptMaster(target, previousAgent, () => {
        verify()
        this.store.atomic(() => {
          this.store.set(KV.runtime.masterId, sessionId)
          this.store.set(KV.runtime.masterAdopted, true)
        })
        this.activeMasterId = sessionId
        this.adoptedMaster = true
      })
      if (command) {
        // A delivery steered into the no-model control turn would stay in its inbox without waking the next turn.
        resumeOnIdle = true
        void target.whenIdle().then(resumeDelivery, resumeDelivery)
      }
      return { masterId: sessionId, previousMasterId: previous, changed: true }
    } finally { if (!resumeOnIdle) resumeDelivery() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    // Fiber teardown can dispose the live guard concurrently. Publish the handoff before yielding.
    const initial = this.releaseDeletionGuard ? this.boundSessions() : []
    if (this.adoptingId) initial.push(this.adoptingId as SessionId)
    const handoff = this.releaseDeletionGuard && this.protectOffline(initial)?.catch((error: unknown) => {
      this.ctx.logger.warn('Retrying SuperAgent deletion protection after shutdown: %s', String(error))
      return false
    })
    try {
      this.assessor.stop()
      await this.cleanup.stop()
      await this.rebinding?.catch(() => {})
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.releases.drain(), this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // No old setup write may overwrite a replacement's shims. Finish lineage reads before closing the database.
      try {
        const results = await Promise.allSettled([this.setup.drainWrites(), this.releaseExecution(), this.workspaceNumbering])
        for (const result of results) if (result.status === 'rejected') this.ctx.logger.warn('SuperAgent execution environment cleanup failed')
        try {
          if (handoff) {
            const written = await handoff
            const current = this.boundSessions()
            if (written === false || current.length !== initial.length || current.some((id, i) => id !== initial[i])) {
              await this.protectOffline(current)
            }
          }
        } finally {
          try { await this.releaseDeletionGuard?.() } finally { this.store.close() }
        }
      } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
