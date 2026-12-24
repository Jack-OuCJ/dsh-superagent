import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import SkillRegistry, { type SkillCandidate } from '@deepseek-ai/dsh-skill'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerRepositoryContext, sharedSkills } from '../src/app/repository-context.ts'
import { delegatedRepository, homeRoot, projectRules, repositories } from '../src/executor/repositories.ts'

const signal = new AbortController().signal
let home: string, workspace: string, registry: string, project: string, local: string
const execution = () => ({ directory: workspace, name: 'task-123', branch: 'agent/task', assignment: '' })
const row = 'one\tPR\tone\tagent/task\torigin/main @ 123\n'
const localRow = () => `two\t本地目录，直接修改\t${local}\t—\t—\n`
const ctx = new Context()
const spawn = vi.fn(() => ({ done: Promise.resolve({ exitCode: 0 }), collected: {
  stdout: { readFrom: () => ({ text: `${project}\n${home}/.git\n${home}/.git\nagent/task\n` }) },
} }))
ctx.reflect.provide('subprocess', { spawn, supportsLocalExecutionEnv: true })
const environment = () => ({ GIT_CONFIG_GLOBAL: join(home, 'worker-gitconfig'), GIT_DIR: undefined })

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'ticket-home-')))
  workspace = join(home, 'work', '20261212', 'task-123')
  project = join(workspace, 'one')
  registry = join(workspace, '.repos.tsv')
  local = await realpath(await mkdtemp(join(tmpdir(), 'local project-')))
  await mkdir(project, { recursive: true })
  await mkdir(join(home, '.git'))
  await writeFile(join(project, '.git'), 'gitdir: fixture')
  await writeFile(join(home, '.git', 'gitdir'), join(project, '.git'))
  await writeFile(registry, row)
})
afterEach(async () => {
  await rm(home, { recursive: true })
  await rm(local, { recursive: true })
})

it('refreshes only this ticket after add and resume, including local directories and both Home layouts', async () => {
  expect(await homeRoot(workspace)).toBe(home)
  expect(await homeRoot(join(home, 'work', '20261212'))).toBe(home)
  expect(await homeRoot(local)).toBeUndefined()
  expect(await repositories(ctx, execution(), signal, environment)).toEqual([{ name: 'one', cwd: project, delivery: 'PR', branch: 'agent/task' }])
  expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ cwd: project, env: environment(), argv: ['git', 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir', '--abbrev-ref', 'HEAD'] }))
  await expect(delegatedRepository(ctx, execution(), local, signal, environment)).rejects.toThrow('Not a registered')
  await writeFile(registry, row + localRow())
  expect(await delegatedRepository(ctx, execution(), local, signal, environment)).toEqual({ name: 'two', cwd: local, delivery: '本地目录，直接修改', branch: null })
  await mkdir(join(project, 'src'))
  await expect(delegatedRepository(ctx, execution(), join(project, 'src'), signal, environment)).rejects.toThrow('Not a registered')
  spawn.mockReturnValueOnce({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: `${project}\n${home}/.git\n${home}/.git\nmain\n` }) } } })
  await expect(repositories(ctx, execution(), signal, environment)).rejects.toThrow('on main')
  await writeFile(join(home, '.git', 'gitdir'), join(local, '.git'))
  await expect(repositories(ctx, execution(), signal, environment)).rejects.toThrow('point back')
  await writeFile(registry, localRow())
  await mkdir(join(local, '.git'))
  await expect(repositories(ctx, execution(), signal, environment)).rejects.toThrow('belongs to Git')
})

it('rejects malformed, duplicate, relocated, wrong-branch and symlinked worktree entries', async () => {
  await symlink(local, join(workspace, 'alias'), 'dir')
  for (const bad of ['bad', row + row, row.replace('\tone\t', '\t../one\t'), row.replace('agent/task', 'main'), row.replaceAll('one', 'alias')]) {
    await writeFile(registry, bad)
    await expect(repositories(ctx, execution(), signal, environment)).rejects.toThrow(/Invalid|Duplicate/)
  }
})

it('rejects a different Git repository on the same ticket branch and redirected local directories', async () => {
  await mkdir(join(home, 'repos'))
  await writeFile(join(home, 'repos', 'README.md'), `| \`one\` | Project | \`${local}\` | local |\n`)
  spawn.mockImplementationOnce(spawn.getMockImplementation()!)
  spawn.mockReturnValueOnce({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: local }) } } })
  await expect(repositories(ctx, execution(), signal, environment)).rejects.toThrow('Worktree differs')
  const alias = join(home, 'alias')
  await symlink(local, alias, 'dir')
  await writeFile(registry, localRow().replace(local, alias))
  await expect(repositories(ctx, execution(), signal, environment)).rejects.toThrow('Invalid repository directory')
})

it('refuses a registered worktree with its own credential helper before delegation', async () => {
  spawn.mockImplementationOnce(spawn.getMockImplementation()!)
  spawn.mockReturnValueOnce({ done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text: 'worktree\0credential.helper\nother\0' }) } } })
  await expect(delegatedRepository(ctx, execution(), project, signal, environment)).rejects.toThrow('sets credential.helper')
})

