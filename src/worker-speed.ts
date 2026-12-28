/** Shared by the settings panel and its save endpoint. Older hosts omit model speeds. */
import type { ModelCatalog } from './app/api.ts'

export const WORKER_SPEEDS = ['standard', 'fast', 'ultrafast'] as const
export type WorkerSpeed = typeof WORKER_SPEEDS[number]

export function workerSpeeds(catalog: ModelCatalog | undefined, provider: string, model: string): WorkerSpeed[] {
  if (provider !== 'openai-codex' && provider !== 'openai') return []
  const listed = catalog?.groups.find(group => group.id === provider)?.models.find(item => item.id === model)?.speeds
  const speeds = listed?.filter((speed): speed is WorkerSpeed => WORKER_SPEEDS.some(known => known === speed)) ?? []
  return speeds.some(speed => speed !== 'standard') ? speeds : []
}
