import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Jobs from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SandboxBash from '@deepseek-ai/dsh-bash-sandbox'
import Approval from '@deepseek-ai/dsh-user-approval'
import Permissions from '@deepseek-ai/dsh-permission-presets'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Acp from '@deepseek-ai/dsh-subagent-acp'
import * as ToolSubagent from '@deepseek-ai/dsh-tool-subagent'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'

const options = { provider: 'fixture', model: 'fixture' }
class Offline extends LlmAdapter {
  async resolveModel(provider, model) { return { provider, id: model, name: model } }
  async *stream({ signal }) {
    const agent = this.registry.requireInitiator()
    if (agent.session.header.origin === 'subagent') {
      // Keep delegated Sessions alive until handoff so the probe runs on their actual Agent.
      await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true }))
      signal.throwIfAborted()
    }
    if (this.handoff === agent) {
      this.handoff = undefined
      const id = randomUUID(), name = 'orchestrator_report'
      const args = JSON.stringify({ state: 'blocked', summary: 'Sample ready for inspection', human_action: 'Inspect the sample?' })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'OK' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'OK' } }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export async function tool(agent, name, args) {
  const result = await executeModelToolFixture(agent.ctx, {
    agent, name, arguments: args, callId: randomUUID(), signal: AbortSignal.timeout(25_000),
  })
  if (result.isError) {
    assert.ok(!JSON.stringify(result).includes('fixture-only'), 'Sensitive marker leaked into tool result')
    const error = new Error(`${name}: ${result.content.map(block => block.text).join('')}`)
    error.code = result.error?.info?.code
    throw error
  }
  return result.value
}
export const bash = (agent, command, extra) => tool(agent, 'bash', { description: 'Check command identity', command, timeoutMs: 15_000, ...extra })

