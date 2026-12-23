/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { GithubAccountsSchema, SETUP_FIELDS, executable, githubRateLimited, resolveAdditionalRepositories, resolveDeployment, resolveFeishuBot,
  verifyGithubAliases, workerProbe, type Deployment, type Machine, type Probe } from '../deployment.ts'
import { commandEnvironment, verifyEnvironment, workerBin, workerEnvironment, writeEnvironment } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'

export interface SetupHost {
  readonly context: Context
  readonly machine: Machine
  readonly lifetime: AbortSignal
  restart(): void
  githubNames?(): string[]
  githubNamespaces?(deployment: Deployment): Deployment
}

const setupFields = (settings: Settings) =>
  JSON.stringify(Object.entries(SETUP_FIELDS).map(([id, keys]) => keys.map(key => settings.sources[id]?.config[key]
    ?? (id === 'github' && key === 'additionalRepositories' ? [] : ''))))
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

/**
 * Resolves the target repository, GitHub account, and optional Feishu bot by probing CLIs, then prepares per-launch Git and command overlays.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  private blocked: readonly string[] = []
  private writes?: Promise<void>
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  constructor(private readonly host: SetupHost) {}
  /** Explicit, resolved account CLIs must be able to look up the native commands. */
  get commandEnvironment(): NodeJS.ProcessEnv { return commandEnvironment(this.host.machine.stateDir) }
  /** Never admit a Worker before the shims and Git identity have been verified. */
  get workerEnvironment(): NodeJS.ProcessEnv {
    if (!this.resolved || this.writes || this.host.lifetime.aborted) throw new Error('SuperAgent worker environment is unavailable')
    return workerEnvironment(this.resolved.stateDir, this.blocked)
  }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`feishuProblem` and rethrowing unexpected errors. */
  async run(settings: Settings): Promise<boolean> {
    this.resolved = undefined
    this.blocked = settings.executor.blockedCommands
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /** Trigger a restart to re-run setup, refusing if setup and Feishu are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.feishuProblem && !this.resolved?.unavailableRepositories?.length) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine } = this.host
    const check = block === 'source:feishu' ? resolveFeishuBot(machine, settings.sources.feishu?.config, this.probe())
      : resolveDeployment(machine, settings.sources.github?.config, this.probe()).then(primary =>
        resolveAdditionalRepositories(primary, settings.sources.github?.config, this.probe(), true))
    await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === block.slice(7)) throw error })
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    // Settings have already been saved. Do not allow the newly blocked name while its shim is being written.
    this.blocked = blocked
    if (this.resolved) await this.write(this.resolved, blocked)
  }
  /** Finish in-flight renames before shutdown releases the state directory lock to a new deployment. */
  async drainWrites(): Promise<void> { await this.writes?.catch(() => {}) }
  private async write(deployment: Deployment, blocked: readonly string[]): Promise<void> {
    const work = this.drainWrites().then(() => {
      if (this.host.lifetime.aborted) throw new Error('SuperAgent worker environment is unavailable')
      return writeEnvironment(deployment, blocked)
    })
    this.writes = work
    try { await work } finally { if (this.writes === work) this.writes = undefined }
  }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  /** Only startup can run locally without GitHub. Saving account changes still requires a successful probe. */
  private async resolveGithub(config: unknown, probe: Probe): Promise<Deployment> {
    const { machine } = this.host
    let configured: Deployment
    try { configured = await resolveDeployment(machine, config, probe, undefined, true) }
    catch (error) {
      if (!(error instanceof SetupError) || (error.code !== 'agentCliSignedOut' && error.code !== 'repositoryUnreadable')) throw error
      const detail = error.values.output
      if (!detail || !githubRateLimited(detail)) throw error
      const { repository, additionalRepositories } = GithubAccountsSchema.parse(config)
      const names = new Set([repository, ...additionalRepositories.map(item => item.repository)])
      return { ...machine, repository: '', primaryUnavailable: true, repositories: [], githubVerificationPending: true,
        github: { cli: join(workerBin(machine.stateDir), 'gh'), login: '', noreply: '' },
        unavailableRepositories: [...names].map(repository => ({ repository, detail })) }
    }
    const verified = await verifyGithubAliases(configured, this.host.githubNames?.() ?? [], probe)
    const deployment = this.host.githubNamespaces?.(verified) ?? verified
    if (deployment.primaryUnavailable && !deployment.repositories?.length) throw new SetupError('repositoryUnreadable', {
      repository: deployment.repository, account: deployment.github.login,
      output: deployment.unavailableRepositories?.map(({ repository, detail }) => `${repository}: ${detail}`).join('\n') ?? '',
    })
    return deployment
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime } = this.host
    const probe = this.probe()
    // Visibility, not authentication: never run a personal CLI as a side effect of setup.
    for (const name of ['gh', 'lark-cli']) {
      try { executable(name, process.env.PATH ?? '', workerBin(machine.stateDir)) }
      catch { context.logger.warn(`dsh-superagent: ${name} is not visible on the host PATH for ordinary Sessions. Check the native CLI installation.`) }
    }
    const deployment = await this.resolveGithub(settings.sources.github?.config, probe)
    const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.feishuProblem = error.problem
      context.logger.warn('dsh-superagent leaves Feishu out: %s', error.message)
      return undefined
    })
    const resolved = { ...deployment, ...(feishu ? { feishu } : {}) }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await this.write(resolved, this.blocked).catch(machineProblem)
    await verifyEnvironment(resolved, context.subprocess, lifetime).catch(machineProblem)
    return resolved
  }
}
