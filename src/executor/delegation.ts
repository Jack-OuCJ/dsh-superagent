import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, CreateAgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import { delegationSessionId } from '../delegation-id.ts'
import { until } from './background.ts'

interface SubagentTrees {
  waitForTreeWork(root: Agent): Promise<boolean>
  drainDescendants(roots: readonly Agent[]): Promise<void>
}

type WorkingDirectory = {
  ensure(agent: Agent, signal: AbortSignal): Promise<string>
  get(session: Agent['session']): string
  set(agent: Agent, path: string, signal: AbortSignal): Promise<string>
}

// Older declarations omit the saved speed. Pass it through unchanged when the host provides it.
type CurrentModel = { current(): Readonly<ModelSelection & { speed?: string }> | undefined; select(selection: Readonly<ModelSelection>): void }
type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'
type SandboxPolicy = { overrideOf(session: Agent['session']): SandboxMode | undefined }
const modelOf = (agent: Agent) => (agent as Agent & { model?: CurrentModel }).model
export const DELEGATION_TOOLS = ['subagent', 'list_agents', 'send_message', 'interrupt_agent']
const treesOf = (ctx: Context): SubagentTrees | undefined => {
  const trees = ctx.get('subagents') as Partial<SubagentTrees> | undefined
  return typeof trees?.waitForTreeWork === 'function' && typeof trees.drainDescendants === 'function' ? trees as SubagentTrees : undefined
}

interface DelegationRun {
  readonly worker: Agent
  readonly signal: AbortController
  readonly handle: Promise<AgentHandle>
  wait?: Promise<boolean>
  stop?: Promise<void>
}

/** A Worker owns its jobs and conversation. Its separately owned delegation Agent is disposable at each handoff. */
export class WorkerDelegation {
  private readonly runs = new Map<SessionId, DelegationRun>()
  private readonly legacyDrains = new WeakMap<Agent, Promise<void>>()

  constructor(private readonly ctx: Context, private readonly lifetime: AbortSignal,
    private readonly acceptsResult: (worker: Agent) => boolean) {
    // The side root is our handle, not a native subagent of the Worker. A forced archive
    // can name either of them. Older hosts dispatch just the archived Session id.
    ctx.on('workspace/session-stop', async (request: { sessionIds: readonly SessionId[] } | { sessionId: SessionId }) => {
      const stopped = new Set<string>('sessionIds' in request ? request.sessionIds : [request.sessionId])
      const pending = [...this.runs].flatMap(([id, run]) => stopped.has(id) || stopped.has(delegationSessionId(id))
        ? [this.stopRun(run, treesOf(ctx))] : [])
      const results = await Promise.allSettled(pending)
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
      if (errors.length) throw new AggregateError(errors, 'Stopping archived Worker delegation trees failed')
    })
  }

  supported(): boolean { return treesOf(this.ctx) !== undefined }

  install(worker: Agent, native: ToolDefinition): () => void {
    return worker.ctx.tools.register(this.delegateTool(worker, native))
  }

  async wait(worker: Agent): Promise<boolean> {
    const run = this.runs.get(worker.id)
    const trees = treesOf(this.ctx)
    if (!trees) return false
    const legacy = this.legacyDrains.has(worker) ? false : trees.waitForTreeWork(worker)
    const modern = run?.worker === worker ? this.waitForRun(run, trees) : false
    const [direct, delegated] = await Promise.all([legacy, modern])
    return direct || delegated
  }

  async stop(workerId: SessionId, worker?: Agent): Promise<void> {
    const run = this.runs.get(workerId)
    const trees = treesOf(this.ctx)
    const live = worker ?? this.ctx.agents.get(workerId)
    const modern = run && (!worker || run.worker === worker) ? this.stopRun(run, trees) : undefined
    // A plugin reload can leave work started by the old plugin directly under the Worker. Only the
    // independent root admits future delegations, so we can permanently drain the old tree without unloading the Worker.
    let legacy = live && this.legacyDrains.get(live)
    if (!legacy && live && trees && this.ctx.agents.get(workerId) === live) {
      legacy = trees.drainDescendants([live])
      this.legacyDrains.set(live, legacy)
    }
    const results = await Promise.allSettled([modern, legacy])
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
    if (failures.length) throw new AggregateError(failures, `Stopping subagents for ${workerId} failed`)
  }

