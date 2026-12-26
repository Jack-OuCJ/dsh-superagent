/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { HeavyLease } from './executor/heavy-jobs.ts'
import type { FeedbackHistory } from './app/feedback.ts'
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { CiFailure } from './sources/github-read.ts'
import type { Retry } from './sources/github.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

/** Primary keys keep their original spelling for existing deployments and migrations. */
function githubKeys(repository?: string) {
  const prefix = repository ? `github-repo:${repository.toLowerCase()}:` : 'github-'
  return { since: record<string>(`${prefix}since`), retries: record<Record<string, Retry>>(`${prefix}retry`),
    cursor: family<string, [number: number]>(`${prefix}cursor:`),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>(`${prefix}stream:`),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>(`${prefix}branch-ci`),
    ci: family<{ fingerprint: string; revision: number; activeFailures?: CiFailure[] }, [number: number]>(`${prefix}ci:`) }
}

export const KV = {
  /** Only registered, unfinished observations participate in recovery. */
  workflow: { capture: family<string, [ticket: string, segment: string]>('workflow:capture:'),
    pending: family<import('./app/workflow-finalization.ts').Finalization>('workflow:pending:'),
    closed: family<{ assignment: string; inputs: number }>('workflow:closed:') },
  watchdog: family<import('./watchdog/recovery.ts').RecoveryState>('watchdog:'),
  /** Prevent a launch after a worktree removal starts, including across a crash. */
  cleanup: { removed: family<string>('cleanup:removed:'), trees: family<string[], [string, string]>('cleanup:trees:'),
    recovery: family<string, [string, string]>('cleanup:recovery:'), cleared: family<string>('cleanup:cleared:'), archived: family<string>('cleanup:archived:') },
  /** Release requests commit with receipt of a Trigger, before the associated review can close. */
  release: { inbox: family<{ ticketId: string; triggerId: string }>('release-input:'),
    proof: family<string, [ticket: string, trigger: string]>('release-checked:') },
  /** Management panel: append-only decisions and implementation receipts by optimization id. */
  feedback: { history: family<FeedbackHistory>('feedback:') },
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the selected main Session, whether it was adopted rather than created by SuperAgent, and the qualified namespace of each verified additional GitHub repository. */
  runtime: { masterId: record<string>('master-id'), masterAdopted: record<boolean>('master-adopted'),
    githubNamespaces: record<Record<string, { key: string; repositoryId?: number }>>('github-namespaces') },
  /** Active executor batch only. No command text, output or requests to replay. */
  executor: { heavy: record<HeavyLease[]>('executor:heavy') },
  /** Private upgrade journal: never include Workspace identities or failures in a Dispatcher response. */
  workspaceTitle: family<import('./app/workspace-titles.ts').WorkspaceTitleState>('workspace-title:'),
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: githubKeys(),
  githubRepository: (repository: string) => githubKeys(repository),
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
}
