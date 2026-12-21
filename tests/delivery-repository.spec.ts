import { Context } from '@deepseek-ai/cordis'
import { execFile } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { verifyDeliveryRepository } from '../src/executor/repositories.ts'
import { agentVariables } from '../src/infra/environment.ts'
import { localSubprocess } from './fixtures/local-subprocess.ts'

// Real Git worktrees can exceed the default timeout under parallel suite load.
vi.setConfig({ testTimeout: 30_000 })
const ctx = new Context()
ctx.reflect.provide('subprocess', localSubprocess)
let root: string, workspace: string, registry: string
const environment = () => agentVariables(root)
const verify = (repository: string, artifact?: { artifact: string; fingerprint: string }) => verifyDeliveryRepository(ctx,
  { directory: workspace, name: 'task', branch: 'agent/task', assignment: '' }, new AbortController().signal, environment, repository, artifact)

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'delivery-repository-')))
  workspace = join(root, 'task')
  registry = join(workspace, '.repos.tsv')
  await mkdir(workspace)
})
afterEach(async () => { await rm(root, { recursive: true }) })

const exec = promisify(execFile)
async function attach(name: string, url: string, delivery = 'PR') {
  const source = join(root, name), cwd = join(workspace, name)
  const git = (...args: string[]) => exec('git', args, { cwd: root, env: { PATH: process.env.PATH, ...environment() } })
  await git('init', '-q', '-b', 'main', source)
  await git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base')
  await git('-C', source, 'remote', 'add', 'origin', url)
  await git('-C', source, 'worktree', 'add', '-qb', 'agent/task', cwd)
  await appendFile(registry, `${name}\t${delivery}\t${name}\tagent/task\torigin/main @ 123\n`)
  return (...args: string[]) => git('-C', cwd, ...args)
}

it('matches a PR worktree by GitHub origin, not its registration name or a local branch remote', async () => {
  await attach('widgets', 'https://github.com/other/widgets.git')
  await attach('second', 'git@github.com:Acme/widgets.git')
  await attach('third', 'https://github.com/acme/tools', '本地分支')
  await expect(verify('acme/widgets')).resolves.toBeUndefined()
  await expect(verify('acme/widgets', proof)).rejects.toMatchObject({ code: 'notAdmissible' })
  await expect(verify('acme/second')).rejects.toThrow(/registered/)
  await expect(verify('second')).rejects.toThrow(/registered/)
  await expect(verify('third')).resolves.toBeUndefined()
  await expect(verify('acme/tools')).rejects.toThrow(/registered/)
})

it('requires every effective fetch and push URL of the same origin to match on every check', async () => {
  const git = await attach('one', 'https://github.com/acme/widgets')
  await git('remote', 'set-url', '--push', 'origin', 'ssh://git@github.com/acme/widgets.git')
  await expect(verify('acme/widgets')).resolves.toBeUndefined()
  await git('remote', 'set-url', '--add', '--push', 'origin', 'https://github.com.evil.test/acme/widgets')
  await expect(verify('acme/widgets')).rejects.toThrow(/registered/)
  await git('remote', 'set-url', '--delete', '--push', 'origin', 'evil')
  await git('config', 'url.https://github.com/other/.insteadOf', 'https://github.com/acme/')
  await expect(verify('acme/widgets')).rejects.toThrow(/registered/)
  await expect(verify('other/widgets')).rejects.toThrow(/registered/)
})

it('rejects an absent origin, mixed fetch URLs or a changed worktree branch despite a matching push URL', async () => {
  const git = await attach('one', 'https://github.com/acme/widgets')
  await git('remote', 'set-url', '--push', 'origin', 'git@github.com:acme/widgets.git')
  await git('remote', 'set-url', '--add', 'origin', 'https://github.com/other/widgets')
  await expect(verify('acme/widgets')).rejects.toThrow(/registered/)
  await git('remote', 'remove', 'origin')
  await expect(verify('acme/widgets')).rejects.toThrow(/origin/)
  await git('remote', 'add', 'origin', 'https://github.com/acme/widgets')
  await git('switch', '-c', 'unrelated')
  await expect(verify('acme/widgets')).rejects.toThrow(/on unrelated/)
})

const proof = { artifact: 'output/result.bin', fingerprint: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
async function localArtifact() {
  const local = join(root, 'files')
  await mkdir(join(local, 'output'), { recursive: true })
  await writeFile(registry, `manual\t本地目录，直接修改\t${local}\t—\t—\n`)
  await writeFile(join(local, proof.artifact), 'abc')
  return local
}

it('rechecks local artifact bytes and refuses the old SHA-256 even after a same-length edit', async () => {
  const local = await localArtifact()
  await expect(verify('manual', proof)).resolves.toBeUndefined()
  await writeFile(join(local, proof.artifact), 'abd')
  await expect(verify('manual', proof)).rejects.toMatchObject({ code: 'notAdmissible', values: { reason: expect.stringMatching(/fingerprint/) } })
})

it('checks all chunks of a local branch artifact using the million-a SHA-256 test vector', async () => {
  await attach('branch', 'https://github.com/acme/tools', '本地分支')
  await writeFile(join(workspace, 'branch', 'large.bin'), Buffer.alloc(1_000_000, 'a'))
  const fingerprint = 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'
  await expect(verify('branch', { artifact: 'large.bin', fingerprint })).resolves.toBeUndefined()
  await expect(verify('branch', { artifact: 'large.bin', fingerprint: fingerprint.slice(0, 8) })).rejects.toMatchObject({ code: 'notAdmissible' })
})

it('requires a relative regular file under the registration without symlinks, even for matching bytes', async () => {
  const local = await localArtifact()
  await writeFile(join(root, 'outside'), 'abc')
  await symlink(join(local, proof.artifact), join(local, 'shortcut'))
  await symlink(root, join(local, 'redirect'), 'dir')
  for (const artifact of ['../outside', join(local, proof.artifact), 'shortcut', 'redirect/outside', 'output', 'missing']) {
    await expect(verify('manual', { ...proof, artifact }), artifact).rejects.toMatchObject({ code: 'notAdmissible', missing: false })
  }
})

it('accepts a local directory only by its current exact registration name', async () => {
  const local = join(root, 'files')
  await mkdir(local)
  await writeFile(registry, `manual\t本地目录，直接修改\t${local}\t—\t—\n`)
  await expect(verify('manual')).resolves.toBeUndefined()
  await expect(verify('Manual')).rejects.toThrow(/registered/)
  await expect(verify('unknown', proof)).rejects.toMatchObject({ code: 'notAdmissible', values: { reason: expect.stringMatching(/registered/) } })
  await expect(verify('acme/manual')).rejects.toThrow(/registered/)
  await writeFile(registry, '')
  await expect(verify('manual')).rejects.toThrow(/registered/)
})
