import { expect, it } from 'vitest'
import { UserError } from '../src/core/errors.ts'
import { AcceptanceUpdateSchema } from '../src/app/acceptance-schema.ts'
import { applyAcceptance, observeAcceptance, requiredIds, type PullFact } from '../src/core/acceptance.ts'

const api: PullFact = { repository: 'acme/api', number: 42, sha: 'abc', state: 'open', draft: false, thread: 'github:42' }
const web: PullFact = { ...api, repository: 'acme/web', sha: 'def', thread: 'github:acme/web:42' }
const item = (id: string, pull: PullFact) => ({ id, repository: pull.repository, criterion: 'Pass smoke test', endpoint: 'merged' as const })
const verified = (id: string, version: string, revision = 1) => ({ id, version, revision, kind: 'verification' as const, receipt: 'CI #101' })

it.each([true, false])('A01: two repositories’ PR #42 leave a partial delivery (merge first: %s)', mergeFirst => {
  const first = applyAcceptance(undefined, { item: item('api', api), evidence: verified('api', api.sha) }, api)
  const both = applyAcceptance(first, { item: item('web', web), evidence: verified('web', web.sha) }, web)
  const events: PullFact[] = [{ ...api, state: 'merged' }, { ...web, state: 'closed' }]
  const result = (mergeFirst ? events : events.reverse()).reduce(observeAcceptance, both)
  expect(result).toMatchObject({ status: 'decision', partial: true, items: [
    { id: 'api', status: 'met', pull: { state: 'merged' } }, { id: 'web', status: 'decision', pull: { state: 'closed' } },
  ] })
  expect(both.items.map(i => i.status)).toEqual(['pending', 'pending'])
})

it('holds acceptance until the full list is sealed, then allows only re-reports and replacements', () => {
  const report = { item: item('api', api), evidence: verified('api', api.sha) }
  const first = applyAcceptance(undefined, report, api)
  const merged = { ...api, state: 'merged' as const }
  const progress = observeAcceptance(first, merged)
  expect(progress).toMatchObject({ sealed: false, status: 'pending', partial: true, items: [{ status: 'met' }] })
  const sealed = applyAcceptance(progress, AcceptanceUpdateSchema.parse({ seal: true }))
  expect(sealed).toMatchObject({ sealed: true, status: 'met', partial: false })
  expect(applyAcceptance(sealed, { ...report, seal: true }, merged)).toEqual(sealed)
  expect(() => applyAcceptance(sealed, { item: item('web', web) }, web)).toThrow(UserError)
  const replaced = applyAcceptance(sealed, { item: { ...item('next', api), replaces: 'api' } }, { ...api, number: 43, thread: 'github:43' })
  expect(replaced).toMatchObject({ sealed: true, status: 'pending' })
  expect(AcceptanceUpdateSchema.safeParse({ seal: false }).success).toBe(false)
  expect(() => applyAcceptance(undefined, { seal: true })).toThrow(UserError)
})

it('returns an actionable refusal for a stale report rather than an internal error', () => {
  const stale = () => applyAcceptance(undefined, { evidence: verified('absent', 'abc') })
  expect(stale).toThrow(UserError)
  expect(stale).toThrow(expect.objectContaining({ code: 'notAdmissible', values: { reason: 'Stale evidence' } }))
})

it('binds only Source facts, with immutable, idempotent registration per repository and PR', () => {
  const report = { item: item('api', api), evidence: verified('api', api.sha) }
  expect(AcceptanceUpdateSchema.safeParse({ item: { ...report.item, pull: api } }).success).toBe(false)
  expect(() => applyAcceptance(undefined, { item: report.item })).toThrow()
  expect(() => applyAcceptance(undefined, { item: report.item }, web)).toThrow()
  const initial = applyAcceptance(undefined, report, api)
  expect(applyAcceptance(initial, report, api)).toEqual(initial)
  expect(() => applyAcceptance(initial, { item: item('copy', api) }, api)).toThrow()
  expect(() => applyAcceptance(initial, { item: { ...report.item, criterion: 'Changed' } }, api)).toThrow()
  const other = { ...api, number: 43, thread: 'github:43' }
  expect(() => applyAcceptance(initial, report, other)).toThrow()
  expect(applyAcceptance(initial, { item: item('other', other) }, other).items).toHaveLength(2)
  expect(observeAcceptance(initial, { ...other, state: 'merged' })).toEqual(initial)
})

