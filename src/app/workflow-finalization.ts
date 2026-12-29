import { execFile } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { latestAssignment, type Ticket, type TicketOutcome } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import { grant, type installWorkflowEvents, type WorkflowInfo } from './workflow-events.ts'

type Observer = ReturnType<typeof installWorkflowEvents>
export interface Finalization extends WorkflowInfo {
  grant: string
  readyAt?: string
  endedAt?: string
  outcome?: TicketOutcome
  missingTail: boolean
}

// Python itself can exit 2 before running the helper. Require its explicit receipt.
const REJECTED = { code: 2, receipt: 'workflow:rejected' }
export const pendingKey = (fact: Pick<Finalization, 'ticket' | 'segment' | 'grant'>) =>
  KV.workflow.pending(`${fact.ticket}:${fact.segment}:${fact.grant}`)

/** Only new work read on this Assignment starts another segment. */
export function followupSegment(assignment: string, input: Ticket['inputs'][number]) {
  if (input.kind === 'trigger' && !input.context && input.readAt && input.deliveredTo === assignment) {
    return { segment: `${assignment}-${input.id}`, dispatchedAt: input.at, startedAt: input.readAt }
  }
}

const failure = (id: string) => console.warn(`SuperAgent: workflow finalization pending for ${id}`)

function readThrough(ticket: Ticket, assignment: string) {
  return 1 + ticket.inputs.findLastIndex(input => input.kind === 'trigger' && !!input.readAt && input.deliveredTo === assignment)
}

/** Workspace registration and projections are small, single-link snapshots, never streams. */
export function readWorkflowFile(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error('Invalid workspace file')
    const bytes = Buffer.allocUnsafe(stat.size)
    if (readSync(fd, bytes) !== bytes.length || fstatSync(fd).ctimeMs !== stat.ctimeMs) throw new Error('Changed workspace file')
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } finally { closeSync(fd) }
}

