import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [mode = 'check', bundle] = process.argv.slice(2)
if (!['baseline', 'check'].includes(mode) || (mode === 'baseline' && !bundle)) {
  throw new Error('Usage: node tests/worker-env-integration/run.mjs [check [lib] | baseline <old-lib>]')
}
const plugin = resolve(import.meta.dirname, '../..')
const harness = realpathSync(process.env.HARNESS_ROOT ?? join(plugin, '../deepseek-harness'))
const tsx = createRequire(join(harness, 'package.json')).resolve('tsx/esm')
const temp = mkdtempDisposableSync(join(tmpdir(), 'worker-env-'))
try {
  const home = realpathSync(temp.path)
  const bin = join(home, 'bin')
  mkdirSync(bin)
  symlinkSync(process.execPath, join(bin, 'node'))
  const lib = join(home, 'lib')
  if (bundle) {
    cpSync(resolve(bundle), lib, { recursive: true })
    for (const dir of ['node_modules', 'prompts', 'skills']) symlinkSync(join(plugin, dir), join(home, dir))
    writeFileSync(join(home, 'package.json'), '{"type":"module","name":"dsh-superagent"}')
  }
  const child = spawnSync(process.execPath, ['--import', pathToFileURL(tsx).href, join(import.meta.dirname, 'scenario.mjs'),
    mode, bundle ? lib : join(plugin, 'src')], {
    cwd: home, stdio: 'inherit', timeout: 90_000,
    env: {
      HOME: home, TMPDIR: home, DSH_HOME: join(home, 'dsh'), DSH_AGENTS_HOME: join(home, 'agents'),
      PATH: `${bin}:/usr/bin:/bin`, TSX_TSCONFIG_PATH: join(harness, 'tsconfig.base.json'),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'personal.gitconfig'), GIT_AUTHOR_NAME: 'Personal',
      NO_PROXY: 'fixture.invalid', GH_TOKEN: 'fixture-only',
    },
  })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
} finally {
  temp.remove()
}