const docs = { id: 'docs', repository: 'manual', criterion: 'Published guide', endpoint: 'artifact' as const,
  artifact: 'out/guide.txt', fingerprint: 'f'.repeat(64) }

it('binds local evidence to the registered relative file and its SHA-256 fingerprint', () => {
  for (const artifact of [undefined, '/tmp/file', '..\\outside', 'C:\\tmp\\out', 'sub/../file']) {
    expect(AcceptanceUpdateSchema.safeParse({ item: { ...docs, artifact } }).success).toBe(false)
  }
  expect(AcceptanceUpdateSchema.safeParse({ item: { ...docs, fingerprint: 'digest' } }).success).toBe(false)
  expect(AcceptanceUpdateSchema.safeParse({ item: { ...item('api', api), artifact: 'out' } }).success).toBe(false)
  const forged = { ...docs, pull: api }
  expect(() => applyAcceptance(undefined, { item: forged })).toThrow(UserError)
  const report = AcceptanceUpdateSchema.parse({ item: docs, evidence: verified('docs', docs.fingerprint) })
  const registered = applyAcceptance(undefined, report)
  expect(registered.items[0]).toMatchObject({ ...docs, status: 'met' })
  expect(() => applyAcceptance(registered, { item: { ...docs, artifact: 'other/file' } })).toThrow(UserError)
})

it('requires matching local and review receipts, but not optional items or a merge for a reviewable PR', () => {
  const local = applyAcceptance(undefined, { item: docs })
  expect(local.status).toBe('pending')
  expect(() => applyAcceptance(local, { evidence: verified('docs', 'wrong') })).toThrow()
  const done = applyAcceptance(local, { evidence: verified('docs', docs.fingerprint) })
  expect(applyAcceptance(done, { seal: true }).status).toBe('met')
  const optional = applyAcceptance(done, { item: { ...item('web', web), required: false } }, { ...web, state: 'closed' })
  expect(applyAcceptance(optional, { seal: true }).status).toBe('met')
  const pr = applyAcceptance(optional, { seal: true, item: { ...item('api', api), endpoint: 'reviewable', reviewRequired: true },
    evidence: verified('api', api.sha) }, { ...api, draft: true })
  const reviewed = applyAcceptance(pr, { evidence: { ...verified('api', api.sha), kind: 'review', receipt: 'review #123' } })
  expect(reviewed.status).toBe('pending')
  expect(observeAcceptance(pr, api).status).toBe('pending')
  expect(observeAcceptance(reviewed, api).status).toBe('met')
  expect(() => applyAcceptance(undefined, { item: { ...docs, fingerprint: undefined } })).toThrow()
  expect(() => applyAcceptance(undefined, { item: docs }, api)).toThrow()
})

it('counts a deployment only for a merged, verified version with a trigger and the requested environment', () => {
  const deploy = { ...item('api', api), endpoint: 'deployed' as const, environment: 'staging' }
  const pending = applyAcceptance(undefined, { seal: true, item: deploy, evidence: verified('api', api.sha) }, api)
  const evidence = { ...verified('api', api.sha), kind: 'deployment' as const, receipt: 'run 2', trigger: 'user-3', environment: 'staging' }
  expect(() => applyAcceptance(pending, { evidence })).toThrow()
  const merged = observeAcceptance(pending, { ...api, state: 'merged' })
  expect(merged.status).toBe('pending')
  expect(AcceptanceUpdateSchema.safeParse({ evidence: { ...evidence, trigger: undefined } }).success).toBe(false)
  expect(() => applyAcceptance(merged, { evidence: { ...evidence, environment: 'production' } })).toThrow()
  expect(applyAcceptance(merged, { evidence }).status).toBe('met')
})

const stamp = (id: string, version: string, revision = 1) => ({ id, version, revision })
const integration = { receipt: 'smoke #1', versions: [stamp('web', web.sha), stamp('api', api.sha)] }