export async function host(root, stateDir, entry) {
  const ctx = new Context()
  const handles = new Map()
  const create = async (sessionId, cwd, agentPreset) => {
    const handle = await ctx.agents.create({ sessionId, agentOptions: options, meta: { cwd, agentPreset } })
    handles.set(sessionId, handle)
    return handle.agent
  }
  let post
  // Headless adapters for Desktop plumbing. The controller always opens a real persisted Agent.
  ctx.reflect.provide('webServer', { host: '127.0.0.1', port: 3082, register(route) {
    if (route.kind === 'exact') post = route.handler
    return () => { if (post === route.handler) post = undefined }
  } })
  ctx.reflect.provide('workspaceRegistry', { create: async id => ({ id }), archivedSessionIds: [], list: () => [] })
  ctx.reflect.provide('sessionController', {
    create: ({ sessionId, workspaceId, agentPreset }) => create(sessionId, workspaceId, agentPreset),
    rename: async () => {},
    async resolveAgent(id) {
      const agent = ctx.agents.get(id) ?? (await ctx.sessionPersistence.stat(id) ? await resume(id) : undefined)
      return agent ? { agent } : { error: { code: 'session/not-found' } }
    },
  })
  await ctx.plugin(Loader)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const model = new Offline()
  model.registry = ctx.agents
  ctx.llm.registerAdapter(['fixture'], model)
  const load = async (name, plugin, config = {}) => {
    ctx.loader.builtins[name] = plugin.default ?? plugin
    const id = await ctx.loader.create({ name: `cordis:${name}`, config })
    await ctx.loader.await()
    const row = ctx.loader.resolve(id)
    return row
  }
  await load('jsonl', Jsonl, { root: join(root, 'sessions'), compression: 'none' })
  await load('loop', AgentLoop)
  await load('skills', SkillRegistry)
  await load('jobs', Jobs)
  await load('tool-jobs', ToolJobs)
  await load('subprocess', Subprocess)
  await load('shell-env', ShellEnv, { dshHome: join(root, 'dsh') })
  await load('sandbox', Sandbox)
  await load('policy', SandboxPolicy, { mode: 'danger-full-access' })
  await load('bash-sandbox', SandboxBash)
  await load('approval', Approval, { policy: 'never' })
  await load('permissions', Permissions)
  await load('tool-bash', ToolBash)
  await load('subagents', Subagents)
  await load('spawn', Spawn)
  await load('tool-subagent', ToolSubagent, { provider: 'spawn', maxDepth: 3 })

  let main
  async function start(action = 'enable', configured = true) {
    if (!main) {
      const source = entry.endsWith('/src')
      const plugin = await import(join(entry, source ? 'index.ts' : 'index.js'))
      main = await load('superagent', plugin, { stateDir })
      await load('local', await import(join(entry, source ? 'sources/local.ts' : 'local-dispatch.js')))
    } else if (action === 'restart') await main.fiber.restart()
    else await main.update({ disabled: false })
    await ctx.loader.await()
    const runtime = ctx.get('orchestrator')
    assert.ok(runtime, 'SuperAgent did not activate')
    await runtime.ready
    assert.equal(runtime.configured(), configured, runtime.setupProblem?.detail)
    await runtime.idle()
    return runtime
  }
  async function disable() {
    await main.update({ disabled: true })
    await ctx.loader.await()
    assert.equal(ctx.get('orchestrator'), undefined)
  }
  async function dispatch(runtime, name) {
    const headers = { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }
    const title = `Check ${name}`
    const req = { method: 'POST', url: '/orchestrator/api/triggers', headers,
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ title, body: title })) } }
    let status, body
    await post(req, { writeHead(code) { status = code }, end(data) { body = JSON.parse(data) } }, {})
    assert.equal(status, 202)
    await runtime.idle()
    const result = await tool(ctx.agents.get(runtime.masterId), 'orchestrator_route', { decisions: [{
      kind: 'accept', trigger_id: body.trigger_id, title, session_title: title,
      worktree_name: name, branch: `fix/${name}`, acknowledgement: title,
    }] })
    await runtime.idle()
    const decision = result.results[0]
    assert.ok(decision.ticket, decision.refused)
    const id = decision.ticket.ticket_id
    const agent = ctx.agents.get(`worker-${id}`)
    assert.ok(agent, `Missing worker ${name}`)
    return agent
  }
  async function delegate(parent, name) {
    const prior = new Set(ctx.agents.list())
    await tool(parent, 'subagent', { name, description: 'Check delegated identity', prompt: 'Check identity.' })
    const child = ctx.agents.list().find(a => !prior.has(a) && a.session.header.origin === 'subagent')
    assert.ok(child, `No live subagent: ${name}`)
    return child
  }
  async function external(probe, personal, managed, legacy) {
    const server = join(dirname(process.env.TSX_TSCONFIG_PATH), 'packages/subagent/subagent-acp/tests/mock-acp-server.ts')
    const script = join(root, 'acp-probe.sh')
    writeFileSync(script, probe)
    await load('acp', Acp, {
      command: '/bin/sh',
      args: ['-ec', 'MOCK_TEXT=$(sh "$1"); export MOCK_TEXT; exec node "$2"', 'acp', script, server],
    })
    const start = (provider, parent) => ctx.subagents.startActivation({
      provider, parent, delivery: 'caller', label: 'Identity probe',
      prompt: [{ type: 'text', text: 'Check identity.' }], signal: AbortSignal.timeout(15_000),
    })
    async function inspect(parent) {
      const activation = await start('acp', parent)
      try {
        const result = await activation.result
        assert.equal(result.stopReason, 'completed')
        return result.output.map(block => block.text).join('')
      } finally {
        await activation.dispose()
      }
    }
    const output = await Promise.all([inspect(personal), inspect(managed)])
    if (!legacy) {
      let started = false
      const dispose = ctx.subagents.registerProvider({
        name: 'unsupported', inheritsParentContext: false,
        capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
        async start() { started = true; throw new Error('Unexpected launch') },
      })
      try {
        await assert.rejects(start('unsupported', managed), { code: 'UNSUPPORTED_CAPABILITY', message: /execution environment/ })
        assert.equal(started, false)
      } finally { dispose() }
    }
    return output
  }
  async function resume(id) {
    const previous = handles.get(id)
    if (previous) await previous.dispose()
    const handle = await ctx.agents.resume({ resumeSessionId: id, agentOptions: options })
    handles.set(id, handle)
    return handle.agent
  }
  const prompt = (agent, text) => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    return agent.whenIdle()
  }
  async function handoff(agent, child) {
    await agent.whenIdle()
    const stopped = Promise.withResolvers()
    const dispose = ctx.on('agent/disposed', ({ agent }) => {
      if (agent.id === child.session.header.parentSession) stopped.resolve()
    })
    const timer = setTimeout(() => stopped.reject(new Error('Delegation root still alive after handoff')), 7000)
    try {
      model.handoff = agent
      await Promise.all([prompt(agent, 'Pause for inspection.'), stopped.promise])
      assert.equal(model.handoff, undefined)
    } finally {
      clearTimeout(timer)
      dispose()
    }
  }
  async function close() {
    try {
      if (main && !main.disabled) await disable()
      for (const handle of handles.values()) await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  }
  return { ctx, create, start, disable, dispatch, delegate, external, handoff, resume, prompt, close }
}
