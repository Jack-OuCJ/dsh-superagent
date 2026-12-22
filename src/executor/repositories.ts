/** Home Repo's per-ticket attachment list. Never search other tickets or the main checkouts. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/errors.ts'
import { executionBranch, type Execution } from '../core/model.ts'
import { runAsWorker, verifyDirectory } from '../infra/environment.ts'
import { sameName } from '../infra/text.ts'

export interface Repository {
  name: string
  cwd: string
  branch: string | null
  delivery: string
}

async function entry(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

export async function hasRegistry(directory: string): Promise<boolean> {
  return (await entry(join(directory, '.repos.tsv')))?.isFile() === true
}

/** Both work/<ticket> and work/<YYYYMMDD>/<ticket> are in use. */
export async function homeRoot(directory: string): Promise<string | undefined> {
  const parent = dirname(resolve(directory))
  const work = /^\d{8}$/.test(basename(parent)) ? dirname(parent) : parent
  const home = dirname(work)
  return basename(work) === 'work' && await entry(join(home, '.git')) ? home : undefined
}

/** The Home index corroborates identities, but only the ticket registry attaches a project. */
async function sourcePaths(root: string, signal: AbortSignal) {
  const sources = new Map<string, string>()
  const home = await homeRoot(root)
  if (!home) return sources
  const file = join(home, 'repos', 'README.md')
  if (!(await entry(file))?.isFile()) return sources
  for (const row of (await readFile(file, { encoding: 'utf8', signal })).split('\n')) {
    if (!row.startsWith('|')) continue
    const [, name, , path] = row.split('|').map(cell => cell.trim().replaceAll('`', ''))
    if (name && path && (isAbsolute(path) || path.startsWith('~/'))) sources.set(name, path.startsWith('~/') ? join(homedir(), path.slice(2)) : path)
  }
  return sources
}

/** A local directory must not inherit the rules and skills of an enclosing Git project. */
async function checkLocal(cwd: string): Promise<void> {
  for (let path = cwd; ; path = dirname(path)) {
    if (await entry(join(path, '.git'))) throw new Error(`Local registration ${cwd} belongs to Git project ${path}`)
    if (path === dirname(path)) return
  }
}

/** Re-read on every lookup, including after prepare-workspace add, cold resume and relocation. */
export async function repositories(ctx: Context, execution: Execution, signal: AbortSignal, environment: () => NodeJS.ProcessEnv): Promise<Repository[]> {
  const root = await realpath(execution.directory)
  if (!await hasRegistry(root)) throw new Error(`No regular .repos.tsv in ${root}; check the ticket workspace`)
  const rows = await readFile(join(root, '.repos.tsv'), { encoding: 'utf8', signal })
  const sources = await sourcePaths(root, signal)
  const result: Repository[] = []
  for (const row of rows.split(/\r?\n/)) {
    if (!row) continue
    const fields = row.split('\t')
    const [name, delivery, location, branch, base] = fields
    if (fields.length !== 5 || !name || !delivery || !location || !branch || !base || /[/\\\x00-\x1f]/.test(name) || name === '.' || name === '..') {
      throw new Error('Invalid .repos.tsv row; check the ticket workspace')
    }
    const local = delivery === '本地目录，直接修改'
    if (local ? !isAbsolute(location) || branch !== '—' || base !== '—'
      : !['PR', '本地分支'].includes(delivery) || location !== name || branch !== executionBranch(execution)) {
      throw new Error(`Invalid location or ticket branch for ${name}`)
    }
    const path = resolve(root, location)
    const cwd = await realpath(path)
    const source = sources.get(name)
    if (!(await stat(cwd)).isDirectory() || cwd !== path || cwd === root) throw new Error(`Invalid repository directory: ${path}`)
    if (result.some(repo => repo.name === name || repo.cwd === cwd)) throw new Error(`Duplicate repository registration: ${name}`)
    if (local) {
      await checkLocal(cwd)
      if (source && await realpath(source) !== cwd) throw new Error(`Local directory differs from the Home index for ${name}`)
    } else {
      const git = await runAsWorker(ctx.subprocess, ['git', 'rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir', '--abbrev-ref', 'HEAD'], cwd,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]), environment())
      const [top, gitDir, common, current] = git.trimEnd().split(/\r?\n/)
      if (!gitDir || !common || top !== cwd || current !== branch || !(await entry(join(cwd, '.git')))?.isFile()) {
        throw new Error(`Expected a worktree at ${cwd} on ${branch}; found ${top} on ${current}`)
      }
      if (source) {
        const expected = await runAsWorker(ctx.subprocess, ['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], source,
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]), environment())
        if (await realpath(common) !== await realpath(expected.trimEnd())) throw new Error(`Worktree differs from the Home index for ${name}`)
      }
      const backlink = await readFile(join(gitDir, 'gitdir'), { encoding: 'utf8', signal })
      if (resolve(gitDir, backlink.trimEnd()) !== join(cwd, '.git')) throw new Error(`Git worktree registration does not point back to ${cwd}`)
      // A multi-project ticket root need not have a Git config of its own.
      await verifyDirectory(cwd, ctx.subprocess, signal, environment())
    }
    result.push({ name, cwd, delivery, branch: local ? null : branch })
  }
  return result
}

