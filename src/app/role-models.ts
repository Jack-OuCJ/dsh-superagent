/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { WorkerModel } from '../policy.ts'
import type { WorkerSpeed } from '../worker-speed.ts'

// The legacy SDK has neither model speeds nor the per-route preference reader.
type Selection = ModelSelection & { speed?: WorkerSpeed }
interface ModelDefaults {
  currentSelection(): ModelSelection
  speedFor?(route: ModelSelection): WorkerSpeed | undefined
}

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: WorkerModel): Promise<Selection> {
  const value: Selection = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.speed ? { speed: model.speed } : {}),
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  if (model.speed && value.speed !== model.speed) throw new Error(`Unsupported speed "${model.speed}" for ${model.provider}/${model.model}.`)
  return { provider: value.provider, model: value.model, ...model.speed ? { speed: model.speed } : {},
    ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Snapshot the automatic selection before create: manual changes may update the profile as well as the Session. */
export async function prepareWorkerModel(ctx: Context, model: WorkerModel) {
  const selected = await resolveRoleModel(ctx, model)
  const defaults = ctx.get('agentDefaultModel') as ModelDefaults | undefined
  const route = defaults?.currentSelection()
  const speed = route && defaults?.speedFor?.(route)
  const seed = speed ? { ...route, speed } : undefined
  const preference = selected.speed ?? defaults?.speedFor?.(selected)
  return { selected, seed, preference }
}

/** Seed a role's configured model before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: WorkerModel | null,
  preparedWorker?: Awaited<ReturnType<typeof prepareWorkerModel>>): Promise<void> {
  if (!model || agent.session.requestHeader()) return
  const choices = agent.session.snapshotEvents().filter(event => event.type === 'model/selection')
  // SessionController.create may have recorded the accelerated profile default already.
  // Only replace that one exact automatic choice in the Worker we just created.
  if (choices.length) {
    const seed = preparedWorker?.seed, choice: WorkerModel = choices[0]!.data
    if (choices.length !== 1 || !seed || choice.provider !== seed.provider || choice.model !== seed.model
      || choice.reasoningEffort !== seed.reasoningEffort || choice.speed !== seed.speed) return
  }
  const selected = preparedWorker?.selected ?? await resolveRoleModel(ctx, model)
  // Discovery can race another initialization or a manual selection on an existing Session.
  if (!preparedWorker && (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection'))) return
  const route = (agent as Agent & { model?: { select(selection: ModelSelection): void } }).model
  if (route) {
    // Only the Session's own selector records a choice without changing the profile default.
    // The loop captures it before assembly; changing it in agent/request now rejects the step.
    // An omitted speed retains the previous tier even on a different route. Clear a foreign seed explicitly.
    const speed = preparedWorker?.preference ?? selected.speed ?? (choices.length ? 'standard' : undefined)
    route.select({ provider: selected.provider, model: selected.model, ...speed ? { speed } : {},
      ...model.reasoningEffort && selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {} })
    await ctx.sessionPersistence.flush()
    return
  }
  // Legacy drivers have no Agent.model and need the initial request hook.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}
