/** Execution environment variables exposed to prepare commands and documented in worker Session instructions; never contains credentials. */
import { join } from 'node:path'
import { executionBranch, type Thread, type Ticket, type Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import type { Settings } from '../policy.ts'
import { githubExecutionScope } from '../sources/github-pull.ts'
import { SOURCE as GITHUB } from '../sources/github-trigger.ts'
import type { Localized, VariableSpec } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'

/** Variables registered by the Executor; `ticket` entries are populated only when a ticket is present. */
export const EXECUTOR_VARIABLES: readonly (VariableSpec & { ticket?: true })[] = [
  { key: 'DSH_SUPERAGENT_DIR', ticket: true, description: { zh: '这个工单的执行目录；执行器 Session 在其中工作', en: 'This ticket\'s directory; the executor Session works in it' } },
  { key: 'DSH_SUPERAGENT_NAME', ticket: true, description: { zh: '工单名：英文短名加工单 id 前 12 位，也是执行目录的名字', en: 'The ticket\'s name: its short English name and the first 12 characters of its id, also its directory\'s name' } },
  { key: 'DSH_SUPERAGENT_TICKET', ticket: true, description: { zh: '工单 id', en: 'The ticket id' } },
  { key: 'DSH_SUPERAGENT_BRANCH', ticket: true, description: { zh: '工单的 Git 分支，新工单例如 fix/workdir-injection，旧工单沿用原分支；仅在获准时用此分支提交或推送，从它开的 PR 会关联到工单', en: 'The ticket\'s git branch, such as fix/workdir-injection for new tickets (existing tickets retain their branch); use it for authorized commits or pushes only. A PR opened from it binds to the ticket' } },
  { key: 'DSH_SUPERAGENT_BLOCKED_COMMANDS', description: { zh: '这个执行环境禁止调用的命令，以空格分隔；不要运行它们', en: 'Commands blocked in this execution environment, separated by spaces; never run them' } },
]
export interface Variable { key: string; value: string; description: Localized; owner: string }

export const executionRoot = (settings: Settings, stateDir: string): string => settings.executor.directory || join(stateDir, 'work')

/** Lists all declared variables grouped by owner; `enabled` is false for Sources that are currently switched off. */
export function declaredVariables(sources: SourceRegistry, settings?: Settings): { owner: string; enabled: boolean; variables: readonly VariableSpec[] }[] {
  const on = new Set(sources.environments(settings).map(item => item.kind.kind))
  return [{ owner: 'executor', enabled: true, variables: EXECUTOR_VARIABLES },
    ...sources.declarations().map(({ kind, variables }) => ({ owner: kind, enabled: on.has(kind), variables }))]
}

export function environmentOf(input: { deployment: Deployment; sources: SourceRegistry; settings: Settings;
  ticket?: { id: string; name: string; directory: string; branch: string; repository?: string }; trigger?: Trigger; originThread?: Thread }): Variable[] {
  const { deployment, sources, settings, ticket, trigger, originThread } = input
  const executor: Record<string, string> = { DSH_SUPERAGENT_BLOCKED_COMMANDS: settings.executor.blockedCommands.join(' '), ...ticket ? { DSH_SUPERAGENT_DIR: ticket.directory, DSH_SUPERAGENT_NAME: ticket.name, DSH_SUPERAGENT_TICKET: ticket.id,
    DSH_SUPERAGENT_BRANCH: ticket.branch } : {} }
  const result: Variable[] = EXECUTOR_VARIABLES.filter(spec => !spec.ticket || ticket).map(spec => ({ key: spec.key, value: executor[spec.key] ?? '', description: spec.description, owner: 'executor' }))
  for (const { kind, environment, config } of sources.environments(settings)) {
    let target = deployment, origin = trigger
    if (ticket && kind.kind === GITHUB) {
      const scope = githubExecutionScope(deployment, trigger, originThread, ticket.repository)
      // A disabled, conflicting or no longer configured repository must not silently point the worker at the primary repository.
      target = { ...deployment, repository: scope?.repository ?? '' }
      if (!scope || (trigger?.source !== GITHUB && trigger?.source !== 'github-issue')) origin = undefined
    }
    const values = environment.values({ deployment: target, config, ...origin ? { trigger: origin } : {} })
    for (const spec of environment.variables) result.push({ key: spec.key, value: values[spec.key] ?? '', description: spec.description, owner: kind.kind })
  }
  return result
}

/** Combines a ticket's fixed directory, name, branch, execution repository and origin trigger with the deployment's current settings. */
export function ticketEnvironment(input: { deployment: Deployment; sources: SourceRegistry; settings: Settings; ticket: Ticket;
  trigger?: Trigger; originThread?: Thread }) {
  const { ticket, trigger, ...rest } = input
  const values = { id: ticket.id, name: ticket.execution?.name ?? '', directory: ticket.execution?.directory ?? '',
    branch: ticket.execution ? executionBranch(ticket.execution) : '', ...ticket.execution?.repository ? { repository: ticket.execution.repository } : {} }
  return environmentOf({ ...rest, ticket: values, ...trigger?.id === ticket.origin.triggerId ? { trigger } : {} })
}
export function environmentLines(variables: Variable[]): string {
  return variables.map(variable => `- ${variable.key} = ${JSON.stringify(variable.value)}: ${variable.description.en}.`).join('\n')
}