  private waitForRun(run: DelegationRun, trees: SubagentTrees): Promise<boolean> {
    if (run.stop) return run.stop.then(() => false)
    return run.wait ??= run.handle.then(handle => trees.waitForTreeWork(handle.agent))
      .finally(() => { delete run.wait })
  }

  private stopRun(run: DelegationRun, trees: SubagentTrees | undefined): Promise<void> {
    if (run.stop) return run.stop
    const workerId = run.worker.id
    // Close the tool admission path synchronously, before awaiting startup or child cleanup.
    run.stop = this.close(run, trees).finally(() => {
      if (this.runs.get(workerId) === run) this.runs.delete(workerId)
    })
    run.signal.abort(new Error('Worker delegation is closing'))
    return run.stop
  }

  async shutdown(): Promise<void> {
    const results = await Promise.allSettled([...this.runs.keys()].map(workerId => this.stop(workerId)))
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
    if (errors.length) throw new AggregateError(errors, 'Stopping Worker delegation trees failed')
  }

  private delegateTool(worker: Agent, native: ToolDefinition): ToolDefinition & { origin: ToolDefinition } {
    // Preserve the native declaration's identity for host guidance, including role discovery.
    return { ...native, origin: native, execute: async (args, execution) => {
      const run = await this.acquire(worker, execution.signal)
      const caller = AbortSignal.any([execution.signal, run.signal.signal, this.lifetime])
      const handle = await until(run.handle, caller)
      if (handle === false) throw caller.reason
      const { agent } = handle
      caller.throwIfAborted()
      if (native.name === 'subagent') await this.syncParent(worker, agent, caller)
      caller.throwIfAborted()
      // A preset or provider can be withdrawn while the delegation root is starting. The
      // pipeline rechecks our proxy; also require its original definition to remain available.
      if (worker.ctx.tools.get(native.name, scopeParentOf(worker)) !== native) {
        throw new Error(`Worker delegation tool ${native.name} changed; reload the Worker Session`)
      }
      return native.execute(args, { ...execution, agent, signal: caller })
    } }
  }

  private async acquire(worker: Agent, signal: AbortSignal): Promise<DelegationRun> {
    const caller = AbortSignal.any([signal, this.lifetime])
    for (;;) {
      caller.throwIfAborted()
      if (this.ctx.agents.get(worker.id) !== worker) throw new Error('Worker Session is no longer active')
      const legacy = this.legacyDrains.get(worker)
      if (legacy) {
        // Cleanup errors are reported to the Worker health entry. The legacy API reports failure only after it settles.
        await until(legacy.catch(() => {}), caller)
        caller.throwIfAborted()
      }
      const current = this.runs.get(worker.id)
      if (current?.stop) { await until(current.stop, caller); continue }
      if (current?.worker === worker) return current
      if (current) { await until(this.stop(worker.id, current.worker), caller); continue }
      const controller = new AbortController()
      const run: DelegationRun = { worker, signal: controller, handle: this.open(worker, controller.signal) }
      this.runs.set(worker.id, run)
      void run.handle.catch(() => {
        if (!run.stop && this.runs.get(worker.id) === run) this.runs.delete(worker.id)
      })
      return run
    }
  }

