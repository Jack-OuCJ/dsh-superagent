/**
 * Super Agent Dispatcher: dispatches from a Dispatcher Session carry it as their reply address, their tickets' messages come
 * back into it, and its replies reach the same ticket; two Dispatchers never see each other's replies, a reply is never
 * guessed between several dispatches, and dispatches without a Dispatcher keep replying into the main Session.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { ticketCard } from '../src/app/cards.ts'
import { Commands } from '../src/infra/commands.ts'
import { key } from '../src/core/index.ts'
import { observePull } from '../src/sources/github-pull.ts'
import { githubKind } from '../src/sources/github.ts'
import { DISPATCHER_PRESET, DISPATCHER_PROMPT, apply as applyDispatcher } from '../src/dispatcher.ts'
import { DISPATCHER_THREADS, LOCAL, LOCAL_KIND, OWNER, apply as applyLocal, dispatchLocal } from '../src/sources/local.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

type Run = (args: unknown) => Promise<Record<string, unknown>>
/** Loads the local Source's plugin into the running Runtime, as DSH does once the profile enables it. */
async function installLocal() {
  applyLocal({ orchestrator: h.runtime, effect: (effect: () => unknown) => { effect() } } as never)
  await vi.waitFor(() => expect(h.runtime.store.settings().policy.sources[LOCAL]).toEqual({ allowed: [{ id: OWNER }], admission: {} }))
  await h.runtime.idle()
}
/**
 * Opens Session `id` under the Dispatcher preset, whose plugin DSH mounts into the Session's own scope, and returns its tools,
 * each called on behalf of the Session as DSH's agent loop does, and the prompt sections it registered.
 */
async function dispatcher(id: string) {
  await h.controller.create({ sessionId: id, agentPreset: DISPATCHER_PRESET })
  const agent = h.agents.get(id)!
  const tools = new Map<string, { execute: (args: unknown, execution: unknown) => Promise<Record<string, unknown>> }>()
  const sections: { name: string; text: () => string }[] = []
  applyDispatcher({ orchestrator: h.runtime, effect: (effect: () => unknown) => { effect() },
    tools: { register: (tool: { name: string }) => { tools.set(tool.name, tool as never); return () => {} } },
    systemPrompt: { section: (section: never) => { sections.push(section); return () => {} } } } as never)
  const call = (name: string): Run => args => tools.get(name)!.execute(args, { agent, signal: new AbortController().signal })
  return { id, agent, sections, tools, dispatch: call('superagent_dispatch'), reply: call('superagent_reply'), list: call('superagent_dispatches'),
    /** The texts of the ticket messages that woke the Session. */
    woken: () => h.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === id && call.mode === 'queue').map(call => call.text),
    /** The texts put into its history without waking it. */
    injected: () => agent.inject.mock.calls.map(([message]) => (message as UserMessage).content.map(block => block.type === 'text' ? block.text : '').join('')) }
}
type Dispatcher = Awaited<ReturnType<typeof dispatcher>>
const mainInjected = () => h.agents.get(h.runtime.masterId)!.inject.mock.calls
  .map(([message]) => (message as UserMessage).content.map(block => block.type === 'text' ? block.text : '').join(''))
  .filter(text => text.startsWith('dsh-superagent local dispatch'))

/** Dispatches from `from` and accepts the dispatch as a new ticket, as the main Session does. */
async function dispatched(from: Dispatcher, title: string) {
  const sent = await from.dispatch({ title, body: `${title}, please.` })
  await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: sent.trigger_id, title, session_title: title, worktree_name: title.toLowerCase().replaceAll(' ', '-'),
    branch: 'chore/dispatch', acknowledgement: `On it: ${title}.` })
  await h.runtime.idle(); await h.runtime.sendReplies()
  const ticketId = (accepted.ticket as { ticket_id: string }).ticket_id
  return { triggerId: sent.trigger_id as string, thread: sent.thread as string, ticketId, worker: `worker-${ticketId}` }
}
/** The worker asks the deployer `question`, and the main Session relays it as the ticket's attention. */
async function ask(ticket: { ticketId: string; worker: string }, question: string) {
  await h.runTool(ticket.worker, 'orchestrator_report', { state: 'progress', summary: 'needs a decision', human_action: question })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.ticketId, purpose: 'attention', human_action: question,
    text: question })).toEqual({ status: 'sent' })
  await h.runtime.sendReplies()
}

