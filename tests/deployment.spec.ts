import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, executable, machineOf, resolveDeployment, resolveFeishuBot, verifyGithubAliases, type Machine, type Probe } from '../src/deployment.ts'
import { gitEnv } from './fixtures/git.ts'
import { Setup, type SetupHost } from '../src/app/setup.ts'
import { SettingsSchema } from '../src/policy.ts'
import { localSubprocess } from './fixtures/local-subprocess.ts'
import { workerBin } from '../src/infra/environment.ts'

const exec = promisify(execFile)
let dir: string
let path: string
const program = (file: string, body = ''): string => { writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file }
/** Fake gh CLI signed in as `login` with configurable push access to acme/widgets (including its former name acme/gadgets). */
const gh = (file: string, login: string, push = true): string => program(file, `case "$*" in\n  "api user") echo '{"login":"${login}","id":7}' ;;\n  "api repos/acme/"*" --jq {name: .full_name, push: .permissions.push}") echo '{"name":"acme/widgets","push":${push}}' ;;\n  *) exit 1 ;;\nesac`)
/** Fake lark-cli script body returning canned auth, strict-mode, and bot info responses. */
const lark = (status: object, mode = 'bot', bot: object = { bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0 }): string =>
  `case "$*" in\n  "auth status") echo '${JSON.stringify(status)}' ;;\n  "config strict-mode") echo 'strict-mode: ${mode} (source: profile)' ;;\n  "api GET /open-apis/bot/v3/info --as bot --format ndjson") echo '${JSON.stringify(bot)}' ;;\nesac`
