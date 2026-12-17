import { spawn } from 'node:child_process'
import { scrubbedParentEnv, type SubprocessRuntime, type SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

/** Run the plugin's actual argv and overlay on DSH's scrubbed base. No implicit test Git overrides. */
export const localSubprocess = {
  supportsLocalExecutionEnv: true,
  spawn({ argv, cwd, env, signal }: SubprocessSpawnSpec) {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: { ...scrubbedParentEnv(), ...env }, signal })
    child.stdin.end()
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (exitCode, signal) => resolve({ exitCode, signal }))
    })
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
} as unknown as SubprocessRuntime