it('instructs the Dispatcher to hand off requests without inspecting source by default', async () => {
  const a = await dispatcher('dispatcher-a')
  const prompt = a.sections.find(section => section.name === 'dsh-superagent-dispatcher')?.text()
  expect(prompt).toContain('dispatch it directly unless they ask to discuss or investigate first.')
  expect(prompt).toContain('Use only the repository index')
  expect(prompt).toContain('Do not read or search project source code')
  expect(prompt).toMatch(/Only if the deployer explicitly asks .* may you inspect source code read-only/)
  expect(prompt).toContain('待 Orchestrator 判断')
})

it('allows read-only source inspection for an explicit discussion without treating it as a dispatch', async () => {
  const a = await dispatcher('dispatcher-a')
  const prompt = a.sections.find(section => section.name === 'dsh-superagent-dispatcher')?.text()
  expect(prompt).toMatch(/Only if the deployer explicitly asks .* discuss requirements or work out an approach together may you inspect source code read-only/)
  expect(prompt).toContain('discuss options and trade-offs with the deployer')
  expect(prompt).toContain('A discussion alone is not a dispatch request.')
  expect(prompt).toContain('When the deployer asks you to proceed, carry over only the decisions they confirmed.')
})

it('runs a dispatch end to end in its Dispatcher Session: question, answer on the same ticket, result', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  expect(a.sections.map(section => section.text())).toEqual([DISPATCHER_PROMPT])
  const ticket = await dispatched(a, 'Fix the footer')
  // The reply address is the calling Session, taken from the call, and is stored with the Trigger.
  expect(h.runtime.store.triggers.get(ticket.triggerId)!.channel).toEqual({ source: LOCAL, thread: ticket.thread,
    address: { thread: ticket.thread.slice('local:'.length), session: 'dispatcher-a' } })
  expect(h.runtime.engine.candidate(ticket.triggerId)).toBeUndefined()
  // The acknowledgement goes into the Dispatcher's history without waking it; nothing reaches the main Session.
  expect(a.injected()).toEqual([expect.stringContaining('On it: Fix the footer.')])
  expect(a.woken()).toEqual([])
  expect(mainInjected()).toEqual([])

  await ask(ticket, 'Desktop too?')
  expect(a.woken()).toEqual([expect.stringMatching(new RegExp(`^dsh-superagent ticket ${ticket.ticketId} reply on thread ${ticket.thread} “Fix the footer”:\\n\\nDesktop too\\?`))])
  expect(a.woken()[0]).toContain(`superagent_reply (thread ${ticket.thread})`)

  // The deployer answers in place; it reaches the same ticket's worker, opens no ticket and starts no Eval.
  h.deliveries.mockClear()
  const tickets = h.runtime.store.tickets.list().length
  const answer = await a.reply({ text: 'Yes, desktop too.' })
  await h.runtime.idle()
  expect(answer).toEqual({ trigger_id: expect.any(String), thread: ticket.thread,
    delivered_to: [{ ticket_id: ticket.ticketId, title: 'Fix the footer', state: 'open', question: 'Desktop too?' }] })
  expect(h.relays(ticket.worker)).toEqual([expect.objectContaining({ trigger_id: answer.trigger_id, text: 'Yes, desktop too.' })])
  expect(h.runtime.store.triggers.disposition(answer.trigger_id as string)).toMatchObject({ fanout: [ticket.ticketId] })
  expect(h.candidates()).toEqual([])
  expect(h.runtime.store.tickets.list()).toHaveLength(tickets)

  // The worker acknowledges the answer and finishes; both come back to the Dispatcher, none to the main Session.
  await h.runTool(ticket.worker, 'orchestrator_ack', { trigger_id: answer.trigger_id, text: 'On it: desktop too.' })
  await h.runTool(ticket.worker, 'orchestrator_report', { state: 'ready', summary: 'PR #7 is ready.', human_action: null })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.ticketId, purpose: 'result', text: 'PR #7 is ready for review.' }))
    .toEqual({ status: 'sent' })
  await h.runtime.sendReplies()
  expect(a.injected().at(-1)).toContain('On it: desktop too.')
  expect(a.woken().at(-1)).toContain('PR #7 is ready for review.')
  expect(mainInjected()).toEqual([])
})

const draft = { state: 'open', draft: true, html_url: 'https://github.com/acme/widgets/pull/42', user: { login: 'agent-bot' },
  head: { sha: 'abc', ref: 'chore/dispatch', repo: { full_name: 'acme/widgets' } } }

