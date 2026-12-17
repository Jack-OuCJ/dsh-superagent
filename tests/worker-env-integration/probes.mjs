import assert from 'node:assert/strict'
import { existsSync, readFileSync, watch, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bash, tool } from './host.mjs'

export const probe = `set -eu
lark-cli whoami
gh whoami
lark-cli private || echo denied
restricted 2>/dev/null || echo blocked
git config --global user.name || echo unset
case "$(git config --global --get-urlmatch credential.helper https://github.com)" in
  personal-helper) echo personal-helper;; *agent-gh*git-credential) echo worker-helper;; *) exit 1;;
esac
printf '%s\\n' "\${GIT_AUTHOR_NAME-unset}" "\${DSH_SUPERAGENT_TICKET-unset}" "\${DSH_SUPERAGENT_BRANCH-unset}"
test -z "\${GH_TOKEN+x}"
case "$PATH" in *worker-bin*worker-bin*) exit 2;; "$HOME/state/worker-bin:"*) echo shim;; *worker-bin*) exit 3;; *) echo native;; esac`
export const normal = 'user\npersonal\nallowed\nallowed\nPersonal\npersonal-helper\nPersonal\nunset\nunset\nnative\n'
export const worker = 'bot\nagent-bot\ndenied\nblocked\nunset\nworker-helper\nunset\nunset\nunset\nshim\n'

export async function check(agent, expected, command = probe, extra) {
  const result = await bash(agent, command, extra)
  assert.equal(result.kind, 'foreground')
  assert.equal(result.exitCode, 0, result.stderr.text)
  assert.equal(result.sandbox.mode, 'danger-full-access')
  assert.equal(result.stdout.text, expected)
}

export async function denied(agent, code = 'SHELL_ENV_POLICY_UNAVAILABLE') {
  for (const run_in_background of [false, true]) {
    await assert.rejects(bash(agent, ': > "$HOME/unexpected-launch"', { run_in_background }), { code })
    assert.equal(existsSync('unexpected-launch'), false)
  }
}

export async function negative(ctx, personal, managed) {
  const env = { PATH: '/forged', GIT_AUTHOR_NAME: 'other', GH_TOKEN: 'forged', DSH_SESSION_ID: 'other', DSH_SUPERAGENT_TICKET: 'other' }
  for (const [agent, expected] of [[personal, normal], [managed, worker]]) {
    await check(agent, expected + agent.id + '\n', `${probe}\necho "$DSH_SESSION_ID"`, {
      env, dshEnv: env, executionEnv: env, agent: { id: 'other' },
    })
  }
  for (const [code, override] of [
    ['SHELL_ENV_CONTRIBUTION_INVALID', () => ({ PATH: '/forged' })],
    ['SHELL_ENV_CONTRIBUTION_INVALID', () => ({ DSH_SESSION_ID: 'other' })],
    ['SHELL_ENV_POLICY_UNAVAILABLE', () => { throw new Error('fixture-only') }],
  ]) {
    const dispose = ctx.shellEnv.registerExecutionEnv({ name: 'negative', resolve: a => a === managed ? override() : undefined })
    try {
      await denied(managed, code)
      await check(personal, normal)
    } finally {
      dispose()
    }
    await check(managed, worker)
  }
}

export const gate = key => `set -eu
: > "$HOME/${key}.ready"
tries=0
while [ ! -f "$HOME/${key}.go" ]; do
  tries=$((tries+1)); [ "$tries" -lt 750 ] || exit 70
  sleep 0.02
done\n`
export const release = key => writeFileSync(join(process.cwd(), `${key}.go`), '')

// Observe a file written by the actual Bash process, never infer overlap from elapsed time.
export function ready(key) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { watcher.close(); reject(new Error(`Gate timed out: ${key}`)) }, 7000)
    function checkMarker() {
      if (!existsSync(`${key}.ready`)) return
      clearTimeout(timer)
      watcher.close()
      resolve()
    }
    const watcher = watch(process.cwd(), checkMarker)
    checkMarker()
  })
}

export async function overlap(round, order, unchanged) {
  const pending = []
  try {
    for (const [agent, expected, name] of order) {
      const key = `${round}-${name}`
      const run = check(agent, expected, gate(key) + probe + `\nprintf '%s\\n' "$DSH_SESSION_ID"\n` +
        (name === 'personal' ? '' : 'git branch --show-current\ncat ticket'))
      pending.push({ key, run })
      await Promise.race([ready(key), run.then(() => assert.fail('Probe finished before release'))])
      unchanged()
    }
    for (const { key, run } of pending.reverse()) {
      release(key)
      await run
      unchanged()
    }
  } finally {
    for (const { key } of pending) release(key)
    await Promise.allSettled(pending.map(p => p.run))
  }
}

const collect = (agent, job_id) => tool(agent, 'job_output', { job_id, wait: true, timeout_ms: 5000 })

export async function inspectAfterHandoff(h, a, child, nested) {
  const service = await bash(a, `(${probe}) > "$HOME/inspection.before"\n${gate('inspection')}${probe}`, { run_in_background: true })
  try {
    await ready('inspection')
    assert.equal(readFileSync('inspection.before', 'utf8'), worker)
    await h.handoff(a, child)
    assert.equal(h.ctx.agents.get(child.id), undefined)
    assert.equal(h.ctx.agents.get(nested.id), undefined)
    assert.equal(h.ctx.jobs.get(service.jobId, a.id).status, 'running')
  } finally {
    release('inspection')
  }
  const output = await collect(a, service.jobId)
  assert.equal(output.job.status, 'completed')
  assert.equal(output.text, worker)
  const recovered = await h.resume(nested.id)
  assert.equal(h.ctx.agents.get(child.id), undefined)
  assert.equal(recovered.session.header.parentSession, child.id)
  await check(recovered, worker)
  const resumed = await h.resume(a.id)
  assert.notEqual(resumed, a)
  await check(resumed, worker)
  await h.prompt(resumed, 'Resume inspection.')
  await check(await h.delegate(resumed, 'followup'), worker)
  return { resumed, recovered }
}

export async function jobs(ordinary, expected, a, b) {
  const foreground = check(ordinary, expected, gate('foreground') + probe)
  try {
    await ready('foreground')
    const explicit = await bash(a, gate('explicit') + probe, { run_in_background: true })
    assert.equal(explicit.kind, 'background')
    await ready('explicit')
    const timed = await bash(b, gate('timed') + probe, { timeoutMs: 100 })
    assert.equal(timed.kind, 'promoted')
    await ready('timed')
    await check(ordinary, expected)
    for (const [key, job, owner] of [['timed', timed, b], ['explicit', explicit, a]]) {
      release(key)
      const output = await collect(owner, job.jobId)
      assert.equal(output.job.status, 'completed')
      assert.equal(output.text, worker)
    }
    const cancel = await bash(a, gate('cancel') + 'echo unexpected', { run_in_background: true })
    await ready('cancel')
    const { outcome } = await tool(a, 'job_kill', { job_id: cancel.jobId })
    assert.equal(outcome, 'cancellation-requested')
    assert.equal((await collect(a, cancel.jobId)).job.status, 'killed')
  } finally {
    for (const key of ['foreground', 'explicit', 'timed', 'cancel']) release(key)
    await foreground
  }
}
