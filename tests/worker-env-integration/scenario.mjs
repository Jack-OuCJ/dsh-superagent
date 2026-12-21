import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { check, denied, gate, inspectAfterHandoff, jobs, negative, normal, overlap, probe, ready, release, worker } from './probes.mjs'
import { join } from 'node:path'
import { Store } from '../../src/app/store.ts'
import { host, bash } from './host.mjs'

const [mode, entry] = process.argv.slice(2)
const root = process.cwd()
assert.equal(root, process.env.HOME)
assert.match(root, /\/worker-env-[A-Za-z0-9]+$/)
assert.equal(process.env.GIT_CONFIG_GLOBAL, join(root, 'personal.gitconfig'))
assert.equal(process.env.PATH, `${root}/bin:/usr/bin:/bin`)
const state = join(root, 'state')
mkdirSync(state)
const executable = (name, script) => writeFileSync(join(root, name), `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o755 })
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Personal\n[credential]\n helper = personal-helper\n')
executable('bin/gh', 'echo personal')
assert.ok(!['/bin', '/usr/bin'].some(dir => existsSync(join(dir, 'lark-cli'))), 'Need a PATH without lark-cli')
const installNative = () => executable('bin/lark-cli', 'case "$*" in whoami) echo user;; private) echo allowed;; *) exit 1;; esac')
executable('bin/restricted', 'echo allowed')
for (const login of ['agent-bot', 'replacement']) executable(`agent-gh-${login}`, `case "$*" in
  'api user')
    if [ -f "$HOME/pause-reload" ]; then ${gate('reload')}fi
    echo '{"login":"${login}","id":7}';;
  'api repos/acme/sample --jq '*) echo '{"name":"acme/sample","push":true}';;
  whoami) echo ${login};;
  *) exit 1;;
esac`)
executable('lark-bot', `case "$*" in
  'auth status') echo '{"appId":"cli_bot","identities":{"bot":{"status":"ready"}}}';;
  'config strict-mode') echo 'strict-mode: bot';;
  'api GET /open-apis/bot/v3/info --as bot --format ndjson') echo '{"bot":{"open_id":"ou_bot"}}';;
  whoami) echo bot;;
  *) exit 1;;
