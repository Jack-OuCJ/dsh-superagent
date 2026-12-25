/**
 * Super Agent Dispatcher: dispatches from a Dispatcher Session carry it as their reply address, their tickets' messages come
 * back into it, and its replies reach the same ticket; two Dispatchers never see each other's replies, a reply is never
 * guessed between several dispatches, and dispatches without a Dispatcher keep replying into the main Session.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, renameSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { ticketCard } from '../src/app/cards.ts'
import { Commands } from '../src/infra/commands.ts'
import { key, USER_ERRORS } from '../src/core/index.ts'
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
  const call = (name: string): Run => async args => {
    const result = await tools.get(name)!.execute(args, { agent, signal: new AbortController().signal })
    expect(snapshotJsonValue(result), `${name}: value is not lossless JSON`).toBeDefined()
    return result
  }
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
  expect(a.injected()[0]).toContain('已创建工单 #1 · Fix the footer')
  expect(a.woken()).toEqual([])
  expect(mainInjected()).toEqual([])

  await ask(ticket, 'Desktop too?')
  expect(await a.list({ thread: ticket.thread })).toMatchObject({ ticket_number: 1, stage: 'person', action: 'answer', question: 'Desktop too?' })
  expect(a.woken()).toEqual([expect.stringMatching(new RegExp(`^dsh-superagent ticket ${ticket.ticketId} reply on thread ${ticket.thread} “工单 #1 · Fix the footer”:\\n\\nDesktop too\\?`))])
  expect(a.woken()[0]).toContain(`superagent_reply (thread ${ticket.thread})`)

  // The deployer answers in place; it reaches the same ticket's worker, opens no ticket and starts no Eval.
  h.deliveries.mockClear()
  const tickets = h.runtime.store.tickets.list().length
  const answer = await a.reply({ text: 'Yes, desktop too.' })
  await h.runtime.idle()
  expect(answer).toEqual({ trigger_id: expect.any(String), thread: ticket.thread,
    delivered_to: [{ ticket_id: ticket.ticketId, ticket_number: 1, title: 'Fix the footer', state: 'open', question: 'Desktop too?' }] })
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
  expect(a.woken().at(-1)).toContain('工单 #1 · Fix the footer')
  expect(a.woken().at(-1)).toContain('PR #7 is ready for review.')
  expect(mainInjected()).toEqual([])
})

it('numbers each ticket in a batch only after acceptance and delivers separate receipts', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const titles = ['Footer', 'Header']
  const requests = await Promise.all(titles.map(title => a.dispatch({ title, body: 'Please fix.' })))
  await h.runtime.idle()
  for (const request of requests) expect(request).not.toHaveProperty('ticket_number')
  expect(a.injected()).toEqual([])
  await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: requests.map((request, i) => ({
    kind: 'accept', trigger_id: request.trigger_id, title: titles[i], session_title: titles[i], worktree_name: titles[i]!.toLowerCase(),
    branch: `fix/${titles[i]!.toLowerCase()}`, acknowledgement: `Accepted ${titles[i]}.`,
  })) })
  await h.runtime.idle(); await h.runtime.sendReplies()
  expect(a.injected()).toHaveLength(2)
  for (const number of [1, 2]) {
    const ticket = await a.list({ ticket_number: number })
    expect(titles).toContain(ticket.title)
    expect(a.injected()).toContainEqual(expect.stringContaining(`已创建工单 #${number} · ${ticket.title}`))
  }
})

it('reads a running ticket by number, ID or thread without changing it or starting work', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const { ticketId, thread } = await dispatched(a, 'Fix footer')
  const before = structuredClone(h.runtime.store.tickets.list())
  const triggers = () => h.runtime.store.read.triggers({ source: LOCAL }, 0, 50).items
  const original = triggers()
  h.deliveries.mockClear()
  expect(await a.list({})).toMatchObject({ dispatches: [{ thread, tickets: [{ ticket_id: ticketId }] }] })
  for (const target of [{ ticket_id: ticketId }, { thread }, { ticket_number: 1 }]) {
    expect(await a.list(target)).toStrictEqual({ ticket_id: ticketId, ticket_number: 1, title: 'Fix footer', state: 'open', stage: 'working',
      updated_at: expect.any(String), verified_at: expect.any(String), pulls: [] })
  }
  await h.runtime.idle()
  expect(h.runtime.store.tickets.list()).toStrictEqual(before)
  expect(triggers()).toStrictEqual(original)
  expect(h.candidates()).toEqual([])
  expect(h.deliveries).not.toHaveBeenCalled()
})

it.each(['blocked', 'failed'])('reports a %s ticket without inventing a question or outcome', async state => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  await h.runTool(t.worker, 'orchestrator_report', { state, summary: 'Cannot proceed' })
  const status = await a.list({ ticket_id: t.ticketId })
  expect(status).toMatchObject({ state: 'open', stage: 'person', action: state })
  expect(status).not.toHaveProperty('question')
  expect(status).not.toHaveProperty('outcome')
})

const draft = { state: 'open', draft: true, html_url: 'https://github.com/acme/widgets/pull/42', user: { login: 'agent-bot' },
  head: { sha: 'abc', ref: 'chore/dispatch', repo: { full_name: 'acme/widgets' } } }

async function mergedDispatch(a: Dispatcher) {
  const ticket = await dispatched(a, 'Fix footer')
  vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await h.runTool(ticket.worker, 'orchestrator_report', { state: 'ready', summary: 'Internal details', pr_number: 42 })
  await observePull(h.runtime.context(githubKind), { ...draft, number: 42, state: 'closed', merged: true, merged_at: new Date().toISOString() })
  await h.runtime.idle(); await h.runtime.sendReplies()
  h.deliveries.mockClear()
  vi.mocked(Commands.prototype.gh).mockClear()
  return ticket
}

it('reads verified historical status and PR in the original Session after cleanup without restarting work', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a'), b = await dispatcher('dispatcher-b')
  const t = await mergedDispatch(a)
  const detail = async () => (await h.api('GET', `tickets/${t.ticketId}`)).body
  const before = await detail()
  const directory = resolve(h.runtime.store.tickets.get(t.ticketId)!.execution!.directory)
  const removed = join(h.directory, 'removed')
  expect(directory.startsWith(join(h.directory, 'work') + sep) && directory.endsWith(t.ticketId.slice(0, 12))).toBe(true)
  expect(existsSync(removed)).toBe(false)
  renameSync(directory, removed)
  for (const target of [{ ticket_id: t.ticketId }, { thread: t.thread }, { ticket_number: 1 }]) {
    expect(await b.list(target)).toEqual({ refused: expect.any(String) })
    const status = await a.list(target)
    expect(status).toMatchObject({ ticket_id: t.ticketId, state: 'ended', outcome: 'merged', updated_at: expect.any(String), verified_at: expect.any(String),
      pulls: [{ repository: 'acme/widgets', number: 42, url: draft.html_url, state: 'merged', head_sha: 'abc', verified_at: expect.any(String) }] })
    expect(JSON.stringify(status)).not.toContain('Internal details')
  }
  for (const args of [{}, { ticket_id: t.ticketId, direct: true }]) {
    const reply = await a.reply({ text: '继续改一下。', ...args })
    expect(reply).toMatchObject({ refused: expect.stringMatching(/workspace/i), successor_of: t.ticketId })
  }
  expect(Commands.prototype.gh).not.toHaveBeenCalled()
  expect(before.assignments).toHaveLength(1)
  expect((await detail()).assignments).toEqual(before.assignments)
  expect(h.deliveries).not.toHaveBeenCalled()
  expect(existsSync(directory)).toBe(false)
})

it('refreshes expired evidence by GET only; failures and mismatched identities are unknown, not a current claim', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await mergedDispatch(a)
  const query = () => a.list({ ticket_id: t.ticketId })
  const old = ((await query()).pulls as { verified_at: string }[])[0]!.verified_at
  const now = Date.parse(old) + 60_000
  vi.useFakeTimers({ toFake: ['Date'], now })
  try {
    const gh = vi.mocked(Commands.prototype.gh)
    gh.mockRejectedValueOnce(new Error('secret')).mockResolvedValueOnce({ ...draft, html_url: 'https://github.com/other/widgets/pull/42' })
      .mockResolvedValueOnce({ ...draft, head: { ...draft.head, sha: 'def' } })
    for (let i = 0; i < 2; ++i) {
      const result = await query()
      expect(result).toMatchObject({ pulls: [{ state: 'unknown', verified_at: old, last_known: { state: 'merged', head_sha: 'abc' } }] })
      expect(JSON.stringify(result)).not.toContain('secret')
    }
    expect(await query()).toMatchObject({ state: 'ended', outcome: 'merged',
      pulls: [{ state: 'open', verified_at: new Date(now).toISOString(), head_sha: 'def' }] })
    expect(gh.mock.calls).toEqual(Array(3).fill([['api', 'repos/acme/widgets/pulls/42']]))
    expect(h.deliveries).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

it('distinguishes an unavailable PR without observations from a verified or previously seen PR', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  h.runtime.engine.bindThread(t.ticketId, { source: 'github', id: '42' }, true)
  h.runtime.context(githubKind).threads.patch('github:42', { repository: 'acme/widgets', isPr: true })
  const gh = vi.mocked(Commands.prototype.gh).mockClear().mockRejectedValueOnce(new Error('offline'))
  h.deliveries.mockClear()
  const before = structuredClone(h.runtime.store.tickets.list())
  const status = await a.list({ thread: t.thread })
  expect(status.pulls).toStrictEqual([{ repository: 'acme/widgets', number: 42, url: draft.html_url, state: 'unknown', verified_at: null }])
  expect(gh.mock.calls).toEqual([[['api', 'repos/acme/widgets/pulls/42']]])
  await h.runtime.idle()
  expect(h.runtime.store.tickets.list()).toStrictEqual(before)
  expect(h.deliveries).not.toHaveBeenCalled()
})

it('does not return evidence when GitHub access disappears during a refresh or consult the remote again', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await mergedDispatch(a)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120_000 })
  try {
    const gh = vi.mocked(Commands.prototype.gh).mockImplementationOnce(async () => {
      const config = h.runtime.store.settings().sources.github!.config
      await h.runtime.settings.save('source:github', { enabled: false, config }, h.runtime.store.blockRevision('source:github'), 'panel')
      return draft
    })
    for (let i = 0; i < 2; ++i) {
      const result = await a.list({ ticket_id: t.ticketId })
      expect(result.pulls).toEqual([{ state: 'unknown', verified_at: null }])
    }
    expect(gh.mock.calls).toEqual([[['api', 'repos/acme/widgets/pulls/42']]])
  } finally { vi.useRealTimers() }
})

it('refuses a Dispatcher whose local owner was removed, including status and replies to a running Ticket', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  const pending = await a.dispatch({ title: 'Another request', body: 'Follow up' })
  await h.runtime.idle()
  const policy = h.runtime.store.settings().policy
  await h.runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, [LOCAL]: { allowed: [], admission: {} } } },
    h.runtime.store.blockRevision('policy'), 'panel')
  await h.runtime.idle(); h.deliveries.mockClear()
  await expect(a.list({ ticket_id: t.ticketId })).rejects.toThrow(/owner/)
  await expect(a.list({})).rejects.toThrow(/owner/)
  await expect(a.reply({ text: 'Please continue.' })).rejects.toThrow(/owner/)
  await expect(h.route({ kind: 'attach', trigger_id: pending.trigger_id, ticket_id: t.ticketId })).rejects.toThrow(/authoriz/)
  expect(h.relays(t.worker)).toEqual([])
})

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
    tickets: [{ ticket_id: first.ticketId, ticket_number: 1, title: 'Fix the footer', state: 'open', question: 'Desktop too?' }] }] })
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

it('allows an explicit legacy broadcast to active tickets in the same Session', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const first = await dispatched(a, 'Fix the footer'), second = await dispatched(a, 'Fix the header')
  h.runtime.context(LOCAL_KIND).tickets.bindThread(second.ticketId, { source: LOCAL, id: first.thread.slice('local:'.length) }, false)
  h.deliveries.mockClear()
  const reply = await a.reply({ text: 'Desktop too.', ticket_id: first.ticketId, direct: false })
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

it('asks which Ticket on a shared thread and delivers a direct follow-up only to the named Ticket', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const first = await dispatched(a, 'Fix footer'), second = await dispatched(a, 'Fix header')
  h.runtime.context(LOCAL_KIND).tickets.bindThread(second.ticketId, { source: LOCAL, id: first.thread.slice('local:'.length) }, false)
  h.deliveries.mockClear()
  for (const args of [{}, { direct: true }]) {
    expect(await a.reply({ text: '继续。', thread: first.thread, ...args })).toMatchObject({ refused: expect.stringContaining('ticket_id') })
  }
  expect(await a.list({ thread: first.thread })).toMatchObject({ refused: expect.stringContaining('ticket_id') })
  expect(await a.list({ ticket_id: second.ticketId })).toMatchObject({ ticket_id: second.ticketId, state: 'open' })
  const reply = await a.reply({ text: 'Desktop too.', ticket_id: first.ticketId })
  await h.runtime.idle()
  expect(reply.delivered_to).toEqual([expect.objectContaining({ ticket_id: first.ticketId })])
  expect(h.relays(first.worker).map(item => item.text)).toEqual(['Desktop too.'])
  expect(h.relays(second.worker)).toEqual([])
  expect(h.candidates()).toEqual([])
  const original = await a.reply({ text: 'Header too.', ticket_id: second.ticketId, direct: true })
  expect(original.thread).toBe(second.thread)
  await h.runtime.idle()
  expect(h.relays(second.worker).map(item => item.text)).toEqual(['Header too.'])
})

it('keeps numbered replies direct across shared threads and refuses inconsistent selectors', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const first = await dispatched(a, 'Fix footer'), second = await dispatched(a, 'Fix header')
  h.runtime.context(LOCAL_KIND).tickets.bindThread(second.ticketId, { source: LOCAL, id: first.thread.slice('local:'.length) }, false)
  h.deliveries.mockClear()
  const text = '2 号工单，继续修复。'
  const { dispatches } = await a.list({})
  for (const [selector, code] of [
    [{ direct: false }, 'dispatcherDirect'],
    [{ ticket_id: first.ticketId }, 'dispatcherTarget'],
    [{ text: '工单 #1 继续' }, 'dispatcherReference'],
  ] as const) {
    const result = await a.reply({ text, ticket_number: 2, ...selector })
    expect(result).toStrictEqual({ refused: expect.any(String), dispatches })
    expect(USER_ERRORS[code]).toEqual(['refused', result.refused])
  }
  expect(await a.reply({ text: '继续。', ticket_number: 1, thread: second.thread })).toHaveProperty('refused')
  expect(await a.list({ ticket_number: 2, ticket_id: first.ticketId })).toStrictEqual({ refused: USER_ERRORS.dispatcherTarget[1] })
  const answer = await a.reply({ text, ticket_number: 2, thread: first.thread })
  expect(answer.delivered_to).toEqual([expect.objectContaining({ ticket_id: second.ticketId, ticket_number: 2 })])
  await h.runtime.idle()
  expect(h.relays(first.worker)).toEqual([])
  expect(h.relays(second.worker).map(item => item.text)).toEqual([text])
  expect(h.candidates()).toEqual([])
})

it('checks numbered text even with just a ticket ID and never broadcasts it', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const first = await dispatched(a, 'Fix footer'), second = await dispatched(a, 'Fix header')
  h.runtime.context(LOCAL_KIND).tickets.bindThread(second.ticketId, { source: LOCAL, id: first.thread.slice('local:'.length) }, false)
  h.deliveries.mockClear()
  const before = h.runtime.store.read.triggers({ source: LOCAL }, 0, 50).items
  for (const text of ['2 号工单继续', '工单 #2 继续', 'Ticket #2', '继续 #1', '工单 #1 和 #2', '工单 #1 和 2 号工单', '确认合并 #1']) {
    for (const direct of [undefined, false]) {
      expect.soft(await a.reply({ text, ticket_id: first.ticketId, direct }), text).toHaveProperty('refused')
    }
  }
  expect(await a.reply({ text: '1 号工单继续', ticket_id: first.ticketId, direct: false })).toHaveProperty('refused')
  expect(h.runtime.store.read.triggers({ source: LOCAL }, 0, 50).items).toEqual(before)
  const text = '2 号工单继续'
  const sent = await a.reply({ text, thread: first.thread, ticket_id: second.ticketId })
  expect(sent.delivered_to).toMatchObject([{ ticket_id: second.ticketId, ticket_number: 2 }])
  await h.runtime.idle()
  expect(h.relays(first.worker)).toEqual([])
  expect(h.relays(second.worker).map(item => item.text)).toEqual([text])
  expect(h.candidates()).toEqual([])
})

it('asks for clarification instead of treating a bare number, GitHub reference or merge instruction as a ticket target', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  h.deliveries.mockClear()
  const before = h.runtime.store.read.triggers({ source: LOCAL }, 0, 50).items
  for (const ticket_number of [0, 1.5, Number.MAX_SAFE_INTEGER + 1, 'PR #1', '#1']) {
    await expect(a.list({ ticket_number })).rejects.toThrow(/ticket_number/)
    await expect(a.reply({ ticket_number, text: '继续。' })).rejects.toThrow(/ticket_number/)
  }
  for (const text of ['继续 #1', 'PR #1', 'Issue #1', '确认合并 #1 并部署到测试环境', '回复工单 #10', '10 号工单继续', '工单 #1 和 #10 都继续']) {
    expect(await a.reply({ text })).toHaveProperty('refused')
    expect(await a.reply({ text, ticket_number: 1 })).toHaveProperty('refused')
  }
  expect(h.runtime.store.read.triggers({ source: LOCAL }, 0, 50).items).toEqual(before)
  const text = '工单 #1：请核对 PR #1。'
  const sent = await a.reply({ text, ticket_number: 1 })
  expect(sent.delivered_to).toMatchObject([{ ticket_id: t.ticketId, ticket_number: 1 }])
  await h.runtime.idle()
  expect(h.relays(t.worker).map(item => item.text)).toEqual([text])
})

it('keeps explicitly labelled GitHub references in a direct ID reply without selecting by PR or Issue number', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const first = await dispatched(a, 'Fix footer'), second = await dispatched(a, 'Fix header')
  h.runtime.context(LOCAL_KIND).tickets.bindThread(second.ticketId, { source: LOCAL, id: first.thread.slice('local:'.length) }, false)
  h.deliveries.mockClear()
  const text = '请核对 PR #2 是否修复了 Issue #42。'
  expect(await a.reply({ text, ticket_id: first.ticketId, direct: false })).toHaveProperty('refused')
  for (const ambiguous of ['PR #2', 'Issue #42', `${text} 继续 #2`]) {
    expect(await a.reply({ text: ambiguous, ticket_id: first.ticketId })).toHaveProperty('refused')
  }
  const sent = await a.reply({ text, ticket_id: first.ticketId })
  expect(sent.delivered_to).toMatchObject([{ ticket_id: first.ticketId, ticket_number: 1 }])
  await h.runtime.idle()
  expect(h.relays(first.worker).map(item => item.text)).toEqual([text])
  expect(h.relays(second.worker)).toEqual([])
})

it('delivers colors and numeric Markdown headings verbatim without hiding a second target', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  h.deliveries.mockClear()
  const messages = ['工单 #1：颜色改为 #123abc', '# 2. 验收范围\n\n## 3 个尺寸\n保留间距。']
  for (const text of messages) {
    expect.soft(await a.reply({ text, ticket_number: 1 })).toMatchObject({ delivered_to: [{ ticket_id: t.ticketId }] })
    expect(await a.reply({ text: `${text} 继续 #123`, ticket_id: t.ticketId })).toHaveProperty('refused')
  }
  await h.runtime.idle()
  expect(h.relays(t.worker).map(item => item.text)).toEqual(messages)
})

it('does not disclose a foreign subscription or let reassessment attach across Dispatcher Sessions', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a'), b = await dispatcher('dispatcher-b')
  const first = await dispatched(a, 'Fix footer'), foreign = await dispatched(b, 'Hidden title')
  await ask(foreign, 'Hidden question?')
  h.runtime.context(LOCAL_KIND).tickets.bindThread(foreign.ticketId, { source: LOCAL, id: first.thread.slice('local:'.length) }, false)
  h.deliveries.mockClear()
  expect(JSON.stringify(await a.list({}))).not.toContain('Hidden')
  expect(await a.list({ ticket_id: foreign.ticketId })).toMatchObject({ refused: expect.any(String) })
  const missing = await a.list({ ticket_number: 999 })
  expect(missing).toEqual({ refused: expect.any(String) })
  expect(await a.list({ ticket_number: 2 })).toStrictEqual(missing)
  const reply = await a.reply({ text: 'Continue.', ticket_number: 2 })
  expect(reply).toHaveProperty('refused')
  expect(reply).toStrictEqual(await a.reply({ text: 'Continue.', ticket_number: 999 }))
  expect(JSON.stringify(reply)).not.toContain('Hidden')
  const refusal = await a.reply({ text: 'Continue.', ticket_id: foreign.ticketId })
  expect(refusal).toMatchObject({ refused: expect.any(String) })
  expect(JSON.stringify(refusal)).not.toContain('Hidden')
  expect(await a.reply({ text: 'Desktop too.', ticket_id: first.ticketId })).toMatchObject({ delivered_to: [{ ticket_id: first.ticketId }] })
  const fresh = await a.dispatch({ title: 'Other', body: 'Another request.' })
  await h.runtime.idle()
  await expect(h.route({ kind: 'attach', trigger_id: fresh.trigger_id, ticket_id: foreign.ticketId })).rejects.toThrow(/Dispatcher/)
  expect(h.relays(foreign.worker)).toEqual([])
})

it('keeps numbered and ID access equivalent when a Dispatcher unsubscribes', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  expect(h.runtime.engine.unsubscribe(t.thread)).toBe(true)
  h.deliveries.mockClear()
  const targets = [{ ticket_id: t.ticketId }, { ticket_number: 1 }]
  for (const target of targets) {
    expect(await a.list(target)).toMatchObject({ ticket_id: t.ticketId, ticket_number: 1, state: 'open' })
    expect(await a.reply({ ...target, text: 'Continue.' })).toHaveProperty('refused')
  }
  h.runtime.engine.stopTicket(t.ticketId)
  for (const target of targets) {
    expect(await a.list(target)).toHaveProperty('refused')
    expect(await a.reply({ ...target, text: 'Continue.' })).toHaveProperty('refused')
  }
  await h.runtime.idle()
  expect(h.relays(t.worker)).toEqual([])
  expect(h.candidates()).toEqual([])
})

it('offers but does not create a successor for a finished baseline; a chosen link starts separate assessment', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a'), b = await dispatcher('dispatcher-b')
  const t = await mergedDispatch(a)
  const request = { title: 'New scope', body: 'Now change the header.', successor_of: t.ticketId }
  await expect(b.dispatch(request)).rejects.toThrow(/Session/)
  for (const args of [{}, { direct: true, ticket_id: t.ticketId }]) {
    expect(await a.reply({ text: '继续开发。', ...args })).toMatchObject({ refused: expect.stringMatching(/baseline/), successor_of: t.ticketId })
  }
  expect(h.deliveries).not.toHaveBeenCalled()
  const next = await a.dispatch(request)
  expect(next.thread).not.toBe(t.thread)
  await h.runtime.idle()
  expect(h.candidates()).toEqual([next.trigger_id])
  expect(h.relays(h.runtime.masterId)).toContainEqual(expect.objectContaining({ trigger_id: next.trigger_id, text: expect.stringContaining(t.ticketId) }))
  await expect(h.route({ kind: 'attach', ticket_id: t.ticketId, trigger_id: next.trigger_id })).rejects.toThrow(/successor/)
  const created = await h.route({ kind: 'accept', trigger_id: next.trigger_id, title: request.title, session_title: request.title,
    branch: 'chore/successor', worktree_name: 'successor', acknowledgement: 'New scope accepted.' })
  await h.runtime.idle()
  const id = (created.ticket as { ticket_id: string }).ticket_id
  expect(id).not.toBe(t.ticketId)
  expect(next).not.toHaveProperty('ticket_number')
  expect(await a.list({ ticket_id: id })).toMatchObject({ ticket_number: 2, successor_of: t.ticketId, state: 'open', pulls: [] })
  expect(await a.list({ ticket_number: 1 })).toMatchObject({ ticket_id: t.ticketId, state: 'ended' })
  expect(h.relays(t.worker)).toEqual([])
  expect((await h.api('GET', `tickets/${t.ticketId}`)).body.assignments).toHaveLength(1)
})

it('checks the reported PR head and live Mandate before continuing a handoff, even if polling observed a later head', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  const gh = vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await h.runTool(t.worker, 'orchestrator_report', { state: 'handoff', summary: 'Draft', pr_number: 42,
    handoff: { trigger_id: t.triggerId, verified: 'Unit tests', unverified: 'UI' } })
  const changed = { ...draft, number: 42, head: { ...draft.head, sha: 'def' } }
  await observePull(h.runtime.context(githubKind), changed)
  await h.runtime.idle(); h.deliveries.mockClear(); gh.mockClear()
  const follow = { direct: true, ticket_id: t.ticketId, text: '请继续验证。' }
  gh.mockResolvedValueOnce(changed)
  expect(await a.reply(follow)).toMatchObject({ refused: expect.stringMatching(/baseline/), successor_of: t.ticketId })
  await observePull(h.runtime.context(githubKind), { ...draft, number: 42 })
  gh.mockImplementationOnce(async () => { await h.runtime.settings.pause(true, 'panel'); return draft })
  expect(await a.reply(follow)).toMatchObject({ refused: expect.stringMatching(/paused/) })
  await h.runtime.settings.pause(false, 'panel'); await h.runtime.idle()
  expect(h.relays(t.worker)).toEqual([])
  expect(await a.reply(follow)).toMatchObject({ delivered_to: [{ ticket_id: t.ticketId }] })
  await h.runtime.idle()
  expect(h.relays(t.worker).map(item => item.text)).toEqual([follow.text])
  expect(gh.mock.calls).toEqual(Array(3).fill([['api', 'repos/acme/widgets/pulls/42']]))
})

it('does not return a dispatch list to a caller whose rights were revoked during baseline verification', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Hidden after revocation')
  const gh = vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await h.runTool(t.worker, 'orchestrator_report', { state: 'ready', summary: 'Ready', pr_number: 42 })
  gh.mockImplementationOnce(async () => {
    const policy = h.runtime.store.settings().policy
    await h.runtime.settings.save('policy', { ...policy, sources: { ...policy.sources, [LOCAL]: { allowed: [], admission: {} } } },
      h.runtime.store.blockRevision('policy'), 'panel')
    return draft
  })
  await expect(a.reply({ text: 'Please continue.', ticket_id: t.ticketId, ticket_number: 1, direct: true })).rejects.toThrow(/owner/)
})

it('does not wake an ended subscriber when it closes during a legacy follow-up read', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const first = await dispatched(a, 'Fix footer'), second = await dispatched(a, 'Fix header')
  h.runtime.context(LOCAL_KIND).tickets.bindThread(second.ticketId, { source: LOCAL, id: first.thread.slice('local:'.length) }, false)
  const gh = vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await h.runTool(first.worker, 'orchestrator_report', { state: 'ready', summary: 'Ready', pr_number: 42 })
  await h.runtime.idle(); h.deliveries.mockClear()
  gh.mockImplementationOnce(async () => {
    await h.runTool(second.worker, 'orchestrator_report', { state: 'dropped', summary: 'No more work' })
    return draft
  })
  const reply = await a.reply({ text: 'Continue checking.', ticket_id: first.ticketId, direct: false })
  await h.runtime.idle()
  expect(reply.delivered_to).toEqual([expect.objectContaining({ ticket_id: first.ticketId })])
  expect(h.relays(second.worker)).toEqual([])
  expect((await h.api('GET', `tickets/${second.ticketId}`)).body.assignments).toHaveLength(1)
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
  expect(again.woken()[0]).toContain('工单 #1 · Fix the footer')
  expect(await again.list({ ticket_number: 1 })).toMatchObject({ ticket_id: ticket.ticketId, ticket_number: 1, question: 'Desktop too?' })
  await again.reply({ text: 'Include desktop.', ticket_id: ticket.ticketId, ticket_number: 1, thread: ticket.thread })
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
  await expect(run({ id: 'other', session: { header: { agentPreset: 'ordinary' } } })).rejects.toThrow('Only a Super Agent Dispatcher Session dispatches')
  const switched = { ...a.agent, ctx: { get: () => ({ presetForSession: () => 'ordinary' }) } }
  await expect(run(switched)).rejects.toThrow('Only a Super Agent Dispatcher Session dispatches')
  await expect(run({ id: 'worker-t1', session: { header: {} } })).rejects.toThrow('Only a Super Agent Dispatcher Session dispatches')
  await expect(run({ id: 'child-1', session: { header: { parentSession: 'dispatcher-a' } } })).rejects.toThrow('Only a Super Agent Dispatcher Session dispatches')
  await expect(run(undefined)).rejects.toThrow('runs only in a Session')
  await h.runtime.settings.save('source:local', { enabled: false, config: {} }, h.runtime.store.blockRevision('source:local'), 'panel')
  await expect(a.dispatch({ title: 'Fix', body: 'Please.' })).rejects.toThrow('The local Source is off')
  expect(h.runtime.store.read.triggers({ source: LOCAL }, 0, 10).items).toEqual([])
})

it('cannot bypass baseline verification with an attach to a Dispatcher Ticket with a PR', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await h.runTool(t.worker, 'orchestrator_report', { state: 'ready', summary: 'Ready', pr_number: 42 })
  await observePull(h.runtime.context(githubKind), { ...draft, number: 42, head: { ...draft.head, sha: 'changed' } })
  const fresh = await a.dispatch({ title: 'Continue', body: 'More changes.' })
  await h.runtime.idle(); h.deliveries.mockClear()
  await expect(h.route({ kind: 'attach', trigger_id: fresh.trigger_id, ticket_id: t.ticketId })).rejects.toThrow(/baseline/)
  await h.runTool(t.worker, 'orchestrator_report', { state: 'progress', summary: 'Working' })
  expect(await a.reply({ text: 'Continue.', thread: t.thread })).toMatchObject({ refused: expect.stringMatching(/baseline/) })
  expect(h.relays(t.worker)).toEqual([])
})

it('rechecks all PRs after a sibling refresh loses GitHub access', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const t = await dispatched(a, 'Fix footer')
  const gh = vi.mocked(Commands.prototype.gh).mockResolvedValue(draft)
  await h.runTool(t.worker, 'orchestrator_report', { state: 'progress', summary: 'PR', pr_number: 42 })
  h.runtime.engine.bindThread(t.ticketId, { source: 'github', id: '43' }, true)
  h.runtime.context(githubKind).threads.patch('github:43', { repository: 'acme/widgets', isPr: true })
  gh.mockClear().mockImplementationOnce(async () => {
    const config = h.runtime.store.settings().sources.github!.config
    await h.runtime.settings.save('source:github', { enabled: false, config }, h.runtime.store.blockRevision('source:github'), 'panel')
    return { ...draft, number: 43, html_url: 'https://github.com/acme/widgets/pull/43' }
  })
  const result = await a.list({ ticket_id: t.ticketId })
  expect(gh.mock.calls).toEqual([[['api', 'repos/acme/widgets/pulls/43']]])
  expect(result.pulls).toEqual(Array(2).fill({ state: 'unknown', verified_at: null }))
})

it('refuses an attach to a configured development repository disabled before its first PR', async () => {
  await installLocal()
  const a = await dispatcher('dispatcher-a')
  const request = await a.dispatch({ title: 'Build', body: 'Build the app.' })
  await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: request.trigger_id, title: 'Build', session_title: 'Build',
    worktree_name: 'build', branch: 'chore/build', repository: 'acme/widgets', acknowledgement: 'Building.' })
  await h.runtime.idle()
  const ticket_id = (accepted.ticket as { ticket_id: string }).ticket_id
  const fresh = await a.dispatch({ title: 'Update', body: 'Continue.' })
  await h.runtime.idle()
  const config = h.runtime.store.settings().sources.github!.config
  await h.runtime.settings.save('source:github', { enabled: false, config }, h.runtime.store.blockRevision('source:github'), 'panel')
  await expect(h.route({ kind: 'attach', trigger_id: fresh.trigger_id, ticket_id })).rejects.toThrow(/baseline/)
  expect(await a.reply({ ticket_id, text: 'Continue.' })).toMatchObject({ refused: expect.stringMatching(/baseline/) })
})