const minimal = (overrides: Record<string, unknown> = {}) => ({ stateDir: join(dir, 'state'), ...overrides })
const machine = (overrides: Partial<Machine> = {}): Machine => ({ ...machineOf(Config(minimal())), ...overrides })
/** Runs commands like worker shells do, but locally: the stand-ins first on PATH, then the system's git. */
const probe: Probe = async argv => (await exec(argv[0]!, argv.slice(1), { env: { PATH: path, HOME: dir } })).stdout
const setupError = (place: string, code: string, values: Record<string, unknown> = {}) => expect.objectContaining({ place, code, values: expect.objectContaining(values) })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true }); mkdirSync(join(dir, 'widgets', 'src'), { recursive: true })
  path = [join(dir, 'state-link', 'worker-bin'), `${join(dir, 'state', 'worker-bin')}/`, join(dir, 'bin'), '/usr/bin', '/bin'].join(':')
  gh(join(dir, 'bin', 'gh'), 'Agent-Bot')
  program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: 'ready' } } }))
  // Stale worker shims with the same binary name must be skipped regardless of PATH normalization or symlinks.
  program(join(dir, 'state', 'worker-bin', 'gh'))
  symlinkSync(join(dir, 'state'), join(dir, 'state-link'))
  await exec('git', ['init', '-q', join(dir, 'widgets')], { env: gitEnv() })
  await exec('git', ['-C', join(dir, 'widgets'), 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { env: gitEnv() })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

// Setup spawns CLI subprocesses that can take several seconds when tests run in parallel.
vi.setConfig({ testTimeout: 30_000 })

describe('shared-host setup', () => {
  const ready = { appId: 'cli_bot', identities: { bot: { status: 'ready' } } }
  const state = () => join(dir, 'isolated')
  const native = () => join(dir, 'native')
  const botCli = () => join(dir, 'lark-bot')
  const warn = vi.fn()
  const host = (): SetupHost => ({ machine: machine({ stateDir: state() }), restart: vi.fn(), lifetime: new AbortController().signal,
    context: { subprocess: localSubprocess, logger: { warn } } as unknown as SetupHost['context'] })
  const settings = (cli = botCli()) => SettingsSchema.parse({ sources: {
    github: { enabled: true, config: { repository: 'acme/widgets', cli: join(dir, 'bin', 'gh') } },
    feishu: { enabled: true, config: { cli } },
  } })
  beforeEach(() => {
    warn.mockClear()
    mkdirSync(state()); mkdirSync(native())
    program(botCli(), lark(ready) + '\nif [ "$1" = whoami ]; then echo bot; fi')
    // Exclude every real CLI directory even on hosts where /usr/bin contains gh.
    for (const tool of ['git', 'env']) symlinkSync(executable(tool, process.env.PATH ?? ''), join(native(), tool))
    vi.stubEnv('HOME', dir); vi.stubEnv('PATH', native())
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it.each([
    ['unset', undefined], ['off', 'feishuUserIdentity'], ['bot-user', 'feishuUserIdentity'], ['expired', 'feishuBotNotReady'],
  ] as const)('blocks personal fallback when the bot is %s and keeps the GitHub account', async (mode, problem) => {
    const personal = join(dir, 'personal-called')
    program(join(native(), 'lark-cli'), `: > '${personal}'; echo user`)
    program(botCli(), mode === 'expired' ? lark({ ...ready, identities: { bot: { status: 'expired' } } }) : lark(ready, mode))
    const setup = new Setup(host())
    expect(() => setup.workerEnvironment).toThrow('unavailable')
    expect(await setup.run(settings(mode === 'unset' ? '' : botCli()))).toBe(true)
    expect(setup.feishuProblem?.code).toBe(problem)
    expect(setup.deployment.feishu).toBeUndefined()
    const env = setup.workerEnvironment
    await expect(exec('lark-cli', ['whoami'], { env })).rejects.toMatchObject({ stderr: expect.stringContaining('no Feishu bot') })
    expect(JSON.parse((await exec('gh', ['api', 'user'], { env })).stdout)).toMatchObject({ login: 'Agent-Bot' })
    expect(existsSync(personal)).toBe(false)
  })

  it.each([
    ['user', 'gh: API rate limit exceeded for user ID 7 (HTTP 403)', 'agentCliSignedOut'],
    ['repos/acme/widgets', 'gh: Too Many Requests (HTTP 429)', 'repositoryUnreadable'],
  ])('keeps gh and Git credentials disabled after a throttled api %s until setup succeeds', async (endpoint, detail, code) => {
    const cli = join(dir, 'bin', 'gh'), called = join(dir, 'called')
    program(cli, `if [ "$2" = '${endpoint}' ]; then echo '${detail}' >&2; exit 1; fi\necho '{"login":"Agent-Bot","id":7}'`)
    const runtime = host(), setup = new Setup(runtime)
    expect(await setup.run(settings())).toBe(true)
    expect(setup.deployment.unavailableRepositories).toEqual([{ repository: 'acme/widgets', detail }])
    await expect(setup.checkAccounts('source:github', settings())).rejects.toMatchObject({ code })
    // Even after the CLI recovers, neither it nor a personal gh on PATH can supply unverified credentials.
    for (const file of [cli, join(native(), 'gh')]) program(file, `: > '${called}'; echo username=alice; echo password=example`)
    await setup.blockCommands(['personal-gh'])
    const env = setup.workerEnvironment
    await expect(exec('gh', ['api', 'user'], { env })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('GitHub is unavailable') })
    const fill = exec('git', ['credential', 'fill'], { cwd: state(), env })
    fill.child.stdin?.end('protocol=https\nhost=github.com\n\n')
    await expect(fill).rejects.toMatchObject({ stdout: '', stderr: expect.stringContaining('GitHub is unavailable') })
    expect(existsSync(called)).toBe(false)
    setup.check()
    await vi.waitFor(() => expect(runtime.restart).toHaveBeenCalledOnce())
    gh(cli, 'Agent-Bot')
    const recovered = new Setup(host())
    expect(await recovered.run(settings())).toBe(true)
    expect(JSON.parse((await exec('gh', ['api', 'user'], { env: recovered.workerEnvironment })).stdout)).toMatchObject({ login: 'Agent-Bot' })
  })

  it('serializes overlapping settings writes and does not overwrite the next deployment after stop', async () => {
    const stopped = new AbortController()
    const setup = new Setup({ ...host(), lifetime: stopped.signal })
    expect(await setup.run(settings())).toBe(true)
    await Promise.all([setup.blockCommands(['first-tool']), setup.blockCommands(['second-tool'])])
    expect(existsSync(join(workerBin(state()), 'first-tool'))).toBe(false)
    expect(existsSync(join(workerBin(state()), 'second-tool'))).toBe(true)
    const writing = setup.blockCommands(['old-tool']).catch(() => {})
    stopped.abort()
    await setup.drainWrites()
    const next = new Setup(host())
    expect(await next.run(settings())).toBe(true)
    await writing
    await expect(setup.blockCommands(['old-tool'])).rejects.toThrow('unavailable')
    expect(existsSync(join(workerBin(state()), 'old-tool'))).toBe(false)
    expect(() => setup.workerEnvironment).toThrow('unavailable')
  })

  it('refuses damaged worker shims instead of searching the host PATH', async () => {
    const setup = new Setup(host())
    expect(await setup.run(settings())).toBe(true)
    await setup.blockCommands(['personal-tool'])
    unlinkSync(join(workerBin(state()), 'personal-tool'))
    expect(() => setup.workerEnvironment).toThrow('unavailable')
    await setup.blockCommands([])
    expect(setup.workerEnvironment.PATH).toBeDefined()
    chmodSync(join(workerBin(state()), 'lark-cli'), 0o644)
    expect(() => setup.workerEnvironment).toThrow('unavailable')
  })

  it('diagnoses missing ordinary CLIs without invoking a personal account or failing an independently configured bot', async () => {
    const setup = new Setup(host())
    expect(await setup.run(settings())).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('lark-cli is not visible on the host PATH'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gh is not visible on the host PATH'))
    expect(setup.deployment.feishu?.botId).toBe('ou_bot')
    program(join(native(), 'gh'), 'exit 1')
    program(join(native(), 'lark-cli'), 'echo user')
    warn.mockClear()
    const reloaded = new Setup(host())
    expect(await reloaded.run(settings())).toBe(true)
    expect(warn).not.toHaveBeenCalled()
    expect((await exec('lark-cli', ['whoami'])).stdout.trim()).toBe('user')
    const bin = workerBin(state())
    vi.stubEnv('PATH', `${bin}:${native()}:${bin}/:/usr/bin:/bin`)
    const env = reloaded.workerEnvironment
    expect(env.PATH).toBe(`${bin}:${native()}:/usr/bin:/bin`)
    expect((await exec('lark-cli', ['whoami'], { env })).stdout.trim()).toBe('bot')
  })
})

describe('configuration schema', () => {
  it('requires only the state directory and reads the editable fields through references', () => {
    expect(() => Config({})).toThrow('stateDir')
    const read = machineOf(Config({ stateDir: join(dir, 'state') }))
    // Limits are volatile references that the loader updates in place and callers read when used.
    expect({ ...read, promptMaxChars: read.promptMaxChars.get(), admissionContextMaxPages: read.admissionContextMaxPages.get(),
      admissionContextTimeoutMs: read.admissionContextTimeoutMs.get() })
      .toEqual({ stateDir: join(dir, 'state'), promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 })
    expect(() => Config(minimal({ stateDir: 'relative/dir' }))).toThrow()
    expect(() => Config(minimal({ stateDir: '~/dir' }))).toThrow()
  })
  it('names keys the configuration does not define, and where the values of older keys live now', () => {
    const raw = minimal({ repository: 'acme/widgets', repositoryPath: '/srv/widgets', blockedCommands: [], author: { name: 'Alice' }, extra: 1 })
    expect(() => machineOf(Config(raw))).toThrow('keys it does not use: repository (now on the GitHub Source), repositoryPath (now in the prepare command of the Execution settings), blockedCommands (now in the Execution settings), author (now prompt text), extra;')
  })
})

describe('setup', () => {
  it('reads the repository from the GitHub Source and the accounts from their CLIs, skipping the worker shims', async () => {
    const deployment = await resolveDeployment(machine(), { repository: 'acme/widgets', cli: 'gh' }, probe, path)
    expect(deployment).toMatchObject({ repository: 'acme/widgets', github: { cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' } })
    expect(deployment.github).toEqual({ cli: join(dir, 'bin', 'gh'), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' })
    expect(deployment).not.toHaveProperty('feishu')
    // A renamed repository is still resolved by its old name; notifications carry GitHub's current full_name.
    expect(await resolveDeployment(machine(), { repository: 'acme/gadgets', cli: 'gh' }, probe, path))
      .toMatchObject({ repository: 'acme/widgets', repositoryAliases: ['acme/gadgets'] })
  })
  it('rejects absolute and symlinked aliases of a shim as account CLIs', () => {
    const bin = workerBin(machine().stateDir)
    const shim = join(bin, 'gh')
    symlinkSync(shim, join(dir, 'bin', 'agent-alias'))
    for (const name of [shim, 'agent-alias']) expect(() => executable(name, path, bin)).toThrow('not an executable file')
  })
  it('verifies retained aliases after settings switch to the new canonical name, without accepting a reused or inaccessible slug', async () => {
    const current = await resolveDeployment(machine(), { repository: 'acme/widgets', cli: 'gh' }, probe, path)
    expect(current.repositoryAliases).toBeUndefined()
    const lookup = vi.fn<Probe>(async argv => {
      switch (argv[2]) {
        case 'repos/acme/gadgets': return JSON.stringify({ name: 'acme/widgets', push: true })
        case 'repos/acme/reused': return JSON.stringify({ name: 'acme/reused', push: true })
        default: throw new Error('not found')
      }
    })
    const result = await verifyGithubAliases(current, ['Acme/Gadgets', 'acme/gadgets', 'acme/reused', 'acme/unreadable', '../wrong'], lookup)
    expect(result.repositoryAliases).toEqual(['acme/gadgets'])
    expect(lookup.mock.calls.map(([argv]) => argv[2])).toEqual(['repos/acme/gadgets', 'repos/acme/reused', 'repos/acme/unreadable'])
  })
  it('names what setup needs and where it is set', async () => {
    const needs = (place: string, code: string, values: Record<string, unknown>, github: unknown) =>
      expect(resolveDeployment(machine(), github, probe, path)).rejects.toEqual(setupError(place, code, values))
    const repository = 'acme/widgets'
    await needs('github', 'repositoryUnset', {}, { cli: 'gh' })
    await needs('github', 'agentCliUnset', {}, { repository })
    await needs('github', 'agentCliMissing', { output: `${join(dir, 'missing')} is not an executable file` }, { repository, cli: join(dir, 'missing') })
    await needs('github', 'agentCliMissing', { output: 'bin/gh must be a command name or an absolute path' }, { repository, cli: 'bin/gh' })
    await needs('github', 'agentCliSignedOut', {}, { repository, cli: program(join(dir, 'bin', 'gh-broken'), 'exit 1') })
    await needs('github', 'repositoryReadOnly', { account: 'Agent-Bot', repository: 'acme/widgets' }, { repository, cli: gh(join(dir, 'bin', 'gh-reader'), 'Agent-Bot', false) })
    // Signed in, but the account cannot read the repository, or the CLI names no account.
    const unreadable = program(join(dir, 'bin', 'gh-outsider'),
      `case "$*" in\n  "api user") echo '{"login":"Agent-Bot","id":7}' ;;\n  *) echo 'HTTP 404' >&2; exit 1 ;;\nesac`)
    const output = expect.stringContaining('HTTP 404') as unknown
    await needs('github', 'repositoryUnreadable', { account: 'Agent-Bot', repository: 'acme/widgets', output }, { repository, cli: unreadable })
    await needs('github', 'agentCliNoAccount', {}, { repository, cli: program(join(dir, 'bin', 'gh-anonymous'), `echo '{}'`) })
    expect(() => executable('nothing-here', join(dir, 'bin'))).toThrow('nothing-here is not an executable file on PATH')
  })
  it('reads the Feishu bot from a bot-only lark-cli, or finds none when the Feishu Source names no CLI', async () => {
    expect(await resolveFeishuBot(machine(), {}, probe, path)).toBeUndefined()
    expect(await resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).toEqual({ cli: join(dir, 'bin', 'lark-cli'), appId: 'cli_bot', brand: 'lark', botId: 'ou_bot', name: 'Widgets Bot' })
    const refuses = async (code: string, values: Record<string, unknown> = {}) => expect(resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).rejects.toEqual(setupError('feishu', code, values))
    program(join(dir, 'bin', 'lark-cli'), lark({ identities: { bot: { status: 'ready' } } }))
    await refuses('feishuNoApp')
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'missing' } } }))
    await refuses('feishuBotNotReady', { app: 'cli_bot', status: 'missing' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'off'))
    await refuses('feishuUserIdentity', { mode: 'off' })
    program(join(dir, 'bin', 'lark-cli'), lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'bot', { code: 0, data: {} }))
    await refuses('feishuNoBot')
    program(join(dir, 'bin', 'lark-cli'), 'echo "not configured" >&2; exit 1')
    await refuses('feishuCliFailed', { output: expect.stringContaining('not configured') })
  })
})
