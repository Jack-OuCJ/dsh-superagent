import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

// Exercise a real Host and its detached child with controllable clocks. Intercept
// desktop notifications so a synthetic failure cannot page the developer running tests.
function runHost(scenario: string, advanceMs = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'superagent-heartbeat-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const preload = `
    import cp from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    import { mock } from 'node:test'
    import { appendFileSync } from 'node:fs'
    if (${advanceMs}) {
      mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
      // Do not consume the first pulse while the child is still loading.
      process.stdin.once('resume', () => process.stdin.on('data', () => {
        mock.timers.tick(${advanceMs})
        appendFileSync('clock', '.')
      }))
    }
    if (process.env.GH_TOKEN || process.env.DSH_SUPERAGENT_TICKET) throw new Error('inherited Host environment')
    if (process.argv.some(arg => arg.includes('private-ticket'))) throw new Error('private data in argv')
    cp.spawnSync = (program, args) => { console.error('desktop:', program, ...args); return { status: 0 } }
    syncBuiltinESMExports()
  `
  const host = `
    import cp from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    const spawn = cp.spawn
    cp.spawn = (program, args, options) => spawn(program, ['--import', ${JSON.stringify('data:text/javascript,' + encodeURIComponent(preload))}, ...args], options)
    syncBuiltinESMExports()
    const { startHeartbeat, alertRecoveryBudget } = await import(${JSON.stringify(new URL('../src/watchdog/heartbeat.ts', import.meta.url).href)})
    const dir = process.cwd()
    ${scenario}
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', host], { cwd: dir, encoding: 'utf8', timeout: 4000,
    env: { GH_TOKEN: 'not-a-real-token', DSH_SUPERAGENT_TICKET: 'private-ticket' } })
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  return { dir, stderr: result.stderr, pid: result.pid }
}

it('A07: independently alerts with the last evidence and next step after losing the Host without Debug', () => {
  const { dir, stderr, pid } = runHost('startHeartbeat(dir); process.exit(0)')
  const alert = readFileSync(join(dir, 'watchdog-alerts.log'), 'utf8').trim()
  expect(alert).toContain(`PID ${pid}`)
  expect(alert).toMatch(/失联.*最后心跳.*\d{4}-\d\d-\d\dT.*检查/)
  expect(stderr).toContain(alert)
  if (['darwin', 'linux'].includes(process.platform)) {
    expect(stderr).toMatch(/desktop: \/usr\/bin\/(osascript|notify-send).*SuperAgent.*失联/)
  }
  expect(stderr).not.toMatch(/not-a-real-token|private-ticket/)
})

it('S04: a committed recovery-budget alert outlives the Host and needs no channel or credentials', () => {
  const id = '0123456789abcdef0123456789abcdef'
  const { dir, stderr } = runHost(`alertRecoveryBudget(dir, '${id}'); process.exit(0)`)
  const alerts = readFileSync(join(dir, 'watchdog-alerts.log'), 'utf8').trim().split('\n')
  expect(alerts).toHaveLength(1)
  expect(alerts[0]).toContain(id)
  expect(alerts[0]).toMatch(/恢复预算耗尽.*检查/)
  expect(stderr).toContain(alerts[0])
  expect(stderr).not.toMatch(/宿主失联|not-a-real-token|private-ticket|github/i)
  if (['darwin', 'linux'].includes(process.platform)) {
    expect(stderr.match(/desktop: .*/g)).toEqual([expect.stringMatching(/\/usr\/bin\/(osascript|notify-send).*恢复预算耗尽/)])
  }
})

it('S04: an uncertain write names the commit and warns against repeating it, not a model retry', () => {
  const { dir, stderr } = runHost(`alertRecoveryBudget(dir, '0123456789abcdef0123456789abcdef', { action: 'reconcile', sha: 'abcdef1234567890abcdef1234567890abcdef12' })`)
  const alert = readFileSync(join(dir, 'watchdog-alerts.log'), 'utf8').trim()
  expect(alert).toMatch(/abcdef123456.*PR.*核对.*不要重复创建/)
  expect(stderr).toContain(alert)
  expect(alert).not.toContain('abcdef1234567890abcdef1234567890abcdef12')
})

