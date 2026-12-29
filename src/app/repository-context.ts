/** Project lookups do not change the Worker's cwd or install project skills in sibling Sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SkillProvider, SkillSummary } from '@deepseek-ai/dsh-skill'
import { z } from 'zod'
import type { Execution } from '../core/model.ts'
import { projectRules, repositories } from '../executor/repositories.ts'
import { SKILL_PREFIX } from './prompts.ts'
import type { RegisterTool } from './tools/tool.ts'
import { workflowPermission } from './workflow-finalization.ts'

const projectSkill = (skill: SkillSummary) => skill.source === 'project-agents' || skill.source === 'project-dsh'

/** Agent-scoped providers shadow every preset entry, irrespective of rank. Offer only missing project names. */
export function sharedSkills(skills: Context['skills'], agent: Agent, home: string, workspace: string): SkillProvider {
  const name = 'dsh-superagent-home'
  return {
    name,
    async list({ cwd, signal }) {
      if (!cwd || cwd === workspace || cwd === home) return []
      // Both views stop at the preset, which owns the filesystem provider. Including this agent would recurse.
      const scope = scopeParentOf(agent)
      const [project, shared] = await Promise.all([skills.snapshot({ cwd, scope, signal }), skills.snapshot({ cwd: home, scope, signal })])
      if (!project.complete || !shared.complete) return { candidates: [], complete: false }
      const local = new Set(project.skills.filter(projectSkill).map(skill => skill.name))
      return shared.skills.filter(skill => projectSkill(skill) && !local.has(skill.name) && !skill.name.startsWith(SKILL_PREFIX))
        .map(skill => ({ ...skill, provider: name, source: 'home', rank: 0, locator: skill.path }))
    },
    async get(candidate, { signal }) {
      const skill = await skills.get(candidate.name, { cwd: home, scope: scopeParentOf(agent), signal })
      if (!skill || !projectSkill(skill) || skill.path !== candidate.locator) return undefined
      return { ...skill, provider: name, source: 'home' }
    },
  }
}

export function registerRepositoryContext(ctx: Context, register: RegisterTool, agent: Agent, execution: () => Execution,
  environment: () => NodeJS.ProcessEnv, debugTicket?: string): void {
  register('repository_context',
    'List ticket roots. Pass repository for rules and skills; add skill to load it. Delegate project work with the returned cwd.',
    z.object({ repository: z.string().min(1).optional(), skill: z.string().min(1).optional() }).strict(), async (args, signal) => {
      const current = execution()
      const attached = await repositories(ctx, current, signal, environment)
      if (!args.repository && !args.skill) {
        // Recheck the live opt-in, not just the switch saved when the Ticket was accepted.
        if (debugTicket && current.workflowDebug) {
          try {
            if (workflowPermission(current.directory, debugTicket)) return { repositories: attached, workflowDebug: 'active' }
          } catch { /* A missing diagnostic must not break repository discovery. */ }
        }
        return { repositories: attached }
      }
      const repo = attached.find(item => item.name === args.repository)
      if (!repo) {
        if (!attached.length) throw new Error('No repositories registered for this ticket. Confirm an authorized attachment before retrying.')
        const names = JSON.stringify(attached.map(item => item.name))
        if (names.length > 512) throw new Error('Call repository_context with {} to list registered names for this ticket.')
        throw new Error(`Choose a registered repository by exact name for this ticket: ${names}`)
      }
      const lookup = { scope: agent, cwd: repo.cwd, signal }
      const catalog = await ctx.skills.snapshot(lookup)
      if (!catalog.complete) throw new Error(`Incomplete skill catalog for ${repo.name}; check skill root access and retry`)
      const skills = catalog.skills.filter(skill => skill.invocation.modelInvocable)
      if (!args.skill) return { ...repo, rules: await projectRules(repo.cwd, signal), skills }
      const summary = skills.find(skill => skill.name === args.skill)
      const skill = summary && await ctx.skills.get(args.skill, lookup)
      if (!skill?.invocation.modelInvocable || skill.path !== summary?.path) throw new Error(`Skill ${args.skill} is unavailable for ${repo.name}`)
      return { ...repo, skill }
    })
}