it('delivers the agreed draft once to the originating Dispatcher before merge, without granting ready', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a'), b = await dispatcher('dispatcher-b')
  const { worker, ticketId } = await dispatched(a, 'Fix footer')
  const report = (args: object) => h.runTool(worker, 'orchestrator_report', { pr_number: 42, summary: 'Internal evidence', ...args })
  vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await report({ state: 'progress' })
  const change = await a.reply({ text: '只看代码，跑单测后把草稿发来，不用界面和模型实测。' })
  await h.runtime.idle(); h.step(worker)
  expect(a.woken()).toEqual([])
  const handoff = { trigger_id: change.trigger_id, verified: '353 项单测通过', unverified: '界面和模型实测' }
  await report({ state: 'handoff', handoff })
  await report({ state: 'handoff', handoff: { ...handoff, verified: 'Rephrased' } })
  vi.mocked(Commands.prototype.gh).mockResolvedValueOnce({ ...draft, html_url: 'https://github.com/acme/widgets/pull/43',
    head: { ...draft.head, ref: 'other' } })
  await expect(report({ state: 'handoff', handoff, pr_number: 43 })).rejects.toMatchObject({ code: 'handoffPull' })
  vi.mocked(Commands.prototype.gh).mockResolvedValueOnce({ ...draft, head: { ...draft.head, ref: 'other' } })
  await expect(report({ state: 'handoff', handoff })).rejects.toThrow('does not belong')
  vi.mocked(Commands.prototype.gh).mockResolvedValueOnce({ ...draft, html_url: 'https://github.com/acme/widgets/pull/43' })
  await expect(report({ state: 'handoff', handoff, pr_number: 43 })).rejects.toMatchObject({ code: 'handoffPull' })
  expect(h.runtime.store.tickets.get(ticketId)?.follows?.map(item => item.thread)).toEqual(['github:42'])
  const agent = h.agents.get(worker)!
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  await h.runtime.idle(); await h.runtime.sendReplies()
  const current = () => h.runtime.store.tickets.get(ticketId)!
  expect(ticketCard(current())).toMatchObject({ state: 'person/handoff', pr_number: 42 })
  expect(current().ended).toBeUndefined()
  expect(await a.list({})).toMatchObject({ dispatches: [{ tickets: [{ state: 'open', stage: 'handoff' }] }] })
  expect(a.woken()).toHaveLength(1)
  for (const part of [draft.html_url, '草稿', handoff.verified, handoff.unverified]) expect(a.woken()[0]).toContain(part)
  expect(a.woken()[0]).not.toContain('Internal evidence')
  expect(b.woken()).toEqual([])
  expect(mainInjected()).toEqual([])
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticketId, purpose: 'result', text: 'Ready' })).rejects.toThrow('not ready')
  await a.reply({ text: '请继续验证。' }); await h.runtime.idle()
  expect(ticketCard(current()).state).toBe('working')
})

it('keeps ordinary drafts and blockers silent and rejects invalid handoffs without binding a PR', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  const foreign = await (await dispatcher('dispatcher-b')).dispatch({ title: 'Other', body: 'Draft only' })
  const report = (args: object) => h.runTool(t.worker, 'orchestrator_report', { summary: 'Draft', ...args })
  const handoff = { trigger_id: t.triggerId, verified: 'Tests passed', unverified: 'UI' }
  const submit = { state: 'handoff', handoff, pr_number: 42 }
  vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await expect(report({ ...submit, handoff: { ...handoff, trigger_id: foreign.trigger_id } })).rejects.toMatchObject({ code: 'handoffSource' })
  await expect(report({ ...submit, human_action: 'Ready?' })).rejects.toThrow()
  await expect(report({ ...submit, reply_to_trigger_id: t.triggerId })).rejects.toThrow()
  await expect(report({ ...submit, state: 'blocked' })).rejects.toMatchObject({ code: 'handoffFields' })
  await expect(report({ ...submit, pr_number: null })).rejects.toThrow()
  await expect(report({ ...submit, handoff: { ...handoff, unverified: '' } })).rejects.toThrow()
  vi.mocked(Commands.prototype.gh).mockResolvedValueOnce({ ...draft, draft: false })
  await expect(report(submit)).rejects.toMatchObject({ code: 'handoffPull' })
  expect(h.runtime.store.tickets.get(t.ticketId)?.follows ?? []).toEqual([])
  for (const state of ['progress', 'blocked']) {
    await report({ state, pr_number: 42 })
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: t.ticketId, purpose: 'result', text: 'Draft' })).rejects.toThrow('not ready')
  }
  await h.runtime.sendReplies()
  expect(a.woken()).toEqual([])
})

