/** Deployment authority and execution history outlive the independent review and its Worker. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { z } from 'zod'

const identifier = z.string().min(1)
const repository = z.string().regex(/^[\w.-]+\/[\w.-]+$/)
const settings = z.strictObject({ targets: z.array(z.strictObject({ repository, source: z.enum(['local', 'feishu']),
  actors: z.array(identifier).min(1), target: identifier.regex(/^[\p{L}\p{N}_.-]+$/u), executable: identifier.refine(isAbsolute) })) })
const request = z.object({ ticketId: identifier, triggerId: identifier, receipt: identifier, repository,
  number: z.number().int().positive(), sha: z.string().regex(/^[0-9a-f]{40}$/), source: identifier, actor: identifier,
  at: z.iso.datetime(), receivedAt: z.iso.datetime().optional(), target: z.string() })
const snapshot = z.strictObject({ at: z.iso.datetime(), healthy: z.boolean(), workerFree: z.boolean(), resourceFree: z.boolean() })
export type ReleaseGrant = z.infer<typeof request>
export interface Release extends ReleaseGrant {
  id: string
  status: 'waiting' | 'queued' | 'unknown' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  reason?: string
  checkedAt: string
  persistedAt: string
  reportStatus?: 'sent' | 'dropped'
  reportedAt?: string
  executionId?: string
  commit?: string
  mergedAt?: string
  discoveredAt?: string
  queuedAt?: string
  deploymentTicketId?: string
  startedAt?: string
  snapshot?: z.infer<typeof snapshot>
}
const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
type Withdrawal = Pick<ReleaseGrant, 'repository' | 'number' | 'source' | 'actor' | 'at'> & { ticketId?: string }
const scope = (item: Withdrawal) => digest(item.repository.toLowerCase(), item.number, item.source, item.actor)
const code = (reason: string) => /^[\w.-]{1,64}$/.test(reason) ? reason : 'blocked'

function releases(db: DatabaseSync, id?: string): Release[] {
  const filter = id === undefined ? 'g.ack IS NULL' : 'g.id=?'
  const rows = db.prepare(`SELECT g.value, g.cancelled, g.held, g.ack, e.value AS execution FROM grants g
    LEFT JOIN executions e ON g.execution=e.id WHERE g.value IS NOT NULL AND ${filter}`).all(...id === undefined ? [] : [id])
  return rows.map(row => {
    const item: Release = JSON.parse(String(row.value))
    if (row.execution) Object.assign(item, JSON.parse(String(row.execution)))
    if (row.ack === 'sent' || row.ack === 'dropped') item.reportStatus = row.ack
    if (row.cancelled) return { ...item, status: 'cancelled', reason: String(row.cancelled) }
    if (row.held && (item.status === 'waiting' || item.status === 'queued')) item.reason = String(row.held)
    return item
  })
}

function current(db: DatabaseSync, id: string): Release {
  const item = releases(db, id)[0]
  if (!item) throw new Error('No such release grant')
  return item
}

function cancel(db: DatabaseSync, item: Release, reason: string) {
  if (item.status === 'waiting' || item.status === 'queued') {
    // Freeze this grant's Ticket and facts before another source can resume the shared execution.
    db.prepare('UPDATE grants SET cancelled=?, value=?, execution=NULL WHERE id=?').run(code(reason), JSON.stringify(item), item.id)
  } else if (item.status === 'unknown') {
    db.prepare('UPDATE grants SET withdrawn=? WHERE id=?').run(code(reason), item.id)
  }
}

type Denial = { ok: false; reason: 'invalid' | 'unconfigured' | 'forbidden' | 'ambiguous' | 'replay' | 'revoked' }
type Decision = { ok: true; id: string } | Denial

/** Local authority belongs to the runtime user or root, never a shared writable file or directory. */
function trusted(info: Stats, ancestor = false) {
  return (info.uid === process.getuid?.() || info.uid === 0) && (!(info.mode & 0o022) || (ancestor && !!(info.mode & 0o1000)))
}
function checkDirectory(directory: string) {
  const root = realpathSync(directory)
  for (let path = root; ; path = dirname(path)) {
    const info = lstatSync(path)
    if (!info.isDirectory() || !trusted(info, path !== root)) throw new Error('Unsafe release directory')
    if (dirname(path) === path) break
  }
}
function checkFile(info: Stats) {
  if (!info.isFile() || !trusted(info)) throw new Error('Unsafe release file')
}

