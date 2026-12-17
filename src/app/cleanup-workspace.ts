import { execFile } from 'node:child_process'
import { dirname } from 'node:path'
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
  preview: boolean; prs: Pull[]; removed: string[]; fingerprint?: string; workspaceRemoved?: boolean; recovery?: string
}
const size = z.number().int().nonnegative()
const reply = z.object({ ok: z.boolean(), reason: z.string().optional(), bytes: size, totalBytes: size,
  recovery: z.string().min(1).optional(), recovered: z.boolean().optional(), missing: z.boolean().optional(), intact: z.boolean().optional(), fingerprint: z.string().min(1).optional(), targets: z.array(z.string()),
  removed: z.array(z.string()).optional(), done: z.boolean().optional() })

/** The helper checks Git and the filesystem before requesting permission for exactly one mutation. */
export function invokeWorkspace(script: string, request: WorkspaceRequest, stateDir: string, allow: () => boolean): Promise<z.infer<typeof reply>> {
  return new Promise((resolve, reject) => {
    let ready = false, approved = false, prefix = ''
    const child = execFile('python3', ['-E', '-s', '-B', script], { cwd: dirname(script), timeout: 180_000, maxBuffer: 1024 * 1024,
      env: { ...scrubbedParentEnv(), ...workerEnvironment(stateDir), GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' } }, (error, output) => {
      if (error) return reject(new Error('Workspace inspection unavailable'))
      try {
        const result = reply.parse(JSON.parse(ready ? output.slice('READY\n'.length) : output))
        if (!request.preview && !approved && result.ok) throw new Error('Missing confirmation')
        resolve(result)
      } catch { reject(new Error('Invalid workspace response')) }
    })
    const input = child.stdin!
    input.on('error', () => { /* The exit callback reports a closed or failed helper. */ })
    input.write(JSON.stringify({ ...request, confirm: !request.preview }) + '\n')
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