it('A02: requires the entire version combination; a push invalidates only related receipts, even on re-report', () => {
  const apiItem = { ...item('api', api), endpoint: 'reviewable' as const }
  const first = applyAcceptance(undefined, { item: apiItem, evidence: verified('api', api.sha), integrationRequired: true }, api)
  const both = applyAcceptance(first, { seal: true, item: item('web', web), evidence: verified('web', web.sha) }, { ...web, state: 'merged' })
  expect(both.status).toBe('pending')
  expect(() => applyAcceptance(both, { integrationRequired: false })).toThrow()
  expect(() => applyAcceptance(both, { integration: { ...integration, versions: [stamp('web', web.sha), stamp('web', web.sha)] } })).toThrow()
  const complete = applyAcceptance(both, { integration })
  expect(complete.status).toBe('met')
  const push = { ...api, sha: 'fed' }
  const changed = observeAcceptance(complete, push)
  expect(applyAcceptance(complete, { item: apiItem }, push)).toEqual(changed)
  expect(changed.integration).toBeUndefined()
  expect(changed.items[0]?.evidence).toEqual([])
  expect(changed.items[1]).toEqual(complete.items[1])
  expect(() => applyAcceptance(changed, { evidence: verified('api', api.sha) })).toThrow()
  const tested = applyAcceptance(changed, { evidence: verified('api', push.sha) })
  expect(tested.status).toBe('pending')
  expect(() => applyAcceptance(tested, { integration })).toThrow()
  expect(applyAcceptance(tested, { integration: { receipt: 'smoke #2', versions: [stamp('api', push.sha), stamp('web', web.sha)] } }).status).toBe('met')
})

it('A02: a registered replacement supersedes a closure without taking over evidence or weakening the endpoint', () => {
  const one = applyAcceptance(undefined, { item: item('api', api), evidence: verified('api', api.sha), integrationRequired: true }, api)
  const both = applyAcceptance(one, { seal: true, item: item('web', web), evidence: verified('web', web.sha), integration }, { ...web, state: 'merged' })
  const successor = { ...api, number: 43, thread: 'github:43' }
  const replacement = { ...item('next', successor), replaces: 'api' }
  expect(() => applyAcceptance(both, { item: { ...replacement, required: false } }, successor)).toThrow()
  expect(() => applyAcceptance(both, { item: { ...replacement, endpoint: 'reviewable' } }, successor)).toThrow()
  const replaced = applyAcceptance(both, { item: replacement }, successor)
  const closed = observeAcceptance(replaced, { ...api, state: 'closed' })
  expect(closed).toMatchObject({ status: 'pending', items: [
    { status: 'replaced' }, { status: 'met' }, { id: 'next', status: 'pending', evidence: [] },
  ] })
  expect(closed.integration).toBeUndefined()
  expect(() => applyAcceptance(closed, { evidence: verified('api', api.sha) })).toThrow()
  expect(() => applyAcceptance(closed, { integration })).toThrow()
  expect(() => applyAcceptance(closed, { item: { ...replacement, id: 'third' } }, { ...successor, number: 44 })).toThrow()
  const verifiedNext = applyAcceptance(closed, { evidence: verified('next', successor.sha),
    integration: { receipt: 'smoke #2', versions: [stamp('next', successor.sha), stamp('web', web.sha)] } })
  expect(observeAcceptance(verifiedNext, { ...successor, state: 'merged' }).status).toBe('met')
})

it('follows replaced prerequisites, rejects unknown and cyclic dependencies, and fences dependent receipts', () => {
  expect(() => applyAcceptance(undefined, { item: { ...docs, dependsOn: ['missing'] } })).toThrow(/dependency/)
  const base = applyAcceptance(undefined, { item: { ...item('api', api), required: false } }, api)
  const plan = applyAcceptance(base, { seal: true, item: { ...docs, dependsOn: ['api'] }, evidence: verified('docs', docs.fingerprint) })
  expect(plan.status).toBe('pending')
  expect(observeAcceptance(plan, { ...api, state: 'closed' }).status).toBe('decision')
  const successor = { ...api, number: 43, thread: 'github:43' }
  const replacement = { ...item('next', successor), replaces: 'api' }
  expect(() => applyAcceptance(plan, { item: { ...replacement, dependsOn: ['docs'] } }, successor)).toThrow(/cycl/i)
  const replaced = applyAcceptance(plan, { item: replacement, evidence: verified('next', successor.sha) }, successor)
  const merged = observeAcceptance(replaced, { ...successor, state: 'merged' })
  expect(merged.items[1]).toMatchObject({ status: 'pending', evidence: [], revision: 2 })
  expect(() => applyAcceptance(merged, { evidence: verified('docs', docs.fingerprint) })).toThrow()
  expect(applyAcceptance(merged, { evidence: verified('docs', docs.fingerprint, 2) }).status).toBe('met')
  const pushed = observeAcceptance(plan, { ...api, sha: 'fed' })
  expect(() => applyAcceptance(pushed, { evidence: verified('docs', docs.fingerprint) })).toThrow()
})

