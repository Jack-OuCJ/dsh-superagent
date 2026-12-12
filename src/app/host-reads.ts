/** Host-only reads. Resolve optional services per call so 0.2 can start and a reload cannot leave a stale controller. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { ModelCatalog } from './api.ts'

type RawLog = { readonly events: readonly SessionEvent[] }
interface LegacyReads {
  modelCatalog?(): Promise<ModelCatalog>
  inspect?(id: SessionId): Promise<RawLog>
}

export async function modelCatalog(ctx: Context): Promise<ModelCatalog> {
  const models = ctx.get('modelController') as { catalog(): Promise<ModelCatalog> } | undefined
  if (models) return models.catalog()
  const legacy = ctx.sessionController as LegacyReads
  if (!legacy.modelCatalog) throw new Error('DSH modelController is unavailable')
  return legacy.modelCatalog()
}

/** Use the complete log, not UI pages: message/<n> addresses an unfiltered raw event offset. */
export async function sessionEvents(ctx: Context, id: SessionId): Promise<readonly SessionEvent[]> {
  const query = ctx.get('sessionQuery') as { readSession?(id: SessionId): Promise<RawLog> } | undefined
  if (query?.readSession) return (await query.readSession(id)).events
  const legacy = ctx.sessionController as LegacyReads
  if (!legacy.inspect) throw new Error('DSH sessionQuery.readSession is unavailable')
  return (await legacy.inspect(id)).events
}
