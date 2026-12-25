/** The local Source: dispatches through the management API, their admission, and replies delivered into the main Session. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { key, type OutboundMessage } from '../src/core/index.ts'
import { LOCAL, LOCAL_KIND, OWNER, apply, localKind, localText, localTrigger } from '../src/sources/local.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

/** Loads the local Source's plugin into the running Runtime, as DSH does once the profile enables it. */
async function install(seeded = true) {
  const disposers: (() => unknown)[] = []
  apply({ orchestrator: h.runtime, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
  // Once installed, the kind's default Policy part, naming the owner, is saved, as the gate reads saved settings.
  if (seeded) await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]).toEqual({ allowed: [{ id: OWNER }], admission: {} }))
  await h.runtime.idle()
  return { uninstall: async () => { for (const dispose of disposers) await dispose() } }
}
const dispatch = (json: unknown) => h.api('POST', 'triggers', json)
const injected = () => h.agents.get(h.runtime.masterId)!.inject.mock.calls.map(([message]) => message as unknown as { id: string; content: readonly { text: string }[] })
  .filter(message => message.content[0]!.text.startsWith('dsh-superagent local dispatch'))

it('translates a dispatch into the owner\'s direct request on a Thread of its own, whose replies go to the main Session', () => {
  const trigger = localTrigger({ title: 'Fix the footer', body: 'The footer overlaps the **menu**.' }, 'th-1', '2026-12-11T00:00:00.000Z')
  expect(trigger).toEqual({ id: key(LOCAL, 'th-1'), source: LOCAL, threads: [{ source: LOCAL, id: 'th-1' }], actor: { source: LOCAL, id: OWNER },
    human: true, addressed: 'direct', at: '2026-12-11T00:00:00.000Z', text: '# Fix the footer\n\nThe footer overlaps the **menu**.',
    channel: { source: LOCAL, thread: 'local:th-1', address: { thread: 'th-1' } }, meta: { title: 'Fix the footer' } })
})

it('answers 202 with the Trigger id, stores each dispatch on a new Thread and hands it to the main Session as an explicit request', async () => {
  await install()
  const first = await dispatch({ title: '  Fix the footer  ', body: 'The footer overlaps the menu.' })
  const second = await dispatch({ title: 'Fix the footer', body: 'The footer overlaps the menu.' })
  expect(first).toEqual({ status: 202, body: { trigger_id: expect.any(String) } })
  const id = first.body.trigger_id as string
  expect(second.body.trigger_id).not.toBe(id)
  const trigger = h.runtime.store.triggers.get(id)!
  expect(trigger).toMatchObject({ source: LOCAL, actor: { source: LOCAL, id: OWNER }, human: true, addressed: 'direct', meta: { title: 'Fix the footer' } })
  expect(h.runtime.store.triggers.get(second.body.trigger_id as string)!.threads[0]!.id).not.toBe(trigger.threads[0]!.id)
  // The Thread is named after the title, and the Trigger is listed like any other.
  expect(h.runtime.store.threads.get(`local:${trigger.threads[0]!.id}`)).toMatchObject({ meta: { label: 'Fix the footer' } })
  expect(h.runtime.store.read.triggers({ source: LOCAL }, 0, 10).items.map(item => item.id)).toContain(id)
  await h.runtime.idle()
  expect(h.runtime.engine.candidate(id)?.strength).toBe('explicit')
  expect(h.candidates()).toContain(id)
})

it('refuses a dispatch that is malformed, while the Source is off, and before its plugin is installed', async () => {
  expect(await dispatch({ title: 'Fix', body: 'Body' })).toEqual({ status: 404, body: { error: 'The local Source is not installed' } })
  await install()
  for (const [json, problem] of [
    [{ title: '   ', body: 'Body' }, 'title: title is empty'],
    [{ title: 'x'.repeat(201), body: 'Body' }, 'title: title exceeds 200 characters'],
    [{ title: 'Fix', body: ' \n' }, 'body: body is empty'],
    [{ title: 'Fix', body: 'x'.repeat(20001) }, 'body: body exceeds 20000 characters'],
    [{ title: 'Fix' }, 'body: '],
    [{ title: 'Fix', body: 'Body', repo: 'widgets' }, 'Unrecognized key'],
  ] as const) {
    const answer = await dispatch(json)
    expect(answer.status, JSON.stringify(json)).toBe(400)
    expect(answer.body.error).toContain(problem)
  }
  expect((await dispatch({ title: 'x'.repeat(200), body: 'x'.repeat(20000) })).status).toBe(202)
  await h.runtime.settings.save('source:local', { enabled: false, config: {} }, h.runtime.store.blockRevision('source:local'), 'panel')
  expect(await dispatch({ title: 'Fix', body: 'Body' })).toEqual({ status: 409, body: { error: 'The local Source is off' } })
  // Only the valid dispatch was taken in.
  expect(h.runtime.store.read.triggers({ source: LOCAL }, 0, 10).items).toHaveLength(1)
})

