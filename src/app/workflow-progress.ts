import type { ToolDispatchExecution } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

export const WorkflowStage = z.enum(['intake', 'diagnosing-bugs', 'grilling', 'prototype', 'codebase-design', 'to-spec', 'to-tickets',
  'implement', 'implement-spec', 'tdd', 'code-review', 'verify', 'delivery', 'ops'])

// Report metadata is optional and never participates in the delivery decision.
export const WorkflowProgress = z.strictObject({
  stage: WorkflowStage,
  level: z.enum(['L0', 'L1', 'L2', 'L3', 'L4']).optional(),
  task: z.int().min(1).max(9999).optional(),
  decision: z.enum(['self', 'delegate']).optional(),
  reason: z.enum(['local', 'shared-write', 'dependency', 'parallel', 'specialist', 'required']).optional(),
  rework: z.enum(['defect', 'test', 'evidence', 'requirement', 'revision']).optional(),
  scope: z.enum(['narrowed', 'expanded', 'stopped']).optional(),
})

/** A dispatch is evidence of a request, not evidence that a guide was read or a report accepted. */
export function observeProgress(exec: ToolDispatchExecution, emit: (kind: string, fields: object) => void) {
  const args = exec.arguments as Record<string, unknown> | undefined
  if (exec.name === 'orchestrator_report' && args?.workflow) {
    const result = WorkflowProgress.safeParse(args.workflow)
    if (result.success) {
      const { level: reportedLevel, ...fields } = result.data
      emit('worker.progress', { ...fields, reportedLevel })
    }
  } else if (exec.name === 'read' && typeof args?.file_path === 'string') {
    const match = /(?:^|\/)engineering-workflow\/references\/([a-z-]+)\.md$/.exec(args.file_path)
    if (match && WorkflowStage.safeParse(match[1]).success) emit('worker.guide', { stage: match[1] })
  }
}
