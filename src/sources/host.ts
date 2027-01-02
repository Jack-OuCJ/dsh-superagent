/** Host and context interfaces connecting Source plugins to the application; also imported by the web panel, so it must not import Node-only modules. */
import type { ChannelRef, ReceiveResult, OutboundMessage, Thread, ThreadFact, ThreadRef, Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import type { Deployment } from '../deployment.ts'
import type { GithubScope } from './github-trigger.ts'
import type { SourceRegistry } from './registry.ts'
import type { SetupProblem } from '../setup.ts'
import type { Family, Key } from '../kv.ts'
import { fill } from '../infra/text.ts'

/** Fixed English health templates (`{name}` placeholders); the panel localizes each `code` in the interface language. */
export const HEALTH_TEXT = {
  setupPending: 'Waiting for the deployment check',
  sourceOff: 'Off',
  feishuCliUnset: 'The Source is on, and its bot lark-cli is not set',
  feishuBotMissing: 'Waiting for the Feishu bot',
  pollFailures: '{count} consecutive failed polls; last: {error}',
} as const
export type HealthCode = keyof typeof HEALTH_TEXT
export type Health = { state: 'starting' | 'ready' | 'paused' | 'error'; detail: string; at?: string; code?: HealthCode; values?: Record<string, string> }
export function health(state: Health['state'], code: HealthCode, values: Record<string, string> = {}): Health {
  return { state, detail: fill(HEALTH_TEXT[code], values), code, ...Object.keys(values).length ? { values } : {} }
}
export interface SourceHost {
  readonly sources: SourceRegistry
  /** The id of the main Session, which a Source tool tells apart from the Sessions that call it; absent where none runs. */
  readonly masterId?: string
  /** Returns the context for one Source kind; its `report` writes only the health entries declared by the kind. */
  context(kind: { kind: string; health: readonly string[] }): SourceContext
}
/** Display label, URL, and facts (`null` removes a fact) that a Source publishes on a Thread. */
export interface ThreadDescription { label?: string; url?: string; facts?: Record<string, ThreadFact | null> }
/** Application capabilities exposed to a Source kind for reading state, ingesting triggers, managing threads/tickets, and reporting health. */
export interface SourceContext {
  readonly deployment: Deployment
  readonly commands: Commands
  /** The repository of this GitHub polling or PR operation; omitted on the base context. */
  readonly repositoryScope?: GithubScope
  readonly ready: Promise<void>
  /** True once setup resolved the repository and accounts; Sources poll only then. */
  configured(): boolean
  /** Setup problem keeping this Source's account from running; only the Feishu bot check reports one. */
  readonly problem?: SetupProblem | undefined
  /** Returns a Source's configuration while enabled, or undefined while disabled or uninstalled. */
  config<C extends Record<string, unknown>>(kind: string): C | undefined
  /** Ingests a trigger into the Engine and schedules the next evaluation pass; callers should await completion before advancing read cursors. */
  receive(trigger: Trigger): ReceiveResult | Promise<ReceiveResult>
  atomic<T>(work: () => T): T
  /** Source-scoped KV records (such as read cursors); setting `undefined` removes an entry. */
  state: { get<V>(key: Key<V>): V | undefined; set<V>(key: Key<V>, value: V | undefined): void; keys<V>(family: Family<V, never>): Key<V>[] }
  threads: {
    get(key: string): Thread | undefined
    subscribed(source: string): Thread[]
    describe(key: string, description: ThreadDescription): void
    /** Sets or removes (`undefined`) keys in a Thread's `meta` after rereading it; a missing Thread is left alone. */
    patch(key: string, meta: Record<string, unknown>): void
  }
  tickets: {
    get(id: string): Ticket | undefined
    updateItem?: import('../core/index.ts').EngineForSources['updateItem']
    /** Permission to relay a CI diagnosis candidate; never authorizes a new ticket or a write. */
    canDiagnoseCi?(ticket: Ticket): boolean
    /** Re-evaluate an existing Mandate and pause state immediately before delivering a continuation. */
    mayContinue?(ticket: Ticket): boolean
    /** Open tickets, newest first. */
    open(): Ticket[]
    /** The id of the ticket, ended ones included, that records `branch` as its own branch. */
    branchOwner(branch: string): string | undefined
    observeDelivery?(fact: import('../core/acceptance.ts').PullFact): void
    /** Binds an open ticket to follow a Source Thread (`own` when opened by the ticket) so the Thread's close, not a ready report, ends the ticket. */
    bindThread(id: string, thread: ThreadRef, own: boolean): void
    /** Reports that a followed Thread closed at `at`; each open ticket following it ends once no `own` Thread remains open and no resumed work is still running. */
    threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void
  }
  triggers: {
    get(id: string): Trigger | undefined
    /** The newest Trigger on a Thread. */
    latest(thread: string): Trigger | undefined
    /** The tickets a Trigger reached on intake, by the Threads they follow; none for a Trigger that reached none or is unknown. */
    reached(id: string): string[]
  }
  notify(message: OutboundMessage): void
  /**
   * Puts `text` into the main Session's history under `id`, at most once per id and without waking it, labelled `summary`.
   * @throws while the main Session cannot receive it, such as before it exists; the caller retries.
   */
  mainSession(id: string, text: string, summary: string): Promise<void>
  /**
   * Puts `text` into DSH Session `session` under `id`, at most once per id and labelled `summary`: as a notice that wakes it
   * for its next turn when `wake`, else into its history without waking it.
   * @returns false when the Session does not exist (any more); throws while it cannot receive it otherwise, and the caller retries.
   */
  session(session: string, id: string, text: string, summary: string, wake: boolean, authorize?: () => void, accepted?: () => void): Promise<boolean>
  /** Reports the state of one of this kind's declared health entries; throws for undeclared entry names. */
  report(entry: string, health: Health): void
}
export const sourceContext = (host: SourceHost, kind: { kind: string; health: readonly string[] }): SourceContext => host.context(kind)
