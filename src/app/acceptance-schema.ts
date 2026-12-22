import { z } from 'zod'
import { validArtifact, type AcceptanceUpdate } from '../core/acceptance.ts'

const text = z.string().trim().min(1)
const stamp = { id: text, version: text, revision: z.int().positive() }
const declaration = z.strictObject({
  id: text, repository: text, criterion: text, endpoint: z.enum(['artifact', 'reviewable', 'merged', 'deployed']),
  required: z.boolean().optional(), reviewRequired: z.boolean().optional(), fingerprint: text.optional(), environment: text.optional(),
  replaces: text.optional(), dependsOn: z.array(text).optional(), artifact: text.optional(),
})

/** Strictly parse report fields; a Worker cannot supply PR facts, dispositions or computed status. */
export const AcceptanceUpdateSchema = z.strictObject({
  item: declaration
    .refine(i => (i.endpoint === 'deployed') === !!i.environment, 'Only a deployment requires an environment')
    .refine(i => i.endpoint === 'artifact' ? validArtifact(i) : !i.artifact && !i.fingerprint,
      'Only a local artifact requires a relative file and SHA-256 fingerprint').optional(),
  evidence: z.discriminatedUnion('kind', [
    z.strictObject({ ...stamp, kind: z.enum(['verification', 'review']), receipt: text }),
    z.strictObject({ ...stamp, kind: z.literal('deployment'), receipt: text, environment: text, trigger: text }),
  ]).optional(),
  seal: z.literal(true).optional(),
  integrationRequired: z.boolean().optional(),
  integration: z.strictObject({ versions: z.array(z.strictObject(stamp)).min(1), receipt: text }).optional(),
  checkpoint: z.strictObject({
    summary: text, verifiedAt: z.iso.datetime({ offset: true }),
    wait: z.strictObject({
      target: text, event: text, nextCheckAt: z.iso.datetime({ offset: true }),
      observation: z.strictObject({ until: text, actions: z.array(text).min(1) }).optional(),
    }).optional(),
  }).refine(c => !c.wait || Date.parse(c.wait.nextCheckAt) > Date.parse(c.verifiedAt), 'Next check must follow verification').optional(),
  change: z.strictObject({
    trigger: text, revision: z.int().positive(), items: z.array(text).min(1), modules: z.array(text).min(1), requirement: text,
    amendments: z.array(declaration.pick({ id: true, required: true, endpoint: true, environment: true, criterion: true, reviewRequired: true })
      .partial({ endpoint: true, criterion: true })).min(1).optional(),
  }).optional(),
}).refine(update => {
  const count = Object.values(update).filter(v => v !== undefined).length
  return update.change ? count === 1 : count > 0
}, 'Supply an update; report a confirmed change separately') satisfies z.ZodType<AcceptanceUpdate>