function matchesOrigin(urls: string, repository: string): boolean {
  return urls.replace(/\r?\n$/, '').split(/\r?\n/).every(url => {
    const name = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1]
    return name && sameName(name, repository)
  })
}

interface ArtifactProof { artifact: string; fingerprint: string }
const refusal = (reason: string) => new UserError('notAdmissible', { reason })

/** Only a check of the target file can invalidate evidence, not an unrelated workspace failure. */
export class ArtifactMismatch extends UserError {
  constructor(reason: string) { super('notAdmissible', { reason }) }
}

async function verifyArtifact(cwd: string, { artifact, fingerprint }: ArtifactProof, signal: AbortSignal): Promise<void> {
  const path = resolve(cwd, artifact)
  const invalid = new ArtifactMismatch('Local artifact must be a readable, unchanged regular file inside its registration, without symlinks')
  if (isAbsolute(artifact) || artifact.split(/[/\\]/).includes('..') || !path.startsWith(cwd + sep)) throw invalid
  try {
    if (await realpath(path) !== path || !(await lstat(path)).isFile()) throw invalid
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      // Pin the open file and reject replacement or edits during hashing, including through a changed parent directory.
      const opened = await file.stat({ bigint: true })
      const checkPath = async () => {
        const current = await lstat(path, { bigint: true })
        if (!opened.isFile() || current.dev !== opened.dev || current.ino !== opened.ino || current.ctimeNs !== opened.ctimeNs
          || await realpath(path) !== path) throw invalid
      }
      await checkPath()
      const hash = createHash('sha256')
      for await (const chunk of file.createReadStream({ signal, autoClose: false })) hash.update(chunk)
      await checkPath()
      signal.throwIfAborted()
      if (hash.digest('hex') !== fingerprint.toLowerCase()) throw new ArtifactMismatch('Local artifact fingerprint does not match its SHA-256')
    } finally { await file.close() }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof UserError) throw error
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw invalid
    throw refusal('Unable to verify local artifact')
  }
}

/** Registration proves workspace identity, not GitHub authorization. Check effective URLs after Git rewrites. */
export async function verifyDeliveryRepository(ctx: Context, execution: Execution, signal: AbortSignal, environment: () => NodeJS.ProcessEnv,
  repository: string, artifact?: ArtifactProof): Promise<void> {
  const attached = await repositories(ctx, execution, signal, environment)
  if (!repository.includes('/')) {
    const local = attached.find(repo => repo.delivery !== 'PR' && repo.name === repository)
    if (local) {
      if (artifact) await verifyArtifact(local.cwd, artifact, signal)
      return
    }
  } else {
    if (artifact) throw refusal('Local artifact proof cannot be used with a GitHub repository')
    for (const repo of attached) {
      if (repo.delivery !== 'PR') continue
      const getUrls = (...args: string[]) => runAsWorker(ctx.subprocess, ['git', 'remote', 'get-url', ...args, '--all', 'origin'], repo.cwd,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]), environment())
      if (matchesOrigin(await getUrls(), repository) && matchesOrigin(await getUrls('--push'), repository)) return
    }
  }
  throw refusal(`Not a registered delivery repository: ${repository}`)
}

export async function delegatedRepository(ctx: Context, execution: Execution, cwd: string, signal: AbortSignal, environment: () => NodeJS.ProcessEnv): Promise<Repository> {
  const target = await realpath(cwd)
  const repo = (await repositories(ctx, execution, signal, environment)).find(item => item.cwd === target)
  if (!repo) throw new Error(`Not a registered repository root: ${cwd}. Use repository_context to check the ticket's directories.`)
  return repo
}

/** Return only the selected project's rules, including both names when one links to the other. */
export async function projectRules(cwd: string, signal: AbortSignal) {
  const rules = []
  for (const name of ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md']) {
    const path = join(cwd, name)
    if (!await entry(path)) continue
    const actual = await realpath(path)
    if (!actual.startsWith(cwd + sep) || !(await stat(actual)).isFile()) throw new Error(`Invalid project instruction file: ${path}`)
    rules.push({ path, content: await readFile(actual, { encoding: 'utf8', signal }) })
  }
  return rules
}
