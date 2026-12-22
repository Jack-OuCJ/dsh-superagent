import { execFile } from 'node:child_process'
import { basename, dirname, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { Ticket } from '../core/index.ts'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { Commands } from '../infra/commands.ts'
import { workerEnvironment } from '../infra/environment.ts'
import { githubThreadTarget } from '../sources/github-channel.ts'
import type { Store } from './store.ts'

interface Pull { repository: string; number: number; mergedHead?: string }
export interface WorkspaceRequest {
  ticket: string; root: string; directory: string; branch: string; action: 'cache' | 'remove'
  preview: boolean; prs: Pull[]; removed: string[]; fingerprint?: string; workspaceRemoved?: boolean; recovery?: string; manual?: true
}
const size = z.number().int().nonnegative()
const cacheRefusal = z.strictObject({ ok: z.literal(false), cacheOnly: z.literal(true), reason: z.string().trim().min(1),
  bytes: z.literal(0), totalBytes: size, targets: z.tuple([]), done: z.literal(false).optional() })
const reply = z.object({ ok: z.boolean(), manual: z.literal(true).optional(), cacheOnly: z.literal(true).optional(), reason: z.string().optional(), bytes: size, totalBytes: size,
  recovery: z.string().min(1).optional(), recovered: z.boolean().optional(), missing: z.boolean().optional(), intact: z.boolean().optional(), fingerprint: z.string().regex(/\S/).optional(), targets: z.array(z.string()),
  targetFingerprints: z.array(z.string().regex(/^[0-9a-f]{64}$/)).optional(),
  removed: z.array(z.string()).optional(), done: z.boolean().optional() })

// This checks the protocol shape. Home still verifies worktree registration and cache contents.
const cachePaths = new Set(['node_modules', '.pytest_cache', '.vite', '.turbo/cache'])
function validCache(request: WorkspaceRequest, result: z.infer<typeof reply>) {
  const { targets, targetFingerprints } = result
  if (targetFingerprints ? targetFingerprints.length !== targets.length : targets.length > 1) return false
  return !result.recovered && !result.recovery && !result.removed?.length
    && !(targets.length && (result.missing || request.preview && result.done))
    && new Set(targets).size === targets.length
    && targets.every(target => {
      if (!target.startsWith(request.directory + sep) || resolve(target) !== target) return false
      const [repo, ...parts] = target.slice(request.directory.length + 1).split(sep)
      return !!repo && /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(repo)
        && !/^(development|observability)$/i.test(repo) && cachePaths.has(parts.join('/'))
    })
}

// Each manual plan ends in the workspace itself; each earlier target is one direct worktree.
function validManual(request: WorkspaceRequest, result: z.infer<typeof reply>) {
  if (result.cacheOnly) return false
  if (!result.ok) return true
  const { targets, targetFingerprints, done, missing, recovered, recovery } = result
  if (!result.fingerprint || targetFingerprints?.length !== targets.length) return false
  if (missing) return request.preview && done && !targets.length && !result.bytes && !result.totalBytes
    && !recovery && !!recovered === !!request.recovery
  const final = targets.length === 1
  return !recovered && !request.workspaceRemoved && done === (!request.preview && final) && !!recovery === final
    && targets.at(-1) === request.directory && new Set(targets).size === targets.length
    && targets.slice(0, -1).every(path => resolve(path) === path && dirname(path) === request.directory)
}

/** The helper checks Git and the filesystem before requesting permission for exactly one mutation. */
export function invokeWorkspace(script: string, request: WorkspaceRequest, stateDir: string, allow: () => boolean): Promise<z.infer<typeof reply>> {
  return new Promise((resolve, reject) => {
    if ((basename(script) === 'manual-workspace.py') !== !!request.manual || request.manual && request.action !== 'remove') {
      throw new Error('Invalid workspace helper')
    }
    let ready = false, approved = false, prefix = ''
    const child = execFile('python3', ['-E', '-s', '-B', script], { cwd: dirname(script), timeout: 180_000, maxBuffer: 1024 * 1024,
      env: { ...scrubbedParentEnv(), ...workerEnvironment(stateDir), GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' } }, (error, output) => {
      if (error) return reject(new Error('Workspace inspection unavailable'))
      try {
        const raw: unknown = JSON.parse(ready ? output.slice('READY\n'.length) : output)
        const result = reply.parse(raw)
        if (request.manual !== result.manual || request.manual && !validManual(request, result)) throw new Error('Invalid manual response')
        if (request.action === 'remove' && result.cacheOnly) cacheRefusal.parse(raw)
        if (request.action === 'cache' && result.ok && !validCache(request, result)) throw new Error('Invalid cache response')
        if (!request.preview && !approved && result.ok) throw new Error('Missing confirmation')
        resolve(result)
      } catch { reject(new Error('Invalid workspace response')) }
    })
    const input = child.stdin!
    input.on('error', () => { /* The exit callback reports a closed or failed helper. */ })
    input.write(JSON.stringify({ ...request, tiered: true, confirm: !request.preview }) + '\n')
    if (request.preview) { input.end(); return }
    child.stdout!.on('data', chunk => {
      if (ready) return
      prefix += String(chunk)
      if (!prefix.includes('\n')) return
      if (prefix !== 'READY\n') { input.end(); return }
      ready = true
      try { approved = allow() } catch { approved = false }
      input.end(approved ? 'GO\n' : 'STOP\n')
    })
  })
}

const closedPull = z.object({ number: z.number(), state: z.literal('closed'), merged: z.boolean(),
  head: z.object({ sha: z.string().regex(/^[\da-f]{40}$/) }), base: z.object({ repo: z.object({ full_name: z.string() }) }) })

/** Verify every bound pull independently, including secondary repositories and the originating review. */
export async function checkedPulls(ticket: Ticket, store: Store, commands: Commands): Promise<Pull[]> {
  const pulls = new Map<string, Pull>()
  const add = (repository: string, number: number) => pulls.set(`${repository.toLowerCase()}#${number}`, { repository, number })
  for (const follow of ticket.follows ?? []) {
    if (!follow.thread.startsWith('github:')) continue
    const thread = store.threads.get(follow.thread)
    const target = githubThreadTarget(follow.thread, commands.deployment, thread)
    if (!target?.number || !follow.closed) throw new Error('Unverified pull')
    add(target.repository, target.number)
  }
  if (ticket.review) add(ticket.review.repository, ticket.review.number)
  for (const channel of ticket.channels) {
    if (channel.source !== 'github') continue
    const thread = store.threads.get(channel.thread)
    const target = githubThreadTarget(channel.thread, commands.deployment, thread)
    if (!target?.number) throw new Error('Unknown GitHub thread')
    if (thread?.meta.isPr !== false) add(target.repository, target.number)
  }
  for (const pull of pulls.values()) {
    const data = await commands.forRepository(pull.repository).api(closedPull, `pulls/${pull.number}`)
    if (data.number !== pull.number || data.base.repo.full_name.toLowerCase() !== pull.repository.toLowerCase()) throw new Error('Wrong pull')
    if (data.merged) pull.mergedHead = data.head.sha
  }
  return [...pulls.values()]
}