it('rejects unknown or missing repository names with only current ticket choices, never paths', async () => {
  let invoke!: (args: { repository?: string; skill?: string }) => Promise<unknown>
  registerRepositoryContext(ctx, (_name, _description, schema, execute) => {
    invoke = args => execute(schema.parse(args), signal)
  }, {} as Agent, execution, environment)
  await writeFile(registry, row + localRow())
  await expect(invoke({ repository: local })).rejects.toThrow(/^Choose a registered repository by exact name for this ticket: \["one","two"\]$/)
  await writeFile(registry, row)
  await expect(invoke({ skill: 'lint' })).rejects.toThrow(/^Choose a registered repository by exact name for this ticket: \["one"\]$/)
  await writeFile(registry, localRow().replace(/^two/, 'x'.repeat(513)))
  await expect(invoke({ repository: 'one' })).rejects.toThrow(/^Call repository_context with \{\} to list registered names for this ticket\.$/)
  await writeFile(registry, '')
  await expect(invoke({ repository: 'one' })).rejects.toThrow(/^No repositories registered for this ticket\. Confirm an authorized attachment before retrying\.$/)
  expect(await invoke({})).toEqual({ repositories: [] })
})

it('reports existing instruction names and rejects rules pointing outside the project', async () => {
  const path = join(project, 'AGENTS.md')
  await writeFile(path, 'one')
  await symlink(path, join(project, 'CLAUDE.md'))
  expect(await projectRules(project, signal)).toEqual([{ path, content: 'one' }, { path: join(project, 'CLAUDE.md'), content: 'one' }])
  await symlink(registry, join(project, 'AGENTS.local.md'))
  await expect(projectRules(project, signal)).rejects.toThrow('Invalid project instruction')
})

it('keeps project > Home > user in a real scoped DSH registry without publishing project bodies or overriding ticket skills', async () => {
  await ctx.plugin(SkillRegistry)
  const preset = {}, worker = {} as Agent
  const scoped = createScope(ctx, worker, { parent: preset })
  const filesystem = createScope(ctx, preset)
  const load = vi.fn(async (skill: SkillCandidate) => ({ ...skill, content: `body from ${skill.path}` }))
  const file = (dir: string, name: string, modelInvocable = true): SkillCandidate => ({ name, description: name, provider: 'files',
    path: join(dir, name), source: dir === 'user' ? 'user-agents' : 'project-agents', rank: dir === 'user' ? 500 : 200,
    locator: name, invocation: { userInvocable: true, modelInvocable }, resourceBase: { kind: 'directory', path: dir } })
  filesystem.ctx.get('skills')!.registerProvider(() => ({ name: 'files', get: load,
    async list({ cwd }) {
      return [file('user', 'lint'), file('user', 'check'), file('user', 'global'),
        ...cwd === home ? [file(home, 'check'), file(home, 'lint')] : [],
        ...cwd === project ? [file(project, 'lint'), file(project, 'private', false), file(project, 'one-only'), file(project, 'dsh-superagent-github')] : []]
    },
  }))
  const skills = scoped.ctx.get('skills')!
  skills.register({ name: 'dsh-superagent-github', source: 'runtime', content: 'ticket', description: 'operations' })
  skills.registerProvider(() => sharedSkills(skills, worker, home, workspace))
  await writeFile(registry, row + localRow())
  await writeFile(join(project, 'AGENTS.md'), 'only one')
  let invoke!: (args: { repository?: string; skill?: string }) => Promise<unknown>
  registerRepositoryContext(ctx, (name, _description, schema, execute) => {
    expect(name).toBe('repository_context')
    invoke = args => execute(schema.parse(args), signal)
  }, worker, execution, environment)
  expect(await invoke({})).toMatchObject({ repositories: [{ cwd: project }, { cwd: local }] })
  expect(await invoke({ repository: 'one' })).toMatchObject({ rules: [{ content: 'only one' }] })
  expect(load).not.toHaveBeenCalled()
  for (const [repository, skill, dir] of [['one', 'lint', project], ['two', 'lint', home], ['one', 'check', home], ['two', 'global', 'user']] as const) {
    expect(await invoke({ repository, skill })).toMatchObject({ skill: { content: `body from ${join(dir, skill)}`, resourceBase: { path: dir } } })
  }
  expect(await invoke({ repository: 'one', skill: 'dsh-superagent-github' })).toMatchObject({ skill: { content: 'ticket' } })
  await expect(invoke({ repository: 'one', skill: 'private' })).rejects.toThrow('unavailable')
  await expect(invoke({ repository: 'two', skill: 'one-only' })).rejects.toThrow('unavailable')
  await expect(invoke({ repository: 'other' })).rejects.toThrow('registered')
  expect((await ctx.skills.get('check', { cwd: project, scope: preset }))?.source).toBe('user-agents')
  await scoped.dispose()
  expect((await ctx.skills.get('check', { cwd: project, scope: worker }))?.source).toBe('user-agents')
  await filesystem.dispose()
})
