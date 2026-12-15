import { z } from 'zod'

export const hour = 3_600_000
const hours = z.int().positive()
const settings = z.strictObject({ enabled: z.boolean(), cacheHours: hours, completedHours: hours, stoppedHours: hours,
  archiveHours: hours, intervalHours: hours.max(Math.floor(0x7fffffff / hour)) })
export type CleanupSettings = z.infer<typeof settings>

/** Validate both the draft and the server request without coercing persisted values. */
export function cleanupSettings(input: unknown) {
  const result = settings.safeParse(input)
  if (!result.success) return { error: 'cleanupHoursError' } as const
  const { cacheHours, completedHours, stoppedHours, archiveHours } = result.data
  if (cacheHours > Math.min(completedHours, stoppedHours) || archiveHours < Math.max(completedHours, stoppedHours)) {
    return { error: 'cleanupOrderError' } as const
  }
  return { data: result.data } as const
}
