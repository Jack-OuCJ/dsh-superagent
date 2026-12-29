/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, sep } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, runningAssignment, type Ticket } from '../core/index.ts'
import { registry } from '../executor/background.ts'
import { HeavyJobs, HEAVY_JOB_GUIDANCE } from '../executor/heavy-jobs.ts'
import { mandateInstructions, ticketOfSession, workerSessionId } from '../executor/dsh.ts'
import { WorkerDelegation, workerErrorDetail } from '../executor/delegation.ts'
import { delegatedRepository, homeRoot } from '../executor/repositories.ts'
import { delegationWorkerId } from '../delegation-id.ts'
import { WorkerExecution, type ExecutionHost } from './worker-execution.ts'
import { registerWorkerWorkspace } from './workspace-titles.ts'
import type { HealthEntry } from '../infra/health.ts'
import { SessionTitleSchema } from './assessment.ts'
import { AgentDelivery, messageId, type DeliveryMode } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { registerRepositoryContext, sharedSkills } from './repository-context.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel, prepareWorkerModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { environmentSection, SKILL_PREFIX, WORKER_AUTHORITY, WORKER_SUFFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { toolNames, workerPermissions } from './worker-permissions.ts'
import { selectableWorkerTool } from '../worker-tools.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Optional DSH working-directory service (available on DSH 0.2.3+) used to rebind an existing Worker Session after archival. */
interface WorkingDirectoryHost {
  get?(session: Agent['session']): string
  set?(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
}

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly shellEnv: ExecutionHost
  readonly workerEnvironment: Record<string, string | undefined>
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly masterAdopted: boolean
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision. Descendants retain their owning ticket id on resume.
 */
interface SessionBinding {
  disposers: (() => void)[]
  scope?: Context
  skills?: { revision: number; dispose: () => void }
  subagent?: string
  pendingRequirement?: string
  work?: ReturnType<typeof workerPermissions>
  executionReady?: boolean
}

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
const ROUTER_TOOLS = ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']

/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  readonly delegation: WorkerDelegation
  private readonly execution: WorkerExecution
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private refreshingTools = false
  private readonly retryHealth = new RetryHealth()
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.execution = new WorkerExecution(host)
    this.agentDelivery = new AgentDelivery(host.context)
    this.delegation = new WorkerDelegation(host.context, host.lifetime, worker => {
      const ticket = this.ticketOf(worker)
      return !host.closing() && ticket !== undefined && liveTicket(ticket)
    })
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Guard known Session ids before asynchronous setup, even when their Agents aren't loaded. */
  protectWorkers(): () => Promise<void> {
    return this.execution.install(agent => this.bindings.get(agent)?.executionReady === true)
  }
  /** Protect newly committed Worker ids even if the first Assignment is queued behind the slot limit. */
  requireWorker(ticket: Ticket): void { this.execution.requireWorker(ticket) }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    // Restriction changes emit this event too. Coalesce notifications and skip unchanged masks.
    let queued = false
    ctx.on('tools/change', () => {
      if (queued || this.refreshingTools) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (!this.host.closing()) this.refreshWorkerTools()
      })
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      if (ticketOfSession(agent.id) !== undefined) {
        void this.delegation.stop(agent.id, agent).catch(error => {
          ctx.logger.warn('Could not stop Worker delegation: %s', workerErrorDetail(error))
        })
      }
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (binding?.pendingRequirement && event.type === 'user/message' && event.data.id === binding.pendingRequirement) delete binding.pendingRequirement
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    const heavy = new HeavyJobs(() => registry(ctx), this.host.lifetime, this.host.store)
    ctx.on('tools/execute', (exec, next) => {
      const { agent, name } = exec
      if (!agent || (name !== 'bash' && name !== 'pwsh')) return next()
      const binding = this.bindings.get(agent)
      const id = binding?.subagent ?? ticketOfSession(agent.id)
      if (!id || !binding?.work) return next()
      return heavy.execute(id, exec, () => {
        if (this.bindings.get(agent) !== binding || binding.pendingRequirement || !binding.work?.permits(name)) return
        const ticket = this.host.store.tickets.get(id)
        const assignment = ticket && liveTicket(ticket) && runningAssignment(ticket)
        // A pre-change command must not start even if the delegate read the revision while queued.
        return assignment ? key(assignment.id, String(ticket.acceptance?.revision ?? 1)) : undefined
      }, next)
    })
    // Covers the Worker's delegation proxy and native calls by its descendants, including resumed Sessions.
    ctx.on('tools/pre-execute', async (exec, next) => {
      const { agent, arguments: args } = exec
      if (agent && this.bindings.get(agent)?.pendingRequirement && ['bash', 'edit', 'write', 'subagent', 'run_code', 'cua_run_code'].includes(exec.name)) {
        return { kind: 'deny', reason: 'Requirements changed. Read the pending revision before further writes or delegation; return to the Worker if unavailable.' }
      }
      if (exec.name !== 'subagent' || !agent || !args || typeof args !== 'object' || !('cwd' in args)) return next()
      const binding = this.bindings.get(agent)
      const id = binding?.subagent ?? ticketOfSession(agent.id)
      if (!binding || !id) return next()
      const execution = this.host.store.tickets.get(id)?.execution
      if (!execution || typeof args.cwd !== 'string' || !args.cwd.trim()) return { kind: 'deny', reason: 'Expected a ticket repository directory' }
      try {
        const cwd = isAbsolute(args.cwd) ? args.cwd : `${this.cwd(agent) ?? execution.directory}${sep}${args.cwd}`
        await delegatedRepository(ctx, execution, cwd, exec.signal, () => this.host.workerEnvironment)
      } catch (error) { return { kind: 'deny', reason: String(error) } }
      return next()
    })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId && !this.host.masterAdopted ? ROUTER_PRESET
          : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** A reload can leave Worker Agents in DSH. Attach the new plugin's tools before resuming their tickets. */
  async attachWorkers(): Promise<void> {
    for (const ticket of this.host.store.tickets.list()) {
      const agent = this.ctx.agents.get(workerSessionId(ticket.id) as SessionId)
      if (agent) await this.decorate(agent)
    }
    for (const agent of this.ctx.agents.list?.() ?? []) {
      if (!agent.session.header.parentSession || this.bindings.has(agent) || delegationWorkerId(agent.id)) continue
      try { await this.limitSubagent(agent) }
      catch (error) {
        if (this.host.lifetime.aborted || this.ctx.agents.get(agent.id) !== agent) continue
        // A stale child must not prevent other tickets from recovering. A fresh activation revalidates from disk.
        const reason = `Cannot restore delegated Session ${agent.id}: ${String(error)}`
        this.ctx.logger.warn(reason)
        const binding = this.bindings.get(agent) ?? { disposers: [] as (() => void)[] }
        binding.disposers.push(agent.ctx.tools.guard(() => reason))
        this.bindings.set(agent, binding)
      }
    }
  }
  /** Creates or resumes a role Session with its model, policy and permissions. Only a newly created Worker Session gets a generated title. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker'): Promise<Agent> {
    const ctx = this.ctx, sessionId = id as SessionId
    let result = await ctx.sessionController.resolveAgent(sessionId)
    const settings = this.host.store.settings()
    const model = role === 'orchestrator' ? settings.eval.model : settings.executor.model
    let preparedWorker
    const creating = 'error' in result && result.error.code === 'session/not-found'
    if (creating) {
      // The registry applies the display title only when registering a new path.
      const workspace = role === 'worker'
        ? await registerWorkerWorkspace(ctx, this.host.store, id, cwd)
        : await ctx.workspaceRegistry.create(cwd)
      // Resolve before creation: an unsupported speed must not leave a resumable Worker on the host default.
      if (role === 'worker' && model) preparedWorker = await prepareWorkerModel(ctx, model)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      const agent = ctx.agents.get(sessionId)
      result = agent ? { agent } : await ctx.sessionController.resolveAgent(sessionId)
    }
    if ('error' in result) throw result.error
    await initializeRoleModel(ctx, result.agent, model, preparedWorker)
    if (role === 'worker') {
      if (creating) {
        // An older Ticket's full title may not fit. Use its workspace name rather than a clipped prefix.
        const label = SessionTitleSchema.safeParse(title).data ?? SessionTitleSchema.safeParse(basename(cwd)).data ?? 'Worker'
        await ctx.sessionController.rename({ sessionId, title: label })
      }
      const workingDirectory = ctx.get('workingDirectory') as WorkingDirectoryHost | undefined
      if (workingDirectory?.set) {
        const currentCwd = workingDirectory.get?.(result.agent.session)
        if (currentCwd && currentCwd !== cwd
          && !await stat(currentCwd).then(info => info.isDirectory(), () => false)
          && await stat(cwd).then(info => info.isDirectory(), () => false)) {
          await workingDirectory.set(result.agent, cwd, this.host.lifetime)
        }
      }
    }
    await this.decorate(result.agent)
    ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    if (role === 'orchestrator') await ctx.sessionController.rename({ sessionId, title })
    return result.agent
  }
  /** Decorate a previously promoted Session on startup without changing its preset, model, permissions or title. */
  async restoreMaster(): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in result) {
      this.ctx.logger.warn('Could not resume the adopted SuperAgent Session %s: %s', this.host.masterId, result.error.code)
      return
    }
    await this.decorate(result.agent)
  }
  /** Prepare the new role before committing routing; dispose only the target on failure and only the former master on success. */
  async adoptMaster(agent: Agent, previous: Agent | undefined, commit: () => void): Promise<void> {
    if (this.bindings.has(agent)) throw new Error('Target already has a SuperAgent role')
    try {
      await this.decorate(agent, true)
      if (!this.bindings.has(agent)) throw new Error('Target Session was disposed during setup')
      commit()
    } catch (error) {
      this.release(agent)
      throw error
    }
    if (previous) this.release(previous)
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /**
   * Deliver a message once per request id: to the next turn, the current one, as a notice that `wake`s the agent for its next
   * turn, or `inject`ed with its label without waking the agent.
   */
  async prompt(sessionId: string, requestId: string, text: string, mode: DeliveryMode, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Steering is scoped to live descendants. Do not wake a finished delegate to announce a revision. */
  requirementsChanged(ticket: Ticket) {
    const plan = ticket.acceptance, change = plan?.changes.at(-1)
    if (!plan || !change) return
    const affected = plan.items.filter(item => item.revision === plan.revision).map(({ id, repository }) => ({ id, repository }))
    const text = 'Confirmed requirement revision ' + plan.revision + '. Reconcile affected work before writing or returning evidence to the Worker. '
      + JSON.stringify({ affected, modules: change.modules, requirement: change.requirement })
    for (const [agent, binding] of this.bindings) {
      if (binding.subagent !== ticket.id || agent.status !== 'running') continue
      const id = key('requirement', ticket.id, agent.id, String(plan.revision))
      binding.pendingRequirement = messageId(id)
      void this.agentDelivery.send(agent, id, text, 'steer', this.host.lifetime, () => {
        if (agent.status !== 'running' || binding.pendingRequirement !== messageId(id)) throw new Error('Delegate changed')
      }).catch(() => {
        if (binding.pendingRequirement === messageId(id)) this.ctx.logger.warn('Delegate missed requirement revision; writes remain suspended')
      })
    }
  }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects without waking the main Session; retain the durable notice on a missing target. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) throw resolved.error
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding, master: boolean): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => {
          if (master && agent.id !== this.host.masterId) throw new Error('This Session is not the active SuperAgent main Session')
          return execute(schema.parse(args), execution.signal)
        } }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent, master = agent.id === this.host.masterId): Promise<void> {
    if (this.host.lifetime.aborted || this.bindings.has(agent)) return
    if (delegationWorkerId(agent.id) !== undefined) return
    const host = this.host
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { await this.limitSubagent(agent); return }
    if (ticket) this.execution.requireWorker(ticket)
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      const mandate = current && mandateInstructions(current.mandate)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}${master ? '\n' : WORKER_SUFFIX}${mandate ? `\n\n${mandate}` : ''}`
    }, ...(master ? { complete: true } : {}) }))
    const workspace = ticket?.execution?.directory
    await this.installSkills(agent, binding, workspace)
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding, master)
    const tools = host.tools(agent, ticket)
    for (const tool of tools) register(tool.name, tool.description, tool.schema, tool.execute)
    if (master) {
      // The operator may adopt a non-router preset. Limit inherited tools to known tools, and deny unrelated local tools too.
      const parent = scopeParentOf(agent)
      const allow = ROUTER_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
      const allowed = new Set([...allow, ...tools.map(tool => tool.name)])
      binding.disposers.push(agent.ctx.tools.restrict({ allow }))
      binding.disposers.push(agent.ctx.tools.guard(execution => {
        if (agent.id !== host.masterId) return 'This Session is not the active SuperAgent main Session'
        if (!allowed.has(execution.name)) return 'This tool is not available in the SuperAgent main Session'
        return noWait(execution, () => this.routed(agent))
      }))
    } else {
      this.workOnly(agent, ticket!.id, binding, ['repository_context', ...tools.map(tool => tool.name)])
      registerRepositoryContext(this.ctx, register, agent, () => {
        const execution = this.ticketOf(agent)?.execution
        if (!execution) throw new Error('Ticket workspace is no longer available')
        return execution
      }, () => this.host.workerEnvironment, ticket!.review || ticket!.releaseId ? undefined : ticket!.id)
      binding.executionReady = true
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /** Discover global plugins even before the first Ticket, plus the preset and local entries of live Workers. */
  workerToolCatalog(): string[] {
    const registry = this.ctx.get('tools')
    const names = new Set(registry ? toolNames(registry) : [])
    for (const [agent, binding] of this.bindings) {
      if (!binding.work || binding.subagent) continue
      for (const scope of [scopeParentOf(agent), agent]) {
        for (const name of toolNames(agent.ctx.tools, scope)) names.add(name)
      }
    }
    return [...names].filter(selectableWorkerTool).sort()
  }
  /** Report model-visible, policy-admitted names, not the saved intent. Do not start a Session or a turn. */
  visibleWorkerTools(ticketId: string): string[] | null {
    const agent = this.ctx.agents.get(workerSessionId(ticketId) as SessionId)
    const work = agent && this.bindings.get(agent)?.work
    const ticket = this.host.store.tickets.get(ticketId)
    if (!agent || !work || !ticket || !liveTicket(ticket)) return null
    return toolNames(agent.ctx.tools, agent).filter(name => work.permits(name)).sort()
  }
  refreshWorkerTools(): void {
    const names = this.host.store.settings().executor.workerTools
    this.refreshingTools = true
    try {
      for (const [agent, binding] of this.bindings) {
        try { binding.work?.refresh(names) }
        catch (error) { this.ctx.logger.warn('Could not refresh Worker tools for %s: %s', agent.id, String(error)) }
      }
    } finally { this.refreshingTools = false }
  }
  private workOnly(agent: Agent, ticketId: string, binding: SessionBinding, local: string[] = ['structured_output']): void {
    const { store } = this.host
    binding.work = workerPermissions(agent, () => {
      const ticket = store.tickets.get(ticketId)
      return !!ticket && liveTicket(ticket)
    }, local, binding.subagent ? undefined : this.delegation)
    binding.disposers.push(binding.work.dispose)
    if (binding.subagent) binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-heavy-jobs', order: 9998,
      interpolate: false, text: () => HEAVY_JOB_GUIDANCE }))
    binding.work.refresh(store.settings().executor.workerTools)
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private async limitSubagent(agent: Agent): Promise<void> {
    const ticket = await this.execution.ticketForChild(agent)
    if (!ticket || this.host.lifetime.aborted || this.bindings.has(agent) || this.ctx.agents.get(agent.id) !== agent) return
    const binding: SessionBinding = { disposers: [], subagent: ticket.id }
    this.bindings.set(agent, binding)
    this.workOnly(agent, ticket.id, binding)
    const execution = ticket.execution
    if (!execution) return
    const cwd = this.cwd(agent)
    if (cwd && cwd !== execution.directory && await realpath(cwd) !== await realpath(execution.directory)) {
      const repo = await delegatedRepository(this.ctx, execution, cwd, this.host.lifetime, () => this.host.workerEnvironment)
      if (this.bindings.get(agent) !== binding) return
      binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-delegation', order: 9999, interpolate: false, text: context => {
        const current = this.host.store.tickets.get(ticket.id) ?? ticket
        const { config } = this.promptFor(agent, context.signal !== undefined)
        const variables = this.host.environment(current).filter(item => item.owner === 'executor'
          && (repo.branch || item.key !== 'DSH_SUPERAGENT_BRANCH'))
        return [config.scope, config.delivery, WORKER_AUTHORITY, mandateInstructions(current.mandate), environmentSection(config, variables),
          `Your project directory is ${JSON.stringify(repo.cwd)}. Delivery: ${repo.delivery}.`,
          'Work only on the delegated task. Return results to the Worker. Do not push, open PRs, merge or report on its behalf.'].join('\n\n')
      } }))
      await this.installSkills(agent, binding, execution.directory)
    }
    binding.executionReady = true
  }
  private cwd(agent: Agent): string | undefined {
    const directory = this.ctx.get('workingDirectory') as WorkingDirectoryHost | undefined
    return directory?.get?.(agent.session) ?? agent.session.header.cwd
  }
  private async installSkills(agent: Agent, binding: SessionBinding, workspace?: string): Promise<void> {
    const home = workspace && await homeRoot(workspace)
    if (this.bindings.get(agent) !== binding) return
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, this.host.prompts.current())
      if (home && workspace) scope.skills.registerProvider(() => sharedSkills(scope.skills, agent, home, workspace))
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    const disposers = binding.disposers.splice(0).reverse()
    if (binding.skills) disposers.unshift(binding.skills.dispose)
    for (const dispose of disposers) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
    if (!this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
