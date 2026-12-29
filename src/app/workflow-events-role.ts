import type { Context } from '@deepseek-ai/cordis'
import { effortId, modelId, providerId } from './workflow-events-model.ts'

const roles = new Set(['explorer', 'implementer', 'architect', 'standards', 'spec', 'repair', 'recheck', 'verifier'])

// Optional Host service. The live list may include disabled roles and stale routes;
// this is a dispatch-time snapshot, not evidence of the route actually selected.
interface RoleSettings {
  roles(): { id: string; enabled: boolean; model?: { provider: string; model: string; reasoningEffort?: string } }[]
}

function configuredRole(ctx: Context, id: string) {
  try {
    const settings = ctx.get('subagentModelSelection') as RoleSettings | undefined
    const matches = settings?.roles().filter(role => role.id === id)
    const role = matches?.[0]
    if (!role || matches?.length !== 1 || typeof role.enabled !== 'boolean') return
    const configuredProvider = providerId(role.model?.provider)
    const configuredModel = modelId(role.model?.model)
    return {
      roleEnabled: role.enabled,
      ...configuredProvider && configuredModel ? { configuredProvider, configuredModel,
        configuredReasoningEffort: effortId(role.model?.reasoningEffort) } : {},
    }
  } catch { /* Older hosts and invalid settings must not interfere with delegation. */ }
}

export function roleFacts(ctx: Context, args: unknown) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return
  const role = (args as { role?: unknown }).role
  if (role === undefined || role === '') return { requestedRole: 'unassigned' }
  if (typeof role !== 'string' || !roles.has(role)) return { requestedRole: 'other' }
  return { requestedRole: role, ...configuredRole(ctx, role) }
}