function resolve(directory: string, grant: ReleaseGrant, queryOnly = false): Denial | { ok: true; target: string; executable: string } {
  try {
    const path = join(directory, 'releases.json')
    checkFile(lstatSync(path))
    const config = settings.parse(JSON.parse(readFileSync(path, 'utf8')))
    const entries = config.targets.filter(entry => entry.repository.toLowerCase() === grant.repository.toLowerCase())
    if (!entries.length) return { ok: false, reason: 'unconfigured' }
    const matches = entries.filter(entry => (queryOnly || (entry.source === grant.source && entry.actors.includes(grant.actor)))
      && (!grant.target || grant.target === entry.target))
    if (!matches.length) return { ok: false, reason: 'forbidden' }
    const { target, executable } = matches[0]!
    if (matches.some(entry => entry.target !== target)) return { ok: false, reason: 'ambiguous' }
    if (entries.some(entry => entry.target === target && entry.executable !== executable)) return { ok: false, reason: 'invalid' }
    checkFile(lstatSync(executable))
    const program = realpathSync(executable)
    checkDirectory(dirname(program))
    accessSync(program, constants.X_OK)
    return { ok: true, target, executable: program }
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unconfigured' : 'invalid' }
  }
}

const active = new Map<string, Promise<void>>()
const exec = promisify(execFile)
const result = z.union([
  z.strictObject({ executionId: identifier, status: z.enum(['running', 'succeeded', 'failed']), startedAt: z.iso.datetime(),
    snapshot: snapshot.optional().catch(undefined) }),
  z.strictObject({ executionId: identifier, status: z.literal('not_started') }),
])

/** No inherited credentials, user-supplied command, or executor diagnostics in outbound messages. */
async function invoke(executable: string, item: Release, permit: () => boolean, signal?: AbortSignal) {
  const { executionId, repository, number, commit, mergedAt, target } = item
  const payload = JSON.stringify({ executionId, repository, number, commit, mergedAt, target })
  try {
    const command = item.status === 'queued' ? 'start' : 'status'
    const operation = exec(executable, [command, payload], { cwd: '/', env: { PATH: '/usr/bin:/bin' }, shell: false,
      timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 8192, signal })
    const { child } = operation, { stdin } = child
    const ready = 'READY\n'
    let prefix = '', authorized = false, withheld = false
    stdin?.on('error', () => { authorized = false })
    if (command === 'status') stdin?.end()
    else child.stdout?.on('data', function handshake(data: string) {
      prefix += data
      if (prefix !== ready && ready.startsWith(prefix)) return
      child.stdout?.off('data', handshake)
      if (!stdin?.writable) return
      if (prefix === ready && !child.killed && !signal?.aborted) {
        try { authorized = permit() && !signal?.aborted && !child.killed }
        catch { /* Any failure revalidating authority must leave stdin empty. */ }
        withheld = !authorized
      }
      stdin.end(authorized ? 'GO\n' : '')
    })
    const { stdout } = await operation
    // A compliant preparer that gets EOF without GO cannot have performed a deployment.
    if (withheld && stdout === ready) return { executionId: executionId!, status: 'not_started' as const }
    if (command === 'start' && !authorized) return
    const line = command === 'start' ? stdout.slice(ready.length) : stdout
    if (/[\r\n]/.test(line.trimEnd())) return
    const receipt = result.parse(JSON.parse(line))
    if (receipt.executionId === executionId && (receipt.status !== 'not_started' || command === 'status')) return receipt
  } catch { /* Even a timeout or invalid reply can follow a successful external start. */ }
}

/** Persists grants and claims one operation per merged target, querying uncertain starts before retrying. */
export class ReleaseLedger {
  private readonly path: string
  constructor(private readonly stateDir: string) { this.path = join(stateDir, 'release-ledger.sqlite') }