it('A03: confirmed changes persist the original scope, fence old evidence transitively, and preserve unrelated results', () => {
  const apiItem = { ...item('api', api), reviewRequired: true }
  const initial = applyAcceptance(undefined, { item: apiItem, evidence: verified('api', api.sha) }, { ...api, state: 'merged' })
  const reviewed = applyAcceptance(initial, { evidence: { ...verified('api', api.sha), kind: 'review' } })
  const consumer = applyAcceptance(reviewed, { item: { ...docs, dependsOn: ['api'] }, evidence: verified('docs', docs.fingerprint) })
  const before = applyAcceptance(consumer, { seal: true, item: item('web', web), evidence: verified('web', web.sha),
    integrationRequired: true, integration: { ...integration, versions: [...integration.versions, stamp('docs', docs.fingerprint)] } }, { ...web, state: 'merged' })
  expect(before.status).toBe('met')
  const change = { trigger: 'human-1', revision: 1, requirement: 'Check both formats', items: ['api'], modules: ['export'] }
  expect(() => applyAcceptance(before, { change: { ...change, items: ['missing'] } })).toThrow()
  expect(() => applyAcceptance(before, { change, evidence: verified('api', api.sha, 2) })).toThrow()
  const changed = applyAcceptance(JSON.parse(JSON.stringify(before)), { change })
  expect(changed).toMatchObject({ revision: 2, status: 'pending',
    changes: [{ ...change, revision: 2, previousRevision: 1, repositories: ['acme/api'] }],
    items: [{ criterion: apiItem.criterion, revision: 2, evidence: [] }, { revision: 2, evidence: [] }, before.items[2]],
  })
  expect(changed.integration).toBeUndefined()
  expect(() => applyAcceptance(changed, { change: { ...change, trigger: 'human-2' } })).toThrow()
  expect(() => applyAcceptance(changed, { change: { ...change, revision: 2 } })).toThrow()
  expect(() => applyAcceptance(changed, { evidence: verified('api', api.sha) })).toThrow()
  expect(() => applyAcceptance(changed, { evidence: verified('docs', docs.fingerprint) })).toThrow()
  expect(() => applyAcceptance(changed, { integration: before.integration })).toThrow()
  const tested = applyAcceptance(changed, { evidence: verified('api', api.sha, 2) })
  expect(tested.items[0]?.status).toBe('pending')
  const rechecked = applyAcceptance(tested, { evidence: { ...verified('api', api.sha, 2), kind: 'review' } })
  expect(applyAcceptance(rechecked, { evidence: verified('docs', docs.fingerprint, 2), integration: { receipt: 'new',
    versions: [stamp('api', api.sha, 2), stamp('web', web.sha), stamp('docs', docs.fingerprint, 2)] } }).status).toBe('met')
})

