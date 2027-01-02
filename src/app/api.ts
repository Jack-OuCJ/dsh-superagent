/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { TicketOutcome, TicketStage } from '../core/index.ts'
import type { CleanupSettings, Row } from './cleanup.ts'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { MasterRebindResult } from './master-command.ts'
import type { HistoryView } from './settings-history.ts'
import type { FeedbackAction, FeedbackHistory } from './feedback.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

/** Stable subset shared by the legacy Session and current Settings controller packages. */
interface CatalogItem { readonly id: string; readonly name: string; readonly description?: string }
interface CatalogModel extends CatalogItem {
  readonly reasoning?: { readonly efforts: readonly CatalogItem[]; readonly defaultEffort?: string }
  readonly speeds?: readonly string[]
}
export interface ModelCatalog {
  readonly default: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  readonly routableProviders: readonly string[]
  readonly groups: readonly (CatalogItem & { readonly models: readonly CatalogModel[] })[]
  readonly failures: readonly (CatalogItem & { readonly message: string })[]
}

/** Counts only, open rows, or all rows. Counts always cover the full authorized set. */
export const DISPATCHER_DETAILS = ['0', 'open', '1'] as const
export type DispatcherDetail = typeof DISPATCHER_DETAILS[number]
export type DispatcherTicket = TicketStage & {
  id: string; ticketNumber?: number; title: string; updatedAt: string; reason?: string; outcome?: TicketOutcome; sessionId?: string
  progress?: 'unavailable' | { previous: boolean; todos: { content: string; status: 'pending' | 'in_progress' | 'completed' }[] }
}

export interface CenterItem {
  id: string
  kind: 'approval' | 'choice' | 'reply' | 'manual' | 'acceptance'
  question: string
  detail?: string
  options?: string[]
  result?: string
  resolvedAt?: string
  withdrawn?: boolean
  retry?: { decision?: string; text?: string }
}
export interface CenterAnswer { itemId: string; decision?: string; text?: string }
export interface CenterTarget { repository: string; number: number }
export interface CenterPull extends CenterTarget {
  url: string
  state: 'open' | 'closed' | 'merged' | 'unknown'
  head?: string
  base?: string
  sha?: string
  ci?: string
  review?: string
  error?: string
  actionable: boolean
}
export interface MergePreview { pull: CenterPull; token: string }
export type CenterTicket = DispatcherTicket & {
  dispatcherId: string; description?: string; items: CenterItem[]; pulls: CenterPull[]
}

export interface Api {
  'GET state': { response: StateView }
  'GET dispatchers/:id/progress': {
    query: { detail: DispatcherDetail }
    response: { open: number; person: number; total: number; tickets?: DispatcherTicket[] }
  }
  'GET center': {
    query: { detail: DispatcherDetail }
    response: { open: number; person: number; total: number; partial?: boolean; tickets?: CenterTicket[] }
  }
  'POST center/:id/answer': { body: CenterAnswer; response: { delivered: true } }
  'POST center/:id/review': { body: CenterTarget; response: { triggerId: string } }
  'POST center/:id/preview': { body: CenterTarget; response: MergePreview }
  'POST center/:id/merge': { body: { token: string; confirm: true }; response: CenterPull }
  'GET cleanup': { response: { settings: CleanupSettings; history: Row[] } }
  'GET cleanup/manual': { response: { items: { ticket: string; title: string; day: string; directory: string }[] } }
  'POST cleanup/manual/preview': { body: { tickets: string[] }; response: { token: string; rows: Row[] } }
  'POST cleanup/manual/run': { body: { token: string; confirm: true }; response: { rows: Row[] } }
  'GET cleanup/archives': { response: { items: { ticket: string; title: string }[] } }
  'GET cleanup/archives/:id': { query?: { before?: number }; response: { items: { role: 'user' | 'assistant'; text: string }[]; before: number | null } }
  'POST cleanup/preview': { body: { settings: CleanupSettings }; response: { token: string; rows: Row[] } }
  'POST cleanup/save': { body: { settings: CleanupSettings; token?: string }; response: ApiResponse<'GET cleanup'> }
  'POST cleanup/run': { body: { token: string }; response: { rows: Row[] } }
  'PUT main-session': { body: { sessionId: string; expectedMasterId: string }; response: MasterRebindResult }
  'GET overview': { response: OverviewView }
  'GET retrospective': { response: {
    complete: number; partial: number; missing: number; failed: number
    delivery: { count: number; p50Ms: number | null; p90Ms: number | null }
    review: { pass: number; fail: number; blocked: number }
    selfChecks?: { passed: number; missing: number }
    activity?: { tickets: number; stages: number; decisions: number; self: number; delegated: number
      sessions: number; runs: number; unknownRoleRuns: number; roles: Record<string, number>
      comparableAttempts: number; differingAttempts: number }
  } }
  'GET feedback/:id': { response: FeedbackHistory }
  'POST feedback/:id': { body: FeedbackAction; response: FeedbackHistory }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  /** A dispatch from a Session on this machine to the local Source; answers 202 once its Trigger is stored. */
  'POST triggers': { body: { title: string; body: string }; response: { trigger_id: string } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  /** Actual visible entries of a loaded Worker. Never activate a cold Session to inspect it. */
  'GET tickets/:id/tools': { response: { tools: string[] | null } }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