it('keeps a saved Policy part, and an owner removed from it makes a dispatch no explicit request', async () => {
  const { uninstall } = await install()
  const policy = h.runtime.store.settings().policy
  await h.runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, [LOCAL]: { allowed: [], admission: {} } } },
    h.runtime.store.blockRevision('policy'), 'panel')
  await uninstall()
  const revision = h.runtime.store.blockRevision('policy')
  await install(false)
  expect(h.runtime.store.blockRevision('policy')).toBe(revision)
  expect(h.runtime.store.settings().policy.sources[LOCAL]).toEqual({ allowed: [], admission: {} })
  const { body } = await dispatch({ title: 'Fix', body: 'Body' })
  await h.runtime.idle()
  expect(h.runtime.engine.candidate(body.trigger_id as string)).toBeUndefined()
  expect(h.runtime.store.triggers.disposition(body.trigger_id as string)?.decisionId).toBeDefined()
})

it('never ignores a dispatch: the main Session accepts it, and its acknowledgement reaches the main Session once', async () => {
  await install()
  const { body } = await dispatch({ title: 'Fix the footer', body: 'The footer overlaps the menu.' })
  const id = body.trigger_id as string
  await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [{ kind: 'ignore', trigger_id: id, reason: 'chat' }] }) as
    { results: Record<string, unknown>[] }
  expect(results).toEqual([{ trigger_id: id, kind: 'ignore', refused: expect.stringContaining('never ignore it') }])
  const accepted = await h.route({ kind: 'accept', trigger_id: id, title: 'Fix the footer', session_title: 'Fix the footer', branch: 'fix/footer', worktree_name: 'fix-footer', acknowledgement: 'On it: the footer.' })
  await h.runtime.idle(); await h.runtime.sendReplies()
  const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
  const ack = key('ack', id)
  expect(h.runtime.store.replyStatus(ack)).toBe('sent')
  expect(injected()).toEqual([expect.objectContaining({ content: [expect.objectContaining({
    text: `dsh-superagent local dispatch acknowledgement for ticket ${ticketId} “已创建工单 #1 · Fix the footer” (thread ${h.runtime.store.triggers.get(id)!.channel!.thread}):\n\nOn it: the footer.` })] })])
  // A retry of a message the main Session holds already delivers nothing more.
  const context = h.runtime.context(LOCAL_KIND)
  await context.mainSession(`${LOCAL}:${ack}`, 'again', 'again')
  expect(injected()).toHaveLength(1)
})

it('identifies the accepted ticket in Dispatcher history, without treating a later acknowledgement as creation', async () => {
  const session = vi.fn(async () => true)
  const ticket = { ticketNumber: 125, title: 'Fix footer', origin: { triggerId: 'request', triggerIds: ['request'] } }
  const kind = localKind({ main: vi.fn(), session, ticket: () => ticket, label: () => 'Shared request' })
  const message: OutboundMessage = { id: key('ack', 'request'), kind: 'acknowledgement', ticketId: 't1', text: 'On it.',
    channel: { source: LOCAL, thread: 'local:th', address: { thread: 'th', session: 'dispatcher' } } }
  await kind.channel!.send({ commands: undefined as never }, message)
  await kind.channel!.send({ commands: undefined as never }, { ...message, id: key('ack', 'follow-up') })
  expect(session.mock.calls).toEqual([
    ['dispatcher', `local:${message.id}`, expect.stringContaining('已创建工单 #125 · Fix footer'), '已创建工单 #125 · Fix footer', false],
    ['dispatcher', `local:${key('ack', 'follow-up')}`, expect.stringContaining('工单 #125 · Fix footer'), '工单 #125 · Fix footer', false],
  ])
})

it('delivers each message under its own id and retries one the main Session could not take', async () => {
  const main = vi.fn(async () => {}).mockRejectedValueOnce(new Error('no main Session yet'))
  const session = vi.fn(async () => true)
  const kind = localKind({ main, session })
  const message: OutboundMessage = { id: 'm1', kind: 'reply', text: 'Done: PR #3.', ticketId: 't1', channel: { source: LOCAL, thread: 'local:th', address: { thread: 'th' } } }
  await expect(kind.channel!.send({ commands: undefined as never }, message)).rejects.toThrow('no main Session yet')
  expect(await kind.channel!.send({ commands: undefined as never }, message)).toBe('sent')
  expect(main.mock.calls).toEqual([['local:m1', localText(message), 'dsh-superagent local dispatch reply'],
    ['local:m1', localText(message), 'dsh-superagent local dispatch reply']])
  // A dispatch without a Dispatcher Session never reaches another Session.
  expect(session).not.toHaveBeenCalled()
  expect(kind.channel!.link({ thread: 'th' }, {})).toEqual({ url: '', label: { zh: '主 Session', en: 'Main Session' } })
})
