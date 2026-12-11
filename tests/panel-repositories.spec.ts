import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { Store } from '../src/app/store.ts'
import { threadFacts } from '../src/app/views/records.ts'
import { ticketDetail } from '../src/app/views/tickets.ts'
import { threadDetail } from '../src/app/views/threads.ts'
import { type Thread, type Ticket, type Trigger } from '../src/core/index.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

const host = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-panel-repo-'))
  const store = new Store(join(dir, 'test.sqlite'))
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { store, sources: new SourceRegistry(() => store.settings()), links: () => ({ url: 'https://unused.test',
    label: { zh: '备用链接', en: 'Fallback' } }) }
}
const at = '2026-09-22T00:00:00Z'
const thread = (id: string, meta: Thread['meta'] = {}): Thread => ({ key: `github:${id}`, ref: { source: 'github', id },
  createdAt: at, meta, subscriptions: [], correlated: [], pending: [] })
const message = (id: string, owner: Thread, fields: Partial<Trigger> = {}): Trigger => ({ id, source: 'github', threads: [owner.ref],
  actor: { source: 'github', id: 'alice' }, human: true, at, text: 'Please repair', meta: {}, ...fields })

it('projects recorded, qualified or original GitHub identities but never guesses ambiguous historical rows', () => {
  const view = host()
  const main = 'https://github.com/main/widgets/issues/42', extra = 'https://github.com/docs/handbook/pull/42'
  const primary = thread('42', { url: main }), additional = thread('docs/handbook:42', { url: extra })
  const conflict = thread('43', { repository: null, url: 'https://github.com/old/unknown/issues/43' })
  const correlated = thread('other/handbook:42')
  for (const value of [primary, additional, conflict, correlated]) view.store.threads.save(value)
  view.store.triggers.save(message('e', additional, { threads: [additional.ref, correlated.ref], url: `${extra}#discussion_r9` }))
  expect(threadFacts(view.store, primary)).toMatchObject({ repository: 'main/widgets', url: main })
  expect(threadDetail(view, additional.key, undefined, 20)).toMatchObject({ repository: 'docs/handbook', url: extra,
    timeline: [{ repository: 'docs/handbook', url: `${extra}#discussion_r9` }] })
  expect(threadFacts(view.store, conflict)).not.toHaveProperty('repository')
  expect(threadFacts(view.store, thread('44'))).not.toHaveProperty('repository')
  expect(threadFacts(view.store, thread('44', { url: main }))).not.toHaveProperty('repository')
  expect(threadFacts(view.store, correlated)).not.toHaveProperty('url')
  expect(threadDetail(view, correlated.key, undefined, 20)?.url).toBeUndefined()
})

it('projects a Ticket from its origin, not a context-only Thread, and preserves the originating review anchor', () => {
  const view = host()
  const original = 'https://github.com/docs/handbook/pull/42#discussion_r9'
  const origin = thread('docs/handbook:42')
  const related = thread('42', { repository: 'main/widgets', url: 'https://github.com/main/widgets/pull/42' })
  const trigger = message('e', origin, { url: original })
  const ticket: Ticket = { id: 't', title: 'Fix login', decisionId: 'd', channels: [], undelivered: ['i'], assignments: [],
    inputs: [{ id: 'i', kind: 'trigger', triggerId: trigger.id, at }], origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
    mandate: { strength: 'explicit', policyVersion: 'p', basis: { via: 'listed' }, actor: trigger.actor, scope: '' }, createdAt: at, updatedAt: at }
  view.store.triggers.save(trigger)
  view.store.tickets.save(ticket)
  view.store.threads.save({ ...related, subscriptions: [ticket.id], context: [ticket.id] })
  expect(ticketDetail(view, ticket.id)).toMatchObject({ repository: 'docs/handbook', opening: { source: 'github', url: original },
    threads: [{ repository: 'main/widgets', context: true }], inputs: [{ trigger: { repository: 'docs/handbook', url: original } }] })
  const reviewUrl = 'https://github.com/docs/handbook/pull/49', follow = thread('docs/handbook:49', { url: reviewUrl })
  view.store.threads.save(follow)
  view.store.tickets.save({ ...ticket, follows: [{ thread: follow.key, own: true }], assignments: [{ id: 'a', state: 'running',
    createdAt: at, report: { at, state: 'ready', summary: 'Ready for review' } }] })
  expect(ticketDetail(view, ticket.id)).toMatchObject({ opening: { url: original }, review: { url: reviewUrl } })
  view.store.triggers.save(message('unknown', thread('7')))
  view.store.tickets.save({ ...ticket, origin: { triggerId: 'unknown', triggerIds: ['unknown'] } })
  expect(ticketDetail(view, ticket.id)).not.toHaveProperty('repository')
})