it('amends only confirmed items, preserves prior terms and can withdraw a closed obligation', () => {
  const first = applyAcceptance(undefined, { item: item('api', api), evidence: verified('api', api.sha) }, api)
  const blocked = applyAcceptance(first, { seal: true, item: item('web', web) }, { ...web, state: 'closed' })
  const change = { trigger: 'user-1', revision: 1, requirement: 'Review the API only; cancel web', items: ['api', 'web'], modules: ['UI'],
    amendments: [{ id: 'api', endpoint: 'reviewable' as const, criterion: 'API ready', reviewRequired: true }, { id: 'web', required: false }] }
  expect(blocked.status).toBe('decision')
  const changed = applyAcceptance(blocked, AcceptanceUpdateSchema.parse({ change }))
  expect(changed).toMatchObject({ status: 'pending', items: [
    { endpoint: 'reviewable', criterion: 'API ready', reviewRequired: true, evidence: [] }, { required: false, status: 'pending' },
  ], changes: [{ amendments: change.amendments, previousTerms: [
    { id: 'api', criterion: 'Pass smoke test', endpoint: 'merged', reviewRequired: false }, { id: 'web', required: true },
  ] }] })
  expect(requiredIds(changed)).toEqual(new Set(['api']))
  const tested = applyAcceptance(changed, { evidence: verified('api', api.sha, 2) })
  expect(tested.status).toBe('pending')
  expect(applyAcceptance(tested, { evidence: { ...verified('api', api.sha, 2), kind: 'review' } }).status).toBe('met')
  expect(() => applyAcceptance(blocked, { change: { ...change, items: ['api'] } })).toThrow(UserError)
  expect(() => applyAcceptance(blocked, { change: { ...change, amendments: [{ id: 'web', endpoint: 'artifact' }] } })).toThrow(UserError)
  expect(() => applyAcceptance(blocked, { change: { ...change, amendments: [{ id: 'api', endpoint: 'deployed' }] } })).toThrow(UserError)
  expect(() => applyAcceptance(blocked, { change: { ...change, amendments: [{ id: 'api', required: true }, { id: 'api', required: false }] } })).toThrow(UserError)
  expect(AcceptanceUpdateSchema.safeParse({ change: { ...change, amendments: [{ id: 'api', repository: 'other' }] } }).success).toBe(false)
})

it('persists the latest checkpoint and bounded wait without turning observations into evidence', () => {
  const wait = { target: 'CI #55', event: 'completed', nextCheckAt: '2026-12-10T08:00:00Z',
    observation: { until: 'CI completed or release freeze', actions: ['read status'] } }
  const checkpoint = { summary: 'Queued', verifiedAt: '2026-12-10T15:00:00+08:00', wait }
  const waiting = applyAcceptance(undefined, { checkpoint })
  expect(waiting).toMatchObject({ status: 'pending', checkpoint })
  expect(AcceptanceUpdateSchema.safeParse({ checkpoint: { ...checkpoint, wait: { ...wait, observation: { until: 'done' } } } }).success).toBe(false)
  expect(() => AcceptanceUpdateSchema.parse({ checkpoint: { ...checkpoint, verifiedAt: wait.nextCheckAt } })).toThrow()
  const current = applyAcceptance(waiting, { checkpoint: { summary: 'Finished', verifiedAt: wait.nextCheckAt } })
  expect(current.checkpoint?.wait).toBeUndefined()
  expect(() => applyAcceptance(current, { checkpoint })).toThrow()
  expect(current.status).toBe('pending')
  expect(AcceptanceUpdateSchema.safeParse({}).success).toBe(false)
})

it('counts an unverified merge as partial without issuing a decision for a separate optional closure', () => {
  const merged = applyAcceptance(undefined, { item: item('api', api) }, { ...api, state: 'merged' })
  const blocked = applyAcceptance(merged, { item: item('web', web) }, { ...web, state: 'closed' })
  const extra = { ...api, number: 99, thread: 'github:99' }
  const next = applyAcceptance(blocked, { item: { ...item('extra', extra), required: false } }, { ...extra, state: 'closed' })
  expect(next).toMatchObject({ status: 'decision', partial: true, items: [{ status: 'pending' }, { status: 'decision' }, { status: 'pending' }] })
  expect(requiredIds(next)).toEqual(new Set(['api', 'web']))
  const dependedOn = applyAcceptance(next, { item: { ...docs, dependsOn: ['extra'] } })
  expect(requiredIds(dependedOn)).toEqual(new Set(['api', 'web', 'docs', 'extra']))
  expect(dependedOn.items[2]?.status).toBe('decision')
  const replacement = { ...extra, number: 100, thread: 'github:100' }
  const replaced = applyAcceptance(dependedOn, { item: { ...item('next', replacement), replaces: 'extra' } }, replacement)
  expect(requiredIds(replaced)).toEqual(new Set(['api', 'web', 'docs', 'next']))
})