  private atomic<T>(operation: (db: DatabaseSync) => T): T {
    checkDirectory(this.stateDir)
    const file = lstatSync(this.path, { throwIfNoEntry: false })
    if (file) checkFile(file)
    const db = new DatabaseSync(this.path)
    try {
      if (!file || (file.mode & 0o077)) chmodSync(this.path, 0o600)
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, value TEXT, denied TEXT,
          entry TEXT, ack TEXT, cancelled TEXT, held TEXT, execution TEXT, withdrawn TEXT);
        CREATE TABLE IF NOT EXISTS executions (id TEXT PRIMARY KEY, value TEXT NOT NULL, entry TEXT);
        CREATE TABLE IF NOT EXISTS withdrawals (scope TEXT, ticket TEXT, at INTEGER, PRIMARY KEY (scope, ticket));`)
      const result = operation(db)
      db.exec('COMMIT')
      return result
    } finally { db.close() } // Uncommitted changes roll back on close.
  }

  /** Only the host can validate the original reply, delivery receipt and actor before calling this. */
  grant(input: ReleaseGrant): Decision {
    const parsed = request.safeParse(input)
    if (!parsed.success) return { ok: false, reason: 'invalid' }
    const grant = parsed.data, id = digest(grant.source, grant.triggerId)
    return this.atomic(db => {
      const fingerprint = digest({ ...grant, receivedAt: undefined })
      const prior = db.prepare('SELECT fingerprint, denied FROM grants WHERE id=?').get(id)
      if (prior) {
        if (prior.fingerprint !== fingerprint) return { ok: false, reason: 'replay' }
        return prior.denied ? { ok: false, reason: prior.denied as Denial['reason'] } : { ok: true, id }
      }
      const withdrawn = db.prepare("SELECT 1 FROM withdrawals WHERE scope=? AND ticket IN ('',?) AND at>=?")
        .get(scope(grant), grant.ticketId, Date.parse(grant.at))
      const match = withdrawn ? { ok: false, reason: 'revoked' } as const : resolve(this.stateDir, grant)
      if (!match.ok) {
        db.prepare('INSERT INTO grants (id, fingerprint, denied) VALUES (?,?,?)').run(id, fingerprint, match.reason)
        return match
      }
      const value: Release = { ...grant, id, target: match.target, status: 'waiting',
        checkedAt: new Date().toISOString(), persistedAt: new Date().toISOString() }
      db.prepare('INSERT INTO grants (id, fingerprint, value, entry) VALUES (?,?,?,?)')
        .run(id, fingerprint, JSON.stringify(value), digest(match.executable))
      return { ok: true, id }
    })
  }

  /** A withdrawal can be received before the grant it overrides during history recovery. */
  revoke(input: Withdrawal): void {
    if (!z.iso.datetime().safeParse(input.at).success) throw new Error('Invalid withdrawal time')
    this.atomic(db => {
      const key = scope(input), at = Date.parse(input.at)
      db.prepare(`INSERT INTO withdrawals VALUES (?,?,?) ON CONFLICT(scope,ticket) DO UPDATE SET at=max(at,excluded.at)`)
        .run(key, input.ticketId ?? '', at)
      for (const item of releases(db)) {
        if (scope(item) === key && (input.ticketId === undefined || input.ticketId === item.ticketId)
          && Date.parse(item.at) <= at) cancel(db, item, 'revoked')
      }
    })
  }

  cancel(id: string, reason: string): void {
    this.atomic(db => { for (const item of releases(db, id)) cancel(db, item, reason) })
  }

  pending(): Release[] { return existsSync(this.path) ? this.atomic(db => releases(db)) : [] }
  get(id: string): Release | undefined { return existsSync(this.path) ? this.atomic(db => releases(db, id)[0]) : undefined }

  /** A merge signal alone is not proof of the reviewed-head/merge-commit mapping. */
  discover(id: string): void {
    this.atomic(db => {
      db.prepare(`UPDATE grants SET value=json_insert(value,'$.discoveredAt',?)
        WHERE id=? AND execution IS NULL AND cancelled IS NULL`).run(new Date().toISOString(), id)
    })
  }

  /** The caller supplies the verified merge commit, not the reviewed head or the current base tip. */
  merged(id: string, commit: string, mergedAt: string): Release {
    if (!request.shape.sha.safeParse(commit).success || !request.shape.at.safeParse(mergedAt).success) {
      throw new Error('Missing verified merge facts')
    }
    return this.atomic(db => {
      const item = current(db, id)
      if (item.commit && item.commit !== commit) throw new Error('Conflicting merge facts')
      if (item.status !== 'waiting') return item
      const executionId = digest(item.repository.toLowerCase(), item.number, commit, item.target)
      const execution = { executionId, status: 'queued', commit, mergedAt,
        discoveredAt: item.discoveredAt ?? new Date().toISOString(), queuedAt: new Date().toISOString() }
      db.prepare('INSERT OR IGNORE INTO executions (id,value) VALUES (?,?)').run(executionId, JSON.stringify(execution))
      db.prepare('UPDATE grants SET execution=?, held=NULL WHERE id=?').run(executionId, id)
      return current(db, id)
    })
  }

  bind(id: string, ticketId: string): Release {
    return this.bindIf(id, undefined, ticketId)
  }

  /** The host verifies the previous Ticket ended before a fresh grant. Never repoint a claimed execution. */
  rebind(id: string, previousTicketId: string, ticketId: string): Release {
    return this.bindIf(id, previousTicketId, ticketId)
  }

  private bindIf(id: string, previous: string | undefined, ticketId: string): Release {
    return this.atomic(db => {
      const item = current(db, id)
      if (ticketId && ticketId !== item.ticketId && item.status === 'queued' && item.deploymentTicketId === previous) {
        db.prepare("UPDATE executions SET value=json_set(value,'$.deploymentTicketId',?) WHERE id=?").run(ticketId, item.executionId!)
      }
      return current(db, id)
    })
  }

  hold(id: string, reason: string): void {
    this.atomic(db => { db.prepare('UPDATE grants SET held=? WHERE id=?').run(code(reason), id) })
  }

  /** Persist uncertainty before spawning. Concurrent callers share the operation, not a second start. */
  async run(id: string, signal?: AbortSignal, admitted?: () => boolean): Promise<Release> {
    const item = this.get(id)
    if (!item) throw new Error('No such release grant')
    if (!item.executionId || !item.deploymentTicketId || signal?.aborted
      || !['queued', 'unknown', 'running'].includes(item.status)) return item
    const key = digest(this.path, item.executionId)
    let pending = active.get(key)
    if (!pending) {
      pending = this.perform(id, signal, admitted).finally(() => active.delete(key))
      active.set(key, pending)
    }
    await pending
    return this.get(id)!
  }

  private async perform(id: string, signal?: AbortSignal, admitted?: () => boolean) {
    const claim = this.atomic(db => {
      const item = current(db, id)
      const start = item.status === 'queued'
      if (!start && item.status !== 'unknown' && item.status !== 'running') return
      const match = resolve(this.stateDir, item, !start)
      const entry = start ? db.prepare('SELECT entry FROM grants WHERE id=?').get(id)!.entry
        : db.prepare('SELECT entry FROM executions WHERE id=?').get(item.executionId!)!.entry
      if (!match.ok || digest(match.executable) !== entry) {
        if (start) cancel(db, item, match.ok ? 'entry_changed' : match.reason)
        else if (item.status === 'running') db.prepare("UPDATE executions SET value=json_set(value,'$.status','unknown') WHERE id=?").run(item.executionId!)
        return
      }
      if (start || item.status === 'running') db.prepare("UPDATE executions SET value=json_set(value,'$.status','unknown'),entry=? WHERE id=?")
        .run(entry, item.executionId!)
      return { item, executable: match.executable }
    })
    if (!claim) return
    // The host drains new withdrawals first, outside our transaction. No await between revalidation and GO.
    const permit = () => (admitted === undefined || admitted() === true) && this.stillAuthorized(claim.item, claim.executable)
    const receipt = await invoke(claim.executable, claim.item, permit, signal)
    if (!receipt) return
    this.atomic(db => {
      const item = current(db, id)
      if (item.status !== 'running' && item.status !== 'unknown') return
      if (receipt.status === 'not_started') {
        if (!item.startedAt) this.recheck(db, receipt.executionId)
        return
      }
      if (item.startedAt && Date.parse(item.startedAt) !== Date.parse(receipt.startedAt)) return
      if (receipt.snapshot && (item.snapshot || Date.parse(receipt.snapshot.at) !== Date.parse(item.mergedAt!))) delete receipt.snapshot
      db.prepare('UPDATE executions SET value=json_patch(value,?) WHERE id=?').run(JSON.stringify(receipt), receipt.executionId)
    })
  }

  private stillAuthorized(claim: Release, executable: string): boolean {
    return this.atomic(db => {
      const item = current(db, claim.id)
      if (item.status !== 'unknown' || item.startedAt || item.executionId !== claim.executionId
        || item.deploymentTicketId !== claim.deploymentTicketId) return false
      const binding = db.prepare(`SELECT 1 FROM grants g JOIN executions e ON e.id=g.execution
        WHERE g.id=? AND e.id=? AND g.entry=e.entry AND g.entry=? AND g.withdrawn IS NULL AND g.cancelled IS NULL`)
        .get(item.id, item.executionId!, digest(executable))
      if (!binding) return false
      const match = resolve(this.stateDir, item)
      return match.ok && match.executable === executable
    })
  }

  /** A withheld GO or a pinned status response proves non-start. Never launch again in the same pass. */
  private recheck(db: DatabaseSync, executionId: string) {
    db.prepare("UPDATE executions SET value=json_set(value,'$.status','queued') WHERE id=?").run(executionId)
    for (const row of db.prepare('SELECT id, entry, withdrawn FROM grants WHERE execution=?').all(executionId)) {
      const item = current(db, String(row.id))
      if (row.withdrawn) { cancel(db, item, String(row.withdrawn)); continue }
      const match = resolve(this.stateDir, item)
      if (!match.ok || digest(match.executable) !== row.entry) cancel(db, item, match.ok ? 'entry_changed' : match.reason)
    }
  }

  /** Only a terminal outbox receipt settles delivery. Queue/observation time is not delivery time. */
  ack(id: string, receipt: { status: 'sent' | 'dropped'; sentAt?: string }): void {
    if (receipt.status !== 'sent' && receipt.status !== 'dropped') return
    const reportedAt = receipt.status === 'sent' ? request.shape.at.safeParse(receipt.sentAt).data : undefined
    this.atomic(db => {
      if (['cancelled', 'succeeded', 'failed'].includes(current(db, id).status)) {
        db.prepare('UPDATE grants SET ack=?, value=json_patch(value,?) WHERE id=? AND ack IS NULL')
          .run(receipt.status, JSON.stringify({ reportedAt }), id)
      }
    })
  }
}