esac`)
executable('bin/sample-build', `test "$NO_PROXY" = fixture.invalid
node -e 'const fs=require("node:fs"); fs.writeFileSync("built.cjs", "module.exports = " + fs.readFileSync("source.txt", "utf8"))'`)
executable('bin/sample-test', `test "$NO_PROXY" = fixture.invalid
node -e 'require("node:assert/strict").equal(require("./built.cjs"), 42)'
echo passed`)
const prepare = `set -eu
mkdir -p "$DSH_SUPERAGENT_DIR"
cd "$DSH_SUPERAGENT_DIR"
git init -q -b "$DSH_SUPERAGENT_BRANCH"
printf '%s\\n' "$DSH_SUPERAGENT_TICKET" > ticket
echo '6 * 7' > source.txt
sample-build
sample-test > prepared
lark-cli whoami >> prepared
gh whoami >> prepared`
function configure(login, withBot = true) {
  const store = new Store(join(state, 'orchestrator.sqlite'))
  try {
    const settings = store.settings()
    store.saveSettings({ ...settings, eval: { ...settings.eval, mode: 'auto' },
      executor: { ...settings.executor, prepare, blockedCommands: ['restricted'] },
      sources: { github: { enabled: false, config: { repository: 'acme/sample', cli: join(root, `agent-gh-${login}`) } },
        feishu: { enabled: false, config: { cli: withBot ? join(root, 'lark-bot') : '' } }, local: { enabled: true, config: {} } },
    })
  } finally { store.close() }
}
configure('agent-bot')

const legacy = mode === 'baseline'
const ordinary = legacy ? worker : normal
const writes = new Set()
const record = key => { if (/^(PATH|GIT.*|GH_.*|SSH_ASKPASS|DSH_SUPERAGENT_.*)$/.test(key)) writes.add(key) }
// Sampling cannot detect a temporary write immediately undone in the same call stack.
const parent = process.env
process.env = new Proxy(parent, {
  set(target, key, value) { record(key); return Reflect.set(target, key, value) },
  deleteProperty(target, key) { record(key); return Reflect.deleteProperty(target, key) },
})
const unchanged = () => {
  if (legacy) assert.ok(writes.has('PATH'))
  else assert.deepEqual([...writes], [], 'Host environment writes detected')
}
const h = await host(root, state, entry)
let closed = false

async function lifecycle(personal, managed, recovered) {
  const concurrent = async operation => {
    const [result] = await Promise.all([operation(), check(personal, normal)])
    unchanged()
    return result
  }
  await concurrent(h.disable)
  await denied(managed)
  await denied(recovered)
  configure('missing')
  const failed = await concurrent(() => h.start('enable', false))
  assert.equal(failed.setupProblem.code, 'agentCliMissing')
  await denied(managed)
  await concurrent(h.disable)
  configure('replacement')
  const replacement = worker.replace('agent-bot', 'replacement')
  const restored = await concurrent(() => h.start())
  await check(managed, replacement)
  await check(await h.dispatch(restored, 'charlie'), replacement)
  writeFileSync('pause-reload', '')
  const restarting = h.start('restart')
  try {
    await Promise.race([ready('reload'), restarting.then(() => assert.fail('Setup did not wait at the reload gate'))])
    await Promise.all([check(personal, normal), denied(managed), denied(recovered)])
    unchanged()
  } finally {
    release('reload')
    await restarting
  }
  const restarted = await restarting
  assert.notEqual(restarted, restored)
  await check(managed, replacement)
  await check(recovered, replacement)
  console.log('Disable, setup failure, re-enable with a new identity and hot restart passed')

  await concurrent(h.disable)
  unlinkSync(join(root, 'bin/lark-cli'))
  const missing = async () => {
    const result = await bash(personal, 'lark-cli whoami')
    assert.equal(result.exitCode, 127)
    assert.match(result.stderr.text, /command not found/)
  }
  await missing()
  await h.start()
  await missing()
  await check(managed, replacement)
  installNative()
  await check(personal, normal)
  await check(managed, replacement)
  console.log('Missing native CLI: exit 127; restored: personal access; Worker unchanged')

  await concurrent(h.disable)
  configure('replacement', false)
  await concurrent(() => h.start())
  const noBot = await bash(managed, 'lark-cli private')
  assert.notEqual(noBot.exitCode, 0)
  assert.match(noBot.stderr.text, /no Feishu bot/)
  assert.equal(noBot.stdout.text, '')
  await check(managed, 'replacement\n', 'gh whoami')
  await check(personal, normal)
  console.log('Missing bot: no fallback to personal CLI, GitHub unchanged')
}

try {
  const personal = await h.create('personal', root)
  installNative()
  await check(personal, normal)
  const oldChild = await h.delegate(personal, 'original-child')
  await check(oldChild, normal)
  console.log('Without SuperAgent: user, personal GitHub + Git, private document readable')
  const runtime = await h.start()
  const a = await h.dispatch(runtime, 'alpha')
  const b = await h.dispatch(runtime, 'bravo')
  assert.notEqual(a.id, b.id)
  assert.notEqual(a.session.header.cwd, b.session.header.cwd)
  for (const agent of [a, b]) {
    await check(agent, worker)
    assert.equal(readFileSync(join(agent.session.header.cwd, 'prepared'), 'utf8'), 'passed\nbot\nagent-bot\n')
  }
  console.log('Local Source → two Workers: bot, agent-bot, private document denied, restricted command blocked, sample passed')
  const child = await h.delegate(a, 'child')
  const nested = await h.delegate(child, 'nested')
  for (const agent of [a, child, nested]) await check(agent, worker + 'passed\n', probe + '\nsample-build\nsample-test')
  console.log('Delegated and nested Workers: bot, sample passed')
  await check(personal, ordinary)
  await check(oldChild, ordinary)
  const workdir = a.session.header.cwd
  await check(personal, ordinary + 'fix/alpha\n', `${probe}\ngit branch --show-current`, { workdir })
  await h.ctx.workingDirectory.set(personal, workdir)
  await check(personal, ordinary + 'fix/alpha\n', `${probe}\ngit branch --show-current`)
  await h.ctx.workingDirectory.set(personal, root)
  const fresh = await h.create('fresh', workdir, 'dsh-superagent-worker')
  await check(fresh, ordinary)
  await check(await h.delegate(fresh, 'ordinary-child'), ordinary)
  const master = h.ctx.agents.get(runtime.masterId)
  assert.ok(master)
  if (!legacy) assert.equal(h.ctx.shellEnv.executionEnv(master, 'local'), undefined)
  console.log(legacy ? 'Reproduced shared-host leak: ordinary Sessions became bot' : 'Ordinary Sessions, child and Orchestrator unchanged')
  const side = h.ctx.agents.get(child.session.header.parentSession)
  assert.equal(side.session.header.origin, 'side')
  assert.equal(side.session.header.parentSession, a.id)
  assert.deepEqual(await h.external(probe, personal, side, legacy), [ordinary.trim(), worker.trim()])
  console.log(legacy ? 'ACP baseline: bot' : 'ACP: personal user and delegated bot; unsupported backend rejected without starting')
  const order = [[personal, ordinary + 'personal\n', 'personal'], ...[a, b].map((agent, index) => {
    const name = index ? 'bravo' : 'alpha'
    return [agent, `${worker}${agent.id}\nfix/${name}\n${agent.id.slice('worker-'.length)}\n`, name]
  })]
  await overlap('first', order, unchanged)
  await overlap('second', order.reverse(), unchanged)
  console.log('Three-way barriers: personal/alpha/bravo and bravo/alpha/personal; reverse finish order, separate Tickets and branches')
  await jobs(personal, ordinary, a, b)
  console.log('Foreground, explicit background, timeout promotion, output and cancellation passed')
  const { resumed, recovered } = await inspectAfterHandoff(h, a, child, nested)
  console.log('Handoff: children stopped, service retained, nested Session resumed without parent, Worker resumed and delegated again')
  if (!legacy) {
    await negative(h.ctx, personal, resumed)
    console.log('Forged tool parameters ignored; conflicts, reserved keys and resolver failures blocked before launch')
    await lifecycle(personal, resumed, recovered)
    await h.close()
    closed = true
    configure('replacement')
    const cold = await host(root, state, entry)
    try {
      await cold.start()
      await cold.disable()
      assert.equal(cold.ctx.agents.get(child.id), undefined)
      assert.equal(cold.ctx.agents.get(nested.id), undefined)
      const restored = await cold.resume(nested.id)
      await denied(restored)
      await check(await cold.resume(oldChild.id), normal)
      await cold.start()
      await check(restored, worker.replace('agent-bot', 'replacement'))
    } finally { await cold.close() }
    console.log('Cold recovery: nested child first seen while disabled could not launch, ordinary child unaffected')
  }
} finally {
  if (!closed) await h.close()
  process.env = parent
}
unchanged()
