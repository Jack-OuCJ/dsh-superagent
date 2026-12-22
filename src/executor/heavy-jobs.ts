import type { ToolDispatchExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { Store } from '../app/store.ts'
import { UserError } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Jobs } from './background.ts'

type Kind = 'build' | 'suite' | 'gui' | 'web'

/** Recognise standard launchers, not words in prose, filenames or a query's arguments. */
function workload(command: string): Kind | undefined {
  const declared = /^\s*# superagent:(build|suite|gui|web)\s*\r?\n/.exec(command)?.[1] as Kind | undefined
  // Shell text can itself contain examples of commands. Mask literal bodies before splitting launchers.
  const script = command.replace(/<<-?[ \t]*(['"]?)([^\s'";<>|&]+)\1(?=\s|$)[^\n]*\n[\s\S]*?^\t*\2\r?$/gm, ' ')
    .replace(/'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[;&|]/g, 'arg')
  for (const part of script.split(/[;&|\n]/)) {
    const line = part.trim().replace(/^(?:(?:[\w_]+=\S+|env|exec|corepack|npx|uv run)\s+)+/, '')
      .replace(/^(?:\S*\/)?(?:pnpm|npm|yarn|bun)(?:\s+(?:-r|--recursive|(?:-C|--dir|--filter)\s+\S+))*\s+(?:(?:run|exec)\s+)?/, '')
      .replace(/^(?:\S*\/)/, '')
    if (/\s(?:--help|--version|-h)(?:\s|$)/.test(line)) continue
    if (/^(?:dev:web|dsh web)(?:\s|$)/.test(line)) return 'web'
    if (/^(?:playwright test|cypress run|(?:test:)?(?:gui|e2e))(?:\s|:|$)/.test(line)) return 'gui'
    if (/^(?:build|tsdown|tsc (?:-b|--build)|(?:cargo|go|vite|docker|make) build)(?:\s|:|$)/.test(line)) return 'build'
    const suite = line.replace(/^python3? -m pytest\b/, 'pytest')
      .replace(/\s+(?:--(?:maxWorkers|minWorkers|config|reporter|pool|root|timeout|environment|workers|mode|junitxml)|-[cnj])\s+\S+/g, '')
      .replace(/\s+-\S+/g, '')
    if (/^(?:vitest(?: run)?|jest|pytest|test(?::[\w-]+)?|check|(?:cargo|make) test|go test \.\/\.\.\.)$/.test(suite)) return 'suite'
  }
  return declared
}

export const HEAVY_JOB_GUIDANCE = `Start heavy shell commands (including custom scripts) with a separate comment line: # superagent:build, # superagent:suite (full tests), # superagent:gui or # superagent:web (isolated server). One job per Worker tree; the host queues and resumes automatically. Keep servers attached; only their GUI checks share the slot.`

export interface HeavyLease { kind: Kind; ticket: string; assignment: string; owner: string; jobId?: string }

/** One outstanding request per Ticket tree. Resolving a waiter hands off the slot before its continuation runs. */
export class HeavyJobs {
  private readonly active = new Map<Kind, HeavyLease>()
  private readonly queue = new Map<string, () => void>()

  private restored = false

  constructor(private readonly registry: () => Jobs | undefined, private readonly lifetime: AbortSignal,
    private readonly store: Pick<Store, 'get' | 'set'>) {}

  // Recover before first admission, not at plugin install: the optional registry may load later.
  private restore() {
    if (this.restored) return
    const leases = this.store.get(KV.executor.heavy) ?? []
    if (leases.length && !this.registry()) throw new Error('Cannot verify previous heavy jobs until the DSH job registry is available')
    for (const lease of leases) this.active.set(lease.kind, lease)
    for (const lease of leases) this.follow(lease)
    this.restored = true
  }

  private save() { this.store.set(KV.executor.heavy, [...this.active.values()]) }

  private acquire(lease: HeavyLease, signal: AbortSignal) {
    const { ticket, kind } = lease
    signal.throwIfAborted()
    this.restore()
    const web = this.active.get('web')
    const companion = kind === 'gui' && web?.assignment === lease.assignment && web.ticket === ticket && !this.active.has('gui')
    if (this.queue.has(ticket) || (!companion && [...this.active.values()].some(item => item.ticket === ticket))) {
      throw new UserError('heavyJobPending')
    }
    if (!this.active.size || companion) { this.active.set(kind, lease); return }
    return new Promise<void>((resolve, reject) => {
      const cancel = () => { this.queue.delete(ticket); reject(signal.reason) }
      signal.addEventListener('abort', cancel, { once: true })
      this.queue.set(ticket, () => {
        signal.removeEventListener('abort', cancel)
        this.queue.delete(ticket)
        this.active.set(kind, lease)
        resolve()
      })
    })
  }

  // Job waits consume Worker notifications. Subscribe instead, then check for an exit before subscription.
  private follow(lease: HeavyLease) {
    const { kind, owner, jobId } = lease
    const jobs = this.registry()
    const release = () => {
      if (this.lifetime.aborted || this.active.get(kind) !== lease) return
      this.active.delete(kind)
      this.save()
      if (!this.active.size) this.queue.values().next().value?.()
    }
    if (!jobs) {
      if (jobId) throw new Error('Cannot verify background work without the DSH job registry')
      return release()
    }
    const check = () => {
      if (jobs.list(owner).some(job => job.owner === owner && ['running', 'stopping'].includes(job.status)
        // A reload or a lost tool result can precede publication of the registry id.
        && (jobId ? job.id === jobId : workload(job.label ?? '') === kind))) return
      unsubscribe()
      this.lifetime.removeEventListener('abort', unsubscribe)
      release()
    }
    const unsubscribe = jobs.events.subscribe({ owner }, event => {
      if (event.type === 'settled' || event.type === 'removed') check()
    })
    this.lifetime.addEventListener('abort', unsubscribe, { once: true })
    check()
  }

  async execute(ticket: string, exec: ToolDispatchExecution, current: () => string | undefined, next: () => Promise<ToolExecutionResult>) {
    const command = (exec.arguments as { command?: unknown })?.command
    const kind = typeof command === 'string' && workload(command)
    if (!kind || !exec.agent) return next()
    const assignment = current()
    if (!assignment) throw new UserError('assignmentEnded')
    const signal = AbortSignal.any([exec.signal, this.lifetime])
    const lease: HeavyLease = { ticket, assignment, kind, owner: exec.agent.id }
    await this.acquire(lease, signal)
    try {
      signal.throwIfAborted()
      if (current() !== assignment) throw new UserError('mandateRevoked')
      this.save()
      const result = await next()
      lease.jobId = (result.value as { jobId?: string })?.jobId
      return result
    } finally {
      if (!this.lifetime.aborted) {
        if (lease.jobId) this.save()
        this.follow(lease)
      }
    }
  }
}
