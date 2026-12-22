import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host, first: string, second: string
beforeEach(async () => {
  h = await startRuntime()
  first = (await h.acceptedTicket(feishu('1', 'Build'))).sessionId
  second = (await h.acceptedTicket(feishu('2', 'Test'))).sessionId
})
afterEach(async () => { await h.stop() })

async function createChild() {
  await h.controller.create({ sessionId: 'child', agentPreset: 'standard' })
  const child = h.ctx.agents.get(SessionId('child'))!
  Object.assign(child.session.header, { parentSession: first, origin: 'subagent', cwd: h.runtime.store.tickets.get(first.slice(7))!.execution!.directory })
  await h.ctx.serial('agent/created', { agent: child, source: 'resume' })
}

function shell(owner: string, command: string, body: () => unknown, signal = new AbortController().signal) {
  const agent = h.agents.get(owner)
  expect(agent).toBeDefined()
  return h.ctx.waterfall('tools/execute', { agent, name: 'bash', arguments: { command }, signal } as never,
    (async () => ({ value: await body() })) as never)
}

it('holds a foreground build until exit, without blocking reads or running cancelled tests', async () => {
  const done = Promise.withResolvers<void>()
  const running = shell(first, 'pnpm run build', () => done.promise)
  const tests = vi.fn(), cancelled = new AbortController()
  const waiting = shell(second, 'vitest run', tests, cancelled.signal)
  const read = vi.fn()
  await shell(second, 'git status', read)
  expect(read).toHaveBeenCalledOnce()
  expect(tests).not.toHaveBeenCalled()
  cancelled.abort()
  await expect(waiting).rejects.toThrow()
  const next = shell(second, 'npm test', tests)
  done.resolve()
  await Promise.all([running, next])
  expect(tests).toHaveBeenCalledOnce()
})

it('keeps a promoted Web instance and its child GUI check in one batch through both process exits', async () => {
  await createChild()
  const web = 'DSH_HOME="$web_home" ./node_modules/.bin/pnpm run dev:web --no-open'
  let server = '', check = ''
  await shell(first, web, () => ({ kind: 'promoted', jobId: server = h.jobs.run(first, web) }))
  const build = vi.fn()
  const waiting = shell(second, 'corepack pnpm build', build)
  await shell('child', 'npx playwright test', () => ({ kind: 'background', jobId: check = h.jobs.run('child', 'npx playwright test') }))
  expect(build).not.toHaveBeenCalled()
  await expect(shell(first, 'pnpm build', vi.fn())).rejects.toMatchObject({ code: 'heavyJobPending' })
  await expect(shell(second, 'npm test', vi.fn())).rejects.toMatchObject({ code: 'heavyJobPending' })
  h.jobs.end(server)
  await shell(second, 'git diff', vi.fn())
  expect(build).not.toHaveBeenCalled()
  h.jobs.end(check)
  await waiting
  expect(build).toHaveBeenCalledOnce()
  expect(h.jobs.released).toBe(0)
})

it('reconciles a surviving child job on restart before admitting the next Ticket', async () => {
  await createChild()
  const id = h.jobs.run('child', 'npm test')
  await shell('child', 'npm test', () => ({ kind: 'background', jobId: id }))
  await h.restart()
  await h.runtime.idle()
  const fresh = (await h.acceptedTicket(feishu('3', 'After restart'))).sessionId
  const build = vi.fn()
  const waiting = shell(fresh, 'pnpm build', build)
  await shell(fresh, 'git status', vi.fn())
  expect(build).not.toHaveBeenCalled()
  h.jobs.end(id)
  await waiting
  expect(build).toHaveBeenCalledOnce()
})

it('queues custom scripts FIFO even when a launcher loses the background result', async () => {
  const third = (await h.acceptedTicket(feishu('3', 'Verify'))).sessionId
  let job = ''
  const custom = '# superagent:build\n./ci.sh'
  await expect(shell(first, custom, () => {
    job = h.jobs.run(first, custom)
    throw new Error('lost result')
  })).rejects.toThrow('lost result')
  const order: string[] = []
  const a = shell(second, 'pnpm run test:e2e', () => order.push('a'))
  const b = shell(third, 'cargo build', () => order.push('b'))
  await shell(first, 'vitest run tests/target.spec.ts', () => order.push('light'))
  expect(order).toEqual(['light'])
  h.jobs.end(job)
  await Promise.all([a, b])
  expect(order).toEqual(['light', 'a', 'b'])
})

it('checks current permissions after a stopping job really exits', async () => {
  const command = 'npm test -- --run'
  let id = ''
  await shell(first, command, () => ({ jobId: id = h.jobs.run(first, command) }))
  const body = vi.fn()
  const waiting = shell(second, 'pnpm build', body)
  h.jobs.service.list(first)[0]!.status = 'stopping'
  h.jobs.end(h.jobs.run(first, 'git status'))
  await shell(second, 'git log -1', vi.fn())
  expect(body).not.toHaveBeenCalled()
  h.runtime.engine.stopTicket(second.slice('worker-'.length))
  h.jobs.end(id, 'killed')
  await expect(waiting).rejects.toThrow()
  expect(body).not.toHaveBeenCalled()
})

it.each(['pnpm check', 'pnpm -r build', 'make build', 'python -m pytest', 'pnpm test:unit', 'vitest run --maxWorkers 2', 'vitest run --config=vitest.config.ts', 'npm test -- --run', 'pnpm exec vitest --config vitest.config.ts run'])('serializes %s while ordinary reads stay available', async command => {
  const done = Promise.withResolvers<void>()
  const running = shell(first, command, () => done.promise)
  const body = vi.fn()
  const waiting = shell(second, 'pnpm build', body)
  await shell(second, 'git status', vi.fn())
  expect(body).not.toHaveBeenCalled()
  done.resolve()
  await Promise.all([running, waiting])
  expect(body).toHaveBeenCalledOnce()
})

it('does not queue quoted text or a heredoc containing build instructions', async () => {
  const done = Promise.withResolvers<void>()
  const running = shell(first, 'pnpm build', () => done.promise)
  for (const command of ["cat > notes <<'BUILD-NOTES'\npnpm build\nBUILD-NOTES", 'vitest --version', 'pnpm build --help', "cat > notes <<'END'\npnpm build\nEND", "printf '%s' 'read; pnpm build; next'", 'echo "x\npnpm build\ny"']) {
    const write = vi.fn()
    const result = shell(second, command, write)
    await shell(first, 'git status', vi.fn())
    expect(write).toHaveBeenCalledOnce()
    await result
  }
  done.resolve()
  await running
})