it('does not submit against a superseded Dispatcher request', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  const change = await a.reply({ text: 'Submit just the code.' })
  await h.runtime.idle(); h.step(t.worker)
  await a.reply({ text: 'Wait, do not submit yet.' })
  await h.runtime.idle()
  vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await expect(h.runTool(t.worker, 'orchestrator_report', { state: 'handoff', summary: 'Draft', pr_number: 42,
    handoff: { trigger_id: change.trigger_id, verified: 'Tests passed', unverified: 'UI' } })).rejects.toMatchObject({ code: 'handoffUnread' })
  await h.runtime.sendReplies()
  expect(a.woken()).toEqual([])
})

it('keeps a submitted draft across restart without waking the Worker or duplicating its receipt', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Submit just a draft')
  vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await h.runTool(t.worker, 'orchestrator_report', { state: 'handoff', summary: 'Draft', pr_number: 42,
    handoff: { trigger_id: t.triggerId, verified: 'Tests passed', unverified: 'UI' } })
  await h.runtime.sendReplies()
  expect(a.woken()).toEqual([expect.stringContaining('Verified: Tests passed. Not verified: UI')])
  await h.restart(); await installLocal()
  const again = await dispatcher('dispatcher-a')
  await h.runtime.idle(); await h.runtime.sendReplies()
  expect(ticketCard(h.runtime.store.tickets.get(t.ticketId)!).state).toBe('person/handoff')
  expect(h.relays(t.worker)).toEqual([])
  expect(again.woken()).toEqual([])
  await observePull(h.runtime.context(githubKind), { ...draft, number: 42, state: 'closed', merged: true, merged_at: new Date().toISOString() })
  expect(h.runtime.store.tickets.get(t.ticketId)?.ended?.outcome).toBe('merged')
})

it('keeps two Dispatchers apart: each gets only its own tickets\' messages and may reply only on its own dispatches', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a'), b = await dispatcher('dispatcher-b')
  const first = await dispatched(a, 'Fix the footer'), second = await dispatched(b, 'Fix the header')
  await ask(first, 'Desktop too?')
  await ask(second, 'Dark mode too?')
  expect(a.woken()).toEqual([expect.stringContaining('Desktop too?')])
  expect(b.woken()).toEqual([expect.stringContaining('Dark mode too?')])
  expect(a.injected().join()).not.toContain('Fix the header')
  expect(b.injected().join()).not.toContain('Fix the footer')
  // B cannot reach A's ticket by its thread or ticket, and sends nothing.
  const triggers = h.runtime.store.read.triggers({ source: LOCAL }, 0, 50).items.length
  expect(await b.reply({ text: 'x', thread: first.thread })).toMatchObject({ refused: `Thread ${first.thread} is not a dispatch of this Session` })
  expect(await b.reply({ text: 'x', ticket_id: first.ticketId })).toMatchObject({ refused: `Ticket ${first.ticketId} follows no dispatch of this Session` })
  expect(h.runtime.store.read.triggers({ source: LOCAL }, 0, 50).items.length).toBe(triggers)
  expect(await a.list({})).toEqual({ dispatches: [{ thread: first.thread, title: 'Fix the footer', trigger_id: first.triggerId,
    tickets: [{ ticket_id: first.ticketId, title: 'Fix the footer', state: 'open', question: 'Desktop too?' }] }] })
})

it('locates a reply among one Dispatcher\'s dispatches by thread or ticket, and refuses to guess between several', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const first = await dispatched(a, 'Fix the footer'), second = await dispatched(a, 'Fix the header')
  const triggers = h.runtime.store.read.triggers({ source: LOCAL }, 0, 50).items.length
  const refused = await a.reply({ text: 'Yes.' })
  expect(refused.refused).toBe(`This Session has 2 dispatches; name the thread or ticket_id the reply is for: ${second.thread} (Fix the header), ${first.thread} (Fix the footer)`)
  expect(refused.dispatches).toHaveLength(2)
  expect(await a.reply({ text: 'x', thread: first.thread, ticket_id: second.ticketId }))
    .toMatchObject({ refused: `Ticket ${second.ticketId} does not follow thread ${first.thread}` })
  expect(h.runtime.store.read.triggers({ source: LOCAL }, 0, 50).items.length).toBe(triggers)

  h.deliveries.mockClear()
  const byTicket = await a.reply({ text: 'About the header.', ticket_id: second.ticketId })
  const byThread = await a.reply({ text: 'About the footer.', thread: first.thread.slice('local:'.length) })
  await h.runtime.idle()
  expect(byTicket.thread).toBe(second.thread)
  expect(byThread.thread).toBe(first.thread)
  expect(h.relays(second.worker).map(item => item.text)).toEqual(['About the header.'])
  expect(h.relays(first.worker).map(item => item.text)).toEqual(['About the footer.'])
})

