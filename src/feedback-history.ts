import type { FeedbackHistory } from './app/feedback.ts'

/** The newest incident owns the review, but a later receipt cannot make earlier failed samples reusable. */
export function incidentWindow(events: FeedbackHistory['events']) {
  let latest: { at: number; asOf: string } | undefined
  const samples = new Set<string>()
  for (const event of events) {
    const failed = event.action === 'merge' ? event.incidentSamples
      : event.action === 'review' && event.verdict === 'rollback' ? event.samples : undefined
    if (!failed) continue
    for (const hash of failed) samples.add(hash)
    const asOf: string = latest && Date.parse(latest.asOf) > Date.parse(event.asOf) ? latest.asOf : event.asOf
    latest = { at: event.at, asOf }
  }
  return latest && { ...latest, samples }
}