  private async open(worker: Agent, signal: AbortSignal): Promise<AgentHandle> {
    const id = delegationSessionId(worker.id) as SessionId
    const persisted = await this.ctx.sessionPersistence.stat(id, { signal })
    signal.throwIfAborted()
    if (persisted && persisted.header.parentSession !== worker.id) throw new Error('Delegation Session belongs to a different Worker')
    // The Worker's creation options can still point at the profile default. Do not carry
    // its reasoning effort into a role model that uses the adapter default.
    const selection = modelOf(worker)?.current()
    const agentOptions = selection ? { ...worker.options, ...selection, reasoningEffort: selection.reasoningEffort } : worker.options
    const options = { sessionId: id, agentOptions, signal,
      meta: { ...(worker.session.header.cwd ? { cwd: worker.session.header.cwd } : {}), origin: 'side', parentSession: worker.id } }
    const handle = persisted
      ? await this.ctx.agents.resume({ resumeSessionId: id, agentOptions, signal })
      // This path is enabled only on the newer runtime, where `side` is a supported Session origin.
      : await this.ctx.agents.create(options as CreateAgentOptions)
    try {
      const root = handle.agent
      root.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (agent !== root) return
        // Process after the native inbox insertion commits. The delegation Agent never drives a model turn.
        queueMicrotask(() => {
          if (signal.aborted || this.ctx.agents.get(root.id) !== root) return
          try {
            if (!root.inbox.remove(message.id) || !this.acceptsResult(worker) || this.ctx.agents.get(worker.id) !== worker) return
            if (!['agent-message', 'subagent-settled'].includes(message.source.kind)) return
            if (worker.status === 'idle') worker.followup(message)
            else worker.steer(message)
          } catch (error) { this.ctx.logger.warn('Could not deliver child output to Worker %s: %s', worker.id, workerErrorDetail(error)) }
        })
      })
      void root.runMaintenance(maintenance => new Promise<void>(resolve => {
        if (maintenance.aborted) resolve()
        else maintenance.addEventListener('abort', () => resolve(), { once: true })
      })).catch(error => { this.ctx.logger.warn('Worker delegation Agent %s failed: %s', id, workerErrorDetail(error)) })
      return handle
    } catch (error) {
      await handle.dispose()
      throw error
    }
  }

  private async syncParent(worker: Agent, root: Agent, signal: AbortSignal): Promise<void> {
    const directory = this.ctx.get('workingDirectory') as WorkingDirectory | undefined
    if (directory) {
      const cwd = await directory.ensure(worker, signal)
      if (directory.get(root.session) !== cwd) await directory.set(root, cwd, signal)
    }
    signal.throwIfAborted()
    const selection = modelOf(worker)?.current()
    const newModel = modelOf(root)
    const previous = newModel?.current()
    if (selection && (previous?.provider !== selection.provider || previous?.model !== selection.model
      || previous?.reasoningEffort !== selection.reasoningEffort || selection.speed !== undefined && previous?.speed !== selection.speed)) {
      newModel?.select(selection)
    }
    const presets = this.ctx.permissionPresets
    const preset = presets.current(worker.session)
    if (preset !== 'custom' && presets.current(root.session) !== preset) presets.set(root.session, preset)
    const sandbox = worker.ctx.get('sandboxPolicy') as SandboxPolicy | undefined
    const mode = sandbox?.overrideOf(worker.session)
    const rootMode = (root.ctx.get('sandboxPolicy') as SandboxPolicy | undefined)?.overrideOf(root.session)
    if (mode && mode !== rootMode) {
      // The event is declared by DSH's sandbox-policy package, which is optional in the plugin's older type baseline.
      const session = root.session as Agent['session'] & { append(event: 'sandbox/mode', value: { mode: SandboxMode; source: 'delegation' }): void }
      session.append('sandbox/mode', { mode, source: 'delegation' })
    }
  }

  private async close(run: DelegationRun, trees: SubagentTrees | undefined): Promise<void> {
    let handle: AgentHandle
    try { handle = await run.handle } catch (error) {
      if ((error instanceof Error && error.name === 'AbortError') || error === run.signal.signal.reason) return
      throw error
    }
    const failures: unknown[] = []
    if (trees) await trees.drainDescendants([handle.agent]).catch(error => { failures.push(error) })
    else failures.push(new Error('DSH subagent service unavailable during Worker delegation cleanup'))
    // Discard parked native settlement notifications before releasing maintenance.
    await handle.dispose().catch(error => { failures.push(error) })
    if (failures.length) throw new AggregateError(failures, `Stopping delegation for ${run.worker.id} failed`)
  }
}

/** AggregateError members and Error causes are non-enumerable and disappear in String(error). */
export function workerErrorDetail(error: unknown, ancestors: readonly Error[] = []): string {
  if (!(error instanceof Error)) return String(error)
  if (ancestors.includes(error)) return '[circular error]'
  const path = [...ancestors, error]
  const members = error instanceof AggregateError ? error.errors.map(member => workerErrorDetail(member, path)) : []
  if (error.cause !== undefined) members.push(`Cause: ${workerErrorDetail(error.cause, path)}`)
  return members.length ? `${error} (${members.join(' | ')})` : String(error)
}
