/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { DISPATCHER_DETAILS, THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type RouteParams } from './api.ts'
import { sourceSkills } from './context.ts'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { MasterRebindError, type MasterRebindResult } from './master-command.ts'
import { UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { ticketOfSession, type DshExecutor } from '../executor/dsh.ts'
import type { Health, SourceContext } from '../sources/host.ts'
import { DispatchSchema, LOCAL, LOCAL_KIND, OWNER, dispatchLocal } from '../sources/local.ts'
import { DispatcherProgress, type SessionQuery } from './views/dispatcher.ts'
import { TicketCenter } from './ticket-center.ts'
import { answerItem, centerItems } from './center-items.ts'
import { bearerMatches } from './dispatch-token.ts'
import { feedback, recordFeedback } from './feedback.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { retrospective } from './views/retrospective.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'

import type { Cleanup } from './cleanup.ts'
import { archivedWorkers, readArchivedWorker } from './cleanup-history.ts'

export interface HttpHost {
  readonly cleanup: Cleanup
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery' | 'workerToolCatalog' | 'visibleWorkerTools'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  readonly machine: Machine
  readonly masterId: string
  rebindMaster(sessionId: string, expectedMasterId: string): Promise<MasterRebindResult>
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  /** The context of a Source kind, through which the local Source's dispatches arrive. */
  context(kind: { kind: string; health: readonly string[] }): SourceContext
  /** The secret a script presents to dispatch without a signed-in Peer. */
  dispatchToken(): string
  checkSetup(): void
  requestPass(): void
  models(): Promise<ApiResponse<'GET models'>>
}
/**
 * Represents a client-facing error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed, target records are missing or the local Source is off, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 403 | 404 | 409 | 410 | 503, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number | undefined): boolean {
  if (port === undefined) return false
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError || error instanceof MasterRebindError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused, health: runtime.health }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

/** DSH 0.3 supplies this identity to HTTP handlers, outside the Remote invocation context. */
interface Peer { principal: { kind: string }; signal: AbortSignal }
interface Input<K extends keyof Api> {
  peer?: Peer; browser: boolean; params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const count = z.coerce.number().int().nonnegative()
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })
const CenterQuery = z.object({ detail: z.enum(DISPATCHER_DETAILS) })
const PullTarget = z.strictObject({ repository: z.string().min(1).max(256), number: z.int().positive() })
const ItemAnswer = z.strictObject({ itemId: z.string().min(1).max(256), decision: z.string().min(1).max(1000).optional(),
  text: z.string().max(20000).optional() })
const MergeRequest = z.strictObject({ token: z.string().min(1).max(256), confirm: z.literal(true) })
/** Routes that answer 202: the work they take in goes on after the answer. */
const ACCEPTED: ReadonlySet<string> = new Set<keyof Api>(['POST triggers'])

function localSource(runtime: HttpHost, panel = false): SourceContext {
  if (!runtime.sources.kind(LOCAL)) throw panel ? new UserError('feedbackMissing') : new RouteError(404, 'The local Source is not installed')
  const source = runtime.context(LOCAL_KIND)
  if (!source.config(LOCAL)) throw panel ? new UserError('feedbackOff') : new RouteError(409, 'The local Source is off')
  return source
}

/** Takes in a dispatch from a Session on this machine as a local Trigger on a new Thread. */
async function dispatch(runtime: HttpHost, body: (maxBytes?: number) => Promise<unknown>): Promise<{ trigger_id: string }> {
  const source = localSource(runtime)
  const request = DispatchSchema.safeParse(await body(256 * 1024))
  if (!request.success) {
    throw new RouteError(400, `Invalid dispatch: ${request.error.issues.map(issue => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ')}`)
  }
  const id = await dispatchLocal(source, request.data)
  // The Source was switched off since the check above.
  if (!id) throw new RouteError(409, 'The local Source is off')
  return { trigger_id: id }
}