it('lists and continues only dispatches whose stored Trigger names the Session, so a crash between the two leaves nothing half-owned', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const ticket = await dispatched(a, 'Fix the footer')
  const context = h.runtime.context(LOCAL_KIND)
  // A Thread recorded before a crash that stored no Trigger, and another Session's Thread copied into this Session's list.
  const other = await dispatcher('dispatcher-b')
  const foreign = await other.dispatch({ title: 'Fix the header', body: 'Please.' })
  context.state.set(DISPATCHER_THREADS('dispatcher-a'), [...context.state.get(DISPATCHER_THREADS('dispatcher-a'))!, 'never-stored',
    (foreign.thread as string).slice('local:'.length)])
  expect((await a.list({})).dispatches).toEqual([expect.objectContaining({ thread: ticket.thread })])
  expect(await a.reply({ text: 'x', thread: 'local:never-stored' })).toMatchObject({ refused: 'Thread local:never-stored is not a dispatch of this Session' })
  expect(await a.reply({ text: 'x', thread: foreign.thread })).toMatchObject({ refused: `Thread ${foreign.thread} is not a dispatch of this Session` })
  // The only dispatch of its own stays the default target.
  expect(await a.reply({ text: 'Yes.' })).toMatchObject({ thread: ticket.thread })
  // A dispatch the Engine filters is taken off the list again.
  const filtered = { receive: async () => 'filtered' as const, threads: context.threads, state: context.state, atomic: context.atomic }
  expect(await dispatchLocal(filtered, { title: 'Off', body: 'Off.' }, 'off-thread', new Date().toISOString(), 'dispatcher-a')).toBeUndefined()
  expect(context.state.get(DISPATCHER_THREADS('dispatcher-a'))).not.toContain('off-thread')
})

it('names the ticket a reply is for when several follow its thread, and reaches each, whose workers decide', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const first = await dispatched(a, 'Fix the footer'), second = await dispatched(a, 'Fix the header')
  h.runtime.context(LOCAL_KIND).tickets.bindThread(second.ticketId, { source: LOCAL, id: first.thread.slice('local:'.length) }, false)
  h.deliveries.mockClear()
  const reply = await a.reply({ text: 'Desktop too.', ticket_id: first.ticketId })
  await h.runtime.idle()
  expect(reply.thread).toBe(first.thread)
  const text = `For ticket ${first.ticketId}:\n\nDesktop too.`
  expect(h.relays(first.worker).map(item => item.text)).toEqual([text])
  expect(h.relays(second.worker).map(item => item.text)).toEqual([text])
  // With one ticket on the thread, the deployer's words go on unchanged.
  h.deliveries.mockClear()
  await a.reply({ text: 'Dark mode too.', ticket_id: second.ticketId, thread: second.thread })
  await h.runtime.idle()
  expect(h.relays(second.worker).map(item => item.text)).toEqual(['Dark mode too.'])
})

it('says so when a reply reaches no ticket, as after a person stopped it, and the main Session assesses it as a new request', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const ticket = await dispatched(a, 'Fix the footer')
  h.runtime.engine.stopTicket(ticket.ticketId)
  h.deliveries.mockClear()
  const reply = await a.reply({ text: 'Try again, differently.' })
  await h.runtime.idle()
  expect(reply).toEqual({ trigger_id: expect.any(String), thread: ticket.thread, delivered_to: [],
    note: expect.stringContaining('the main Session assesses it as a new request') })
  expect(h.relays(ticket.worker)).toEqual([])
  expect(h.candidates()).toEqual([reply.trigger_id])
})