it('S04: malformed identifiers never become log, desktop or command text', () => {
  const { dir, stderr } = runHost(`alertRecoveryBudget(dir, 'private-ticket\\n--config=private', { action: 'private', sha: 'private' })`)
  const alert = readFileSync(join(dir, 'watchdog-alerts.log'), 'utf8').trim()
  expect(alert).toContain('恢复预算耗尽')
  expect(alert).not.toMatch(/private|\n/)
  expect(stderr).not.toContain('private')
})

it('S04: a launch failure falls back to one local warning without throwing into the committed receipt', () => {
  const id = '0123456789abcdef0123456789abcdef'
  const { stderr } = runHost(`
    alertRecoveryBudget('invalid\\0directory', '${id}')
    alertRecoveryBudget('missing', '${id}')
  `)
  expect(stderr.match(/恢复预算耗尽/g)).toHaveLength(2)
  expect(stderr).toContain(id)
})

it('a synchronous repeated stop before Host exit silences only the disposed Runtime', () => {
  const { dir, stderr } = runHost(`
    import { mkdirSync } from 'node:fs'
    mkdirSync('other')
    const stop = startHeartbeat(dir)
    startHeartbeat('other')
    stop(); stop(); process.exit(0)
  `)
  expect(existsSync(join(dir, 'watchdog-alerts.log'))).toBe(false)
  expect(readFileSync(join(dir, 'other', 'watchdog-alerts.log'), 'utf8')).toContain('失联')
  expect(stderr).not.toContain('ERR_STREAM')
})

// Block the Host event loop until the independent clock has advanced after each pulse.
const frozenHost = `
  import { existsSync, statSync } from 'node:fs'
  import { mock } from 'node:test'
  mock.timers.enable({ apis: ['setInterval'] })
  function freeze(count) {
    const deadline = Date.now() + 2000
    const lock = new Int32Array(new SharedArrayBuffer(4))
    while (!existsSync('clock') || statSync('clock').size < count) {
      if (Date.now() > deadline) throw new Error('no pulse observed')
      Atomics.wait(lock, 0, 0, 10)
    }
  }
  const stop = startHeartbeat(dir)
  freeze(1)
`

it('stays quiet when healthy for longer than the stall threshold and during shutdown', () => {
  const { dir, stderr } = runHost(frozenHost + `
    for (let i = 2; i <= 8; i++) { mock.timers.tick(10_000); freeze(i) }
    stop()
  `, 10_000)
  expect(existsSync(join(dir, 'watchdog-alerts.log'))).toBe(false)
  expect(stderr).not.toContain('SuperAgent')
})

it('a blocked Host alerts once, even if the same outage ends in a disconnect', () => {
  const { dir } = runHost(frozenHost + 'process.exit(0)', 180_000)
  const alerts = readFileSync(join(dir, 'watchdog-alerts.log'), 'utf8').trim().split('\n')
  expect(alerts).toHaveLength(1)
  expect(alerts[0]).toContain('心跳超时')
})

it('a resumed heartbeat opens a new failure cycle only if the Host stalls again', () => {
  const { dir } = runHost(frozenHost + 'mock.timers.tick(10_000); freeze(2); stop()', 180_000)
  const alerts = readFileSync(join(dir, 'watchdog-alerts.log'), 'utf8').trim().split('\n')
  expect(alerts).toHaveLength(2)
  for (const alert of alerts) expect(alert).toContain('心跳超时')
})

it('reports unavailable supervision once per failed launch without breaking the Host', () => {
  const { stderr } = runHost(`
    const failed = startHeartbeat('invalid\\0directory')
    startHeartbeat('missing')
    failed()
  `)
  expect(stderr.match(/心跳监督/g)).toHaveLength(2)
})