function routes(ctx: Context, runtime: HttpHost): Routes {
  const { store } = runtime
  const progress = new DispatcherProgress({
    // The 0.2 build-time declarations predate the 0.3 SessionObservation.data read surface.
    query: () => ctx.get('sessionQuery') as unknown as SessionQuery,
    persistence: () => ctx.sessionPersistence,
    cold: id => {
      const live = ctx.get('sessions')
      return !!live && !live.get(id)
    },
    originatingTickets: (threads, history) => store.read.originatingTickets(threads, history),
  })
  const center = new TicketCenter(runtime, progress)
  function owner(peer?: Peer) {
    if (peer?.principal?.kind !== 'owner' || peer.signal.aborted || !runtime.sources.policyPart(LOCAL)?.allowed.some(actor => actor.id === OWNER)) {
      throw new RouteError(403, 'Local owner required')
    }
    return { source: localSource(runtime), signal: peer.signal }
  }
  async function action(input: Input<Extract<keyof Api, `POST center/${string}`>>) {
    if (!input.browser) throw new RouteError(403, 'Same-origin panel required')
    const { source, signal } = owner(input.peer)
    const body = await input.body()
    const target = await center.target(source, input.params.id, signal, dispatcher => {
      owner(input.peer)
      if (ctx.workspaceRegistry.archivedSessionIds.some(id => id === dispatcher)) {
        throw new RouteError(409, '原 Dispatcher 已归档，请先恢复该会话')
      }
    })
    if (!target) throw new RouteError(404, 'Dispatcher unavailable')
    return { source, body, signal, ...target }
  }
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET state': () => stateView(runtime),
    'GET center': async ({ peer, query }) => {
      const { source, signal } = owner(peer)
      const result = await center.read(source, CenterQuery.parse(query).detail, signal)
      owner(peer)
      if (result.partial && !result.total) throw new RouteError(503, '工单读取暂时不可用，请稍后重试')
      const archived = new Set<string>(ctx.workspaceRegistry.archivedSessionIds)
      for (const row of result.tickets ?? []) if (row.sessionId && archived.has(row.sessionId)) delete row.sessionId
      return result
    },
    'POST center/:id/answer': async input => {
      const { source, body, ticket, dispatcherId, recheck } = await action(input)
      const answer = ItemAnswer.parse(body)
      const pulls = await center.pulls.list(center.github, ticket, false)
      if (!centerItems(recheck(), pulls.length > 0).some(item => item.id === answer.itemId && !item.resolvedAt)) {
        throw new RouteError(409, '该事项已处理或已变化，请刷新')
      }
      await answerItem(source, ticket, dispatcherId, answer, recheck)
      return { delivered: true }
    },
    'POST center/:id/review': async input => {
      const { source, body, ticket, dispatcherId, recheck } = await action(input)
      return center.review(source, dispatcherId, ticket, PullTarget.parse(body), recheck)
    },
    'POST center/:id/preview': async input => {
      const { ticket, body, recheck } = await action(input)
      return center.pulls.preview(center.github, ticket, PullTarget.parse(body), recheck)
    },
    'POST center/:id/merge': async input => {
      const { ticket, body, signal, recheck } = await action(input)
      return center.pulls.merge(center.github, ticket, MergeRequest.parse(body).token, recheck, signal)
    },
    'GET dispatchers/:id/progress': async ({ peer, params, query }) => {
      const { detail } = CenterQuery.parse(query)
      const { source, signal } = owner(peer)
      const { id } = params
      if (id === runtime.masterId) throw new RouteError(410, 'Not a Dispatcher')
      if (!/^[a-z0-9_-]{1,256}$/i.test(id) || ticketOfSession(id) !== undefined) {
        throw new RouteError(404, 'Dispatcher unavailable')
      }
      const result = await progress.read(source, id, detail, signal)
      owner(peer)
      if (id === runtime.masterId) throw new RouteError(410, 'Not a Dispatcher')
      if (!result) throw new RouteError(404, 'Dispatcher unavailable')
      if (result.tickets) {
        // Archived history remains readable, but the workspace cannot open it without a restore.
        const archived = new Set<string>(ctx.workspaceRegistry.archivedSessionIds)
        for (const row of result.tickets) if (row.sessionId && archived.has(row.sessionId)) delete row.sessionId
      }
      return result
    },
    'GET feedback/:id': ({ params }) => feedback(store, params.id),
    'POST feedback/:id': async ({ params, body }) => recordFeedback(store, params.id, await body(), () => localSource(runtime, true)),
    'GET cleanup': () => runtime.cleanup.status(),
    'GET cleanup/manual': () => runtime.cleanup.manualItems(),
    'POST cleanup/manual/preview': async ({ body }) => {
      const { tickets } = z.strictObject({ tickets: z.array(z.string().regex(/^[a-z0-9_-]{1,256}$/i)).nonempty() }).parse(await body())
      return runtime.cleanup.manualPreview(tickets)
    },
    'POST cleanup/manual/run': async ({ body }) => {
      const { token } = z.strictObject({ token: z.string().min(1), confirm: z.literal(true) }).parse(await body())
      return runtime.cleanup.manualRun(token)
    },
    'GET cleanup/archives': () => archivedWorkers(ctx, store),
    'GET cleanup/archives/:id': async ({ params, query }) => {
      const record = store.tickets.get(params.id)
      const page = record && await readArchivedWorker(ctx, record, count.optional().parse(query.before))
      if (!page) throw new RouteError(404, 'Archived Worker not found')
      return page
    },
    'POST cleanup/preview': async ({ body }) => runtime.cleanup.preview(z.object({ settings: z.unknown() }).parse(await body()).settings),
    'POST cleanup/save': async ({ body }) => {
      const { settings, token } = z.object({ settings: z.unknown(), token: z.string().optional() }).parse(await body())
      return runtime.cleanup.save(settings, token)
    },
    'POST cleanup/run': async ({ body }) => runtime.cleanup.run(z.object({ token: z.string().min(1) }).parse(await body()).token),
    'PUT main-session': async ({ body }) => {
      const id = z.string().regex(/^[a-z0-9_-]{1,256}$/i)
      const { sessionId, expectedMasterId } = z.object({ sessionId: id, expectedMasterId: id }).strict().parse(await body(2048))
      return runtime.rebindMaster(sessionId, expectedMasterId)
    },
    'GET retrospective': () => retrospective(store),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks, runtime.configured() ? runtime.deployment : undefined),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir,
      runtime.sessions.workerToolCatalog()),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers': ({ body }) => dispatch(runtime, body),
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'GET tickets/:id/tools': ({ params }) => ({ tools: runtime.sessions.visibleWorkerTools(ticket(params.id)) }),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof Api>) => unknown, params, status: ACCEPTED.has(route) ? 202 : 200 }
  }
  return undefined
}
/** The dispatch route, which scripts without a DSH sign-in reach by presenting the dispatch token. */
export const DISPATCH_ROUTE = '/orchestrator/api/triggers'
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(ctx, runtime)
  // DSH admits the panel's routes with a signed-in Peer; the dispatch route also admits anonymous requests, which must carry the token.
  const handler = async (req: IncomingMessage, res: ServerResponse, peer?: Peer) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
    if (!sameOrigin(req, ctx.webServer.port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
    if (peer === undefined && (url.pathname !== DISPATCH_ROUTE || !bearerMatches(req.headers.authorization, runtime.dispatchToken()))) {
      json(res, 401, { error: 'A dispatch token is required' }); return
    }
    try {
      await runtime.ready
      const route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
      if (!route) throw new RouteError(404, 'Unknown operation')
      const query = Object.fromEntries(url.searchParams)
      const browser = !!req.headers.origin && req.headers['sec-fetch-site'] === 'same-origin'
        && req.headers['content-type']?.split(';')[0] === 'application/json'
      json(res, route.status, await route.run({ peer, browser, params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) }))
    } catch (error) { json(res, ...failure(error)) }
  }
  // DSH 0.2.3 admits a route by its `auth`; the 0.2.1 typings this package builds against predate the field, and older hosts ignore it.
  const dispatchRoute = { kind: 'exact' as const, path: DISPATCH_ROUTE, auth: 'anonymous' as const, handler }
  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', handler }),
    ctx.webServer.register(dispatchRoute)]
  return () => { for (const dispose of disposers) dispose() }
}
