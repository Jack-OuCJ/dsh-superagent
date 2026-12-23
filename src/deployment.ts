/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { commandEnvironment, requireLocalSubprocess, runAsWorker, sameDirectory, workerBin } from './infra/environment.ts'
import { CliError } from './infra/commands.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** Startup probes only carry stderr; live Commands may also have an HTTP status. A 403 alone never means throttling. */
export function githubRateLimited(error: unknown): boolean {
  const text = reason(error)
  const status = (error instanceof CliError ? error.code : undefined) ?? Number(/\bHTTP (\d{3})\b/i.exec(text)?.[1] ?? 0)
  return status === 429 || (status === 403 || !status) && /\b(?:API rate limit exceeded|secondary rate limit)\b/i.test(text)
}
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }
}

const RepositoryName = z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/, 'owner/name')
  .refine(name => name.split('/').every(part => part !== '.' && part !== '..'), 'owner/name')
export const GithubAccountsSchema = z.object({
  repository: z.union([RepositoryName, z.literal('')]).default(''),
  cli: z.string().trim().default(''),
  additionalRepositories: z.array(z.object({ repository: RepositoryName }).strict()).default([]),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape) }

export interface Deployment extends Machine {
  repository: string
  /** Configured or historical names that GitHub resolved to this canonical repository. */
  repositoryAliases?: readonly string[]
  /** No default GitHub scope. Only independently verified additional repositories may continue. */
  primaryUnavailable?: true
  /** Startup was throttled before any repository could be verified. Retain work until setup is rechecked. */
  githubVerificationPending?: true
  /** Independently verified additional repositories. The primary repository remains outside this list. */
  repositories?: readonly { repository: string; repositoryAliases?: readonly string[]; keyRepository?: string; repositoryId?: number }[]
  unavailableRepositories?: readonly { repository: string; detail: string }[]
  /** During a throttled startup login and noreply are empty and cli targets the rejecting Worker shim. */
  github: { cli: string; login: string; noreply: string }
  feishu?: FeishuBot
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile() || (exclude && sameDirectory(dirname(realpathSync(candidate)), exclude))) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  requireLocalSubprocess(subprocess)
  return argv => runAsWorker(subprocess, argv, cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), commandEnvironment(stateDir))
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: RepositoryName, push: z.boolean().nullable(), id: z.number().int().positive().optional() })
const REPOSITORY_ACCESS = '{name: .full_name, push: .permissions.push}'
const REPOSITORY_IDENTITY = '{name: .full_name, push: .permissions.push, id: .id}'
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verify the agent's GitHub CLI identity and push access to the configured repository. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? '',
  partial = false): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const identity = { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` }
  let primary: Awaited<ReturnType<typeof checkGithubRepository>>
  try { primary = await checkGithubRepository(cli, agent.login, remote, probe) }
  catch (error) {
    // Throttling affects the account: don't fan out to the remaining repositories on this startup.
    if (!partial || !accounts.additionalRepositories.length || !(error instanceof SetupError) || githubRateLimited(error.values.output)) throw error
    const repository = error.problem.values.repository ?? remote
    const available = await resolveAdditionalRepositories({ ...machine, github: identity, repository, primaryUnavailable: true,
      repositoryAliases: repository.toLowerCase() !== remote.toLowerCase() ? [remote] : undefined }, accounts, probe)
    if (!available.repositories?.length) throw error
    return { ...available, unavailableRepositories: [{ repository, detail: reason(error) }, ...available.unavailableRepositories ?? []] }
  }
  const deployment = { ...machine, ...primary, github: identity }
  return partial ? resolveAdditionalRepositories(deployment, accounts, probe) : deployment
}

async function checkGithubRepository(cli: string, login: string, remote: string, probe: Probe, identity = false) {
  const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', identity ? REPOSITORY_IDENTITY : REPOSITORY_ACCESS]).catch((error: unknown) => {
    throw new SetupError('repositoryUnreadable', { account: login, repository: remote, output: reason(error) })
  }))
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: login, repository })
  return { repository, repositoryAliases: repository.toLowerCase() !== remote.toLowerCase() ? [remote] : undefined,
    ...(access.id === undefined ? {} : { repositoryId: access.id }) }
}

/** A failed extra repository does not take the primary or other extra repositories offline. */
export async function resolveAdditionalRepositories(deployment: Deployment, github: unknown, probe: Probe, strict = false): Promise<Deployment> {
  const { additionalRepositories } = GithubAccountsSchema.parse(github ?? {})
  const { cli, login } = deployment.github
  const configured = [...new Set(additionalRepositories.map(row => row.repository.toLowerCase()))]
    .filter(name => name !== deployment.repository.toLowerCase() && !deployment.repositoryAliases?.some(alias => alias.toLowerCase() === name))
  if (!configured.length) return deployment
  const settled = await Promise.allSettled(configured.map(name => checkGithubRepository(cli, login, name, probe, true)))
  const repositories = new Map<string, { repository: string; repositoryAliases: string[]; repositoryId?: number }>()
  const unavailableRepositories: NonNullable<Deployment['unavailableRepositories']>[number][] = []
  const primaryAliases = new Set(deployment.repositoryAliases)
  settled.forEach((result, index) => {
    if (result.status === 'rejected') {
      if (strict) throw result.reason
      unavailableRepositories.push({ repository: configured[index]!, detail: reason(result.reason) })
      return
    }
    const { repository, repositoryAliases = [], repositoryId } = result.value
    const key = repository.toLowerCase()
    if (key === deployment.repository.toLowerCase()) {
      for (const alias of repositoryAliases) primaryAliases.add(alias)
    } else {
      const entry = repositories.get(key) ?? { repository, repositoryAliases: [], ...(repositoryId === undefined ? {} : { repositoryId }) }
      entry.repositoryAliases.push(...repositoryAliases)
      repositories.set(key, entry)
    }
  })
  return { ...deployment, repositoryAliases: [...primaryAliases], repositories: [...repositories.values()], unavailableRepositories }
}
/** Recheck a bounded set of retained names after the operator changes the configured slug. A failed or foreign lookup grants nothing. */
export async function verifyGithubAliases(deployment: Deployment, candidates: readonly string[], probe: Probe): Promise<Deployment> {
  const targets = [deployment, ...deployment.repositories ?? []]
  const known = new Set(targets.flatMap(target => [target.repository, ...target.repositoryAliases ?? []]).map(name => name.toLowerCase()))
  const pending = [...new Set(candidates.map(name => name.toLowerCase()))]
    .filter(name => !known.has(name) && /^[\w.-]+\/[\w.-]+$/.test(name) && name.split('/').every(part => part !== '.' && part !== '..')).slice(0, 8)
  const aliases = await Promise.all(pending.map(async name => {
    const result = await probe([deployment.github.cli, 'api', `repos/${name}`, '--jq', '{name: .full_name, push: .permissions.push}'])
      .then(value => parsed(RepositoryAccess, value), () => undefined)
    return result?.name ? { alias: name, repository: result.name.toLowerCase() } : undefined
  }))
  const addAliases = <T extends { repository: string; repositoryAliases?: readonly string[] }>(target: T): T => {
    const found = aliases.flatMap(item => item?.repository === target.repository.toLowerCase() ? [item.alias] : [])
    return found.length ? { ...target, repositoryAliases: [...target.repositoryAliases ?? [], ...found] } : target
  }
  const primary = addAliases(deployment)
  return deployment.repositories ? { ...primary, repositories: deployment.repositories.map(addAliases) } : primary
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /^\s*strict-mode:\s*([\w-]+)(?:\s+\(source:[^)]+\))?\s*$/m.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