it('keeps the reply address across a restart, delivers a pending message there once, and falls back to the main Session once it is gone', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const ticket = await dispatched(a, 'Fix the footer')
  await h.runTool(ticket.worker, 'orchestrator_report', { state: 'progress', summary: 'needs a decision', human_action: 'Desktop too?' })
  // The Dispatcher's Session is not loaded while the message waits: delivery fails and is retried later.
  const resolve = h.controller.resolveAgent.getMockImplementation()!
  h.controller.resolveAgent.mockImplementation(async (id: string) => id === 'dispatcher-a' ? { error: { code: 'session/unavailable' } } : resolve(id))
  await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.ticketId, purpose: 'attention', human_action: 'Desktop too?', text: 'Desktop too?' })
  const id = key('attention-reply', h.runtime.store.tickets.get(ticket.ticketId)!.attention!.id)
  await vi.waitFor(() => expect(h.runtime.store.replyStatus(id)).toBe('pending'))
  expect(mainInjected()).toEqual([])

  await h.restart()
  h.controller.resolveAgent.mockImplementation(resolve)
  await installLocal()
  const again = await dispatcher('dispatcher-a')
  await h.runtime.idle()
  await vi.waitFor(async () => { await h.runtime.sendReplies(); expect(h.runtime.store.replyStatus(id)).toBe('sent') }, { timeout: 10_000, interval: 200 })
  expect(again.woken()).toEqual([expect.stringContaining('Desktop too?')])
  // A retry of a message the Session holds already delivers nothing more.
  await h.runtime.context(LOCAL_KIND).session('dispatcher-a', `${LOCAL}:${id}`, 'again', 'again', true)
  expect(again.woken()).toHaveLength(1)
  // A pending human decision survives restart. Only the reply wakes the Worker.
  expect(h.relays(ticket.worker)).toEqual([])
  await again.reply({ text: 'Include desktop.', ticket_id: ticket.ticketId, thread: ticket.thread })
  await h.runtime.idle()
  expect(h.relays(ticket.worker)).toMatchObject([{ text: 'Include desktop.' }])

  // Once the Dispatcher's Session no longer exists, its tickets' messages go to the main Session, saying so.
  h.agents.delete('dispatcher-a')
  await h.runTool(ticket.worker, 'orchestrator_report', { state: 'ready', summary: 'PR #7 is ready.', human_action: null })
  await h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.ticketId, purpose: 'result', text: 'PR #7 is ready for review.' })
  await h.runtime.sendReplies()
  expect(mainInjected()).toEqual([expect.stringContaining('its Dispatcher Session dispatcher-a no longer exists):\n\nPR #7 is ready for review.')])
}, 20_000)

it('leaves dispatches without a Dispatcher to the main Session, and admits no reply address through the dispatch endpoint', async () => {
  await installLocal()
  const { body } = await h.api('POST', 'triggers', { title: 'Fix the footer', body: 'Please.' })
  expect(h.runtime.store.triggers.get(body.trigger_id as string)!.channel!.address).toEqual({ thread: expect.any(String) })
  const spoofed = await h.api('POST', 'triggers', { title: 'Fix', body: 'Please.', session: 'dispatcher-a' })
  expect(spoofed.status).toBe(400)
  expect(spoofed.body.error).toContain('Unrecognized key')
})

it('refuses its tools outside a Dispatcher Session and while the local Source is off', async () => {
  const a = await dispatcher('dispatcher-a')
  await expect(a.dispatch({ title: 'Fix', body: 'Please.' })).rejects.toThrow('The local Source is not installed')
  await installLocal()
  const run = (agent: unknown) => a.tools.get('superagent_dispatch')!.execute({ title: 'Fix', body: 'Please.' }, { agent, signal: new AbortController().signal })
  await expect(run(h.agents.get(h.runtime.masterId))).rejects.toThrow('Only a Super Agent Dispatcher Session dispatches')
  await expect(run({ id: 'worker-t1', session: { header: {} } })).rejects.toThrow('Only a Super Agent Dispatcher Session dispatches')
  await expect(run({ id: 'child-1', session: { header: { parentSession: 'dispatcher-a' } } })).rejects.toThrow('Only a Super Agent Dispatcher Session dispatches')
  await expect(run(undefined)).rejects.toThrow('runs only in a Session')
  await h.runtime.settings.save('source:local', { enabled: false, config: {} }, h.runtime.store.blockRevision('source:local'), 'panel')
  await expect(a.dispatch({ title: 'Fix', body: 'Please.' })).rejects.toThrow('The local Source is off')
  expect(h.runtime.store.read.triggers({ source: LOCAL }, 0, 10).items).toEqual([])
})