function registration(directory: string, ticket: string) {
  const read = (name: string) => readWorkflowFile(join(directory, name))
  const out = join(directory, 'observability')
  if (lstatSync(join(out, '.git'), { throwIfNoEntry: false }) || /^Ticket `([^`\n]+)`，分支 /m.exec(read('TICKET.md'))?.[1] !== ticket) return false
  return read('.repos.tsv').split(/\r?\n/).filter(Boolean).every(row => {
    const fields = row.split('\t'), location = fields[2]
    if (fields.length !== 5 || !location) return false
    const path = resolve(directory, location), repo = existsSync(path) ? realpathSync(path) : path
    return repo !== out && !out.startsWith(repo + sep) && !repo.startsWith(out + sep)
  })
}

export function workflowPermission(directory: string, ticket: string, work = join(homedir(), 'Projects', 'home-repo', 'work')) {
  const parent = dirname(directory)
  if (parent !== work && (dirname(parent) !== work || !/^\d{8}$/.test(parent.slice(work.length + 1)))) return
  if (realpathSync(directory) !== directory) return
  const token = grant(join(directory, 'observability'), ticket)
  if (token && registration(directory, ticket)) return token
}

/** Host-owned facts only. Never discover a program or a historical ticket under work/. */
export class WorkflowFinalizer {
  private readonly home = join(homedir(), 'Projects', 'home-repo')
  private readonly work = join(this.home, 'work')
  private readonly timers = new Set<NodeJS.Timeout>()
  constructor(private readonly store: Store, private readonly signal: AbortSignal) {
    signal.addEventListener('abort', () => { for (const timer of this.timers) clearTimeout(timer) }, { once: true })
    for (const key of store.keys(KV.workflow.pending)) {
      try {
        const fact = store.get(key)
        if (fact && pendingKey(fact) === key) this.project(fact)
      } catch { failure(key) }
    }
  }

  /** A later ready can supersede queued inputs while Debug is off. Only advance
   * an existing exclusion cursor: no grant, timestamps or events are collected. */
  excludeDelivered(ticket: Ticket) {
    try {
      const closed = this.store.get(KV.workflow.closed(ticket.id))
      if (!closed || closed.assignment !== latestAssignment(ticket)?.id) return
      const inputs = readThrough(ticket, closed.assignment)
      if (inputs > closed.inputs) this.store.set(KV.workflow.closed(ticket.id), { ...closed, inputs })
    } catch { failure(ticket.id) }
  }

  info(ticket?: Ticket): WorkflowInfo | undefined {
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket?.execution || !assignment || ticket.releaseId) return
    const { directory, root } = ticket.execution
    const base = { ticket: ticket.id, segment: assignment.id, directory, dispatchedAt: assignment.createdAt, startedAt: assignment.startedAt }
    // Non-Home installations continue to support the existing standalone event sink.
    if (root !== this.work && !directory.startsWith(this.work + sep)) return base
    try {
      const token = this.permission(directory, ticket.id)
      if (!token) return
      const closed = this.store.get(KV.workflow.closed(ticket.id))
      if (closed?.assignment === assignment.id) {
        // A followed PR can keep the same Assignment alive across several real inputs.
        for (const input of ticket.inputs.slice(closed.inputs)) {
          const next = followupSegment(assignment.id, input)
          if (next) return { ...base, ...next, grant: token.id, afterClosure: true }
        }
        return
      }
      return { ...base, grant: token.id, afterClosure: !!closed }
    } catch { return }
  }

  authorized(info: WorkflowInfo) {
    return !!info.grant && this.permission(info.directory, info.ticket)?.id === info.grant
  }

  private permission(directory: string, ticket: string) {
    return workflowPermission(directory, ticket, this.work)
  }

  /** Called inside the same savepoint as the report/end. Both callbacks see the complete Ticket. */
  terminal(observer: Observer, ticket: Ticket, info: WorkflowInfo, ready: boolean) {
    if (!info.grant) return
    try {
      const assignment = latestAssignment(ticket)!, { report } = assignment, end = ticket.ended
      const readyAt = report?.state === 'ready' && (ready || end?.at === report.at) ? report.at : undefined
      const fact: Finalization = { ...info, grant: info.grant, readyAt, endedAt: end?.at, outcome: end?.outcome,
        missingTail: !!readyAt || report?.state === 'dropped' }
      this.store.atomic(() => {
        this.store.set(pendingKey(fact), fact)
        // A follow-up may already be queued but not taken into a Worker step yet.
        this.store.set(KV.workflow.closed(ticket.id), { assignment: assignment.id, inputs: readThrough(ticket, assignment.id) })
        this.store.afterCommit(() => {
          if (readyAt) observer.record(info, 'ticket.ready', { at: readyAt, status: 'ready' })
          if (end) observer.record(info, 'ticket.ended', { at: end.at, status: end.outcome })
          this.finish(observer, fact)
        })
      })
    } catch { failure(info.ticket) }
  }

  private finish(observer: Observer, fact: Finalization) {
    const release = observer.retainReport(fact, () => {
      clearTimeout(timer)
      this.timers.delete(timer)
      fact.missingTail = false
      this.store.set(pendingKey(fact), fact)
      this.project(fact)
    })
    if (!release) return this.project(fact)
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      release()
      this.project(fact)
    }, 1000)
    this.timers.add(timer)
  }

  private interpreter() {
    for (const entry of (process.env.PATH ?? '').split(delimiter)) {
      if (!isAbsolute(entry)) continue
      try {
        const file = realpathSync(join(entry, 'python3'))
        if (file.startsWith(this.work + sep) || !lstatSync(file).isFile()) continue
        accessSync(file, constants.X_OK)
        return file
      } catch { /* Not an executable on the host PATH. */ }
    }
    throw new Error('Host Python unavailable')
  }

  private project(fact: Finalization) {
    const { directory, ticket, ...fields } = fact
    const key = pendingKey(fact)
    if (this.signal.aborted) return
    try {
      if (!this.authorized(fact)) return this.store.delete(key)
      const scripts = join(this.home, '.agents/skills/engineering-observability/scripts')
      // Legacy Home checkouts have only the three entry points. Check every
      // companion present, including the review policy used for v2 replay.
      const companions = ['episodes.py', 'receipts.py', 'review_facts.py', 'progress.py', 'delegation.py', '../../pr-description/scripts/delivery.py']
      for (const name of ['finalize.py', 'observe.py', 'aggregate.py', ...companions]) {
        const file = join(scripts, name)
        const stat = lstatSync(file, { throwIfNoEntry: false })
        if (!stat && companions.includes(name)) continue
        if (!stat?.isFile() || stat.nlink !== 1 || realpathSync(file) !== file) throw new Error('Untrusted helper')
      }
      const python = this.interpreter()
      execFile(python, ['-IBS', join(scripts, 'finalize.py'), JSON.stringify({ ticket, ...fields })], {
        cwd: directory, timeout: 30_000, signal: this.signal, maxBuffer: 4096,
        env: { DSH_SUPERAGENT_DIR: directory, DSH_SUPERAGENT_TICKET: ticket },
      }, (error, output) => {
        if (this.signal.aborted) return
        try {
          if (!error || (error.code === REJECTED.code && output.trim() === REJECTED.receipt)) this.store.delete(key)
          else failure(key)
        } catch { failure(key) }
      })
    } catch { failure(key) }
  }
}
