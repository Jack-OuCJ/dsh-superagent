/** Live Worker permissions for both the Worker preset and independently scoped descendants. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { DELEGATION_TOOLS, type WorkerDelegation } from '../executor/delegation.ts'
import { selectableWorkerTool } from '../worker-tools.ts'

/** DSH 0.3 exposes definitions through getAll; 0.2 exposes schemas. Exclude prefixed host aliases. */
export function toolNames(tools: Context['tools'], scope?: object): string[] {
  const registry = tools as Context['tools'] & { getAll?(scope?: object): readonly { name: string; origin?: { name: string } }[] }
  const entries = registry.getAll?.(scope) ?? registry.schemas(scope)
  return entries.filter(tool => !('origin' in tool) || !tool.origin || tool.origin.name === tool.name).map(tool => tool.name)
}

/** Install the replacement before lifting the previous mask: DSH intersects restrictions. A guard covers
 * agent-local registrations (which DSH cannot mask) and calls already declared in the current model step. */
export function workerPermissions(agent: Agent, live: () => boolean, local: readonly string[], delegation?: WorkerDelegation) {
  const tools = agent.ctx.tools
  const proxies = new Map<string, { native: ToolDefinition; dispose(): void }>()
  let selected = new Set<string>(), mask: (() => void) | undefined, applied: string | undefined
  const permits = (name: string) => local.includes(name) || name === 'run_code' || selected.has(name)
    // CUA's local program entry dispatches its private capability under the same guard.
    || name === 'cua' && selected.has('cua_run_code')
  const unguard = tools.guard(execution => {
    if (!live()) return 'Ticket ended. Stop this turn without further tool calls or retries. New work needs a new authorized ticket.'
    if (execution && !permits(execution.name)) return 'Tool not allowed for this Worker'
    return undefined
  })
  function refresh(names: readonly string[]) {
    // Revoke first, even when a provider is unloading and its registry cannot be read.
    const delegated = delegation?.supported() ? delegation : undefined
    // On a delegation host, do not admit a same-name local tool until its proxy is in place.
    selected = new Set(names.filter(name => selectableWorkerTool(name) && !(delegated && DELEGATION_TOOLS.includes(name))))
    const parent = scopeParentOf(agent)
    const allow = [...selected].filter(name => tools.get(name, parent) || tools.get(name))
    const key = JSON.stringify(allow)
    if (key !== applied) {
      const previous = mask
      mask = tools.restrict({ allow })
      applied = key
      previous?.()
    }
    // Delegation proxies are local, not inherited. Never expose the underlying unrestricted native tool
    // during replacement. Retain each disposer immediately, including when the next registration fails.
    for (const name of DELEGATION_TOOLS) {
      const previous = proxies.get(name)
      const requested = delegated && names.includes(name)
      const native = requested ? tools.get(name, parent) : undefined
      if (previous?.native !== native) {
        previous?.dispose()
        proxies.delete(name)
        if (native && delegated) proxies.set(name, { native, dispose: delegated.install(agent, native) })
      }
      // Older hosts can supply these as local tools only, with nothing inherited to proxy.
      if (requested) selected.add(name)
    }
  }
  function dispose() {
    for (const proxy of proxies.values()) proxy.dispose()
    mask?.()
    unguard()
  }
  return { refresh, permits, dispose }
}
