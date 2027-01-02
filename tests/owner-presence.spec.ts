import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { verifyOwner } from '../src/app/owner-presence.ts'

// Replace the process boundary, not the verification function. Tests never prompt the device owner.
const run = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<{ stdout: string }>>())
vi.mock('node:child_process', () => ({ execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: run }) }))

const version = { repository: 'acme/widgets', number: 42, head: 'feature/input', base: 'main', sha: 'a'.repeat(40) }
const signal = new AbortController().signal
const platform = (value: string) => vi.stubGlobal('process', Object.create(process, { platform: { value } }))
beforeEach(() => { platform('darwin'); run.mockReset() })
afterEach(() => { vi.unstubAllGlobals() })

it('asks the OS about the exact version, without evaluating refs or using the browser as proof', async () => {
  run.mockResolvedValue({ stdout: 'verified\n' })
  const head = 'feat/$(not-a-command)'
  await verifyOwner({ ...version, head }, signal)
  expect(run).toHaveBeenCalledWith('/usr/bin/swift', ['-e', expect.not.stringContaining(head)], {
    signal, timeout: 90_000, maxBuffer: expect.any(Number), cwd: '/', env: { PATH: '/usr/bin:/bin',
      MERGE_REASON: `确认合入 acme/widgets #42\n${head} → main\nSHA ${version.sha}` },
  })
  run.mockRejectedValueOnce(new Error('Cancelled'))
  await expect(verifyOwner(version, signal)).rejects.toThrow('未发起合入')
  expect(run).toHaveBeenCalledTimes(2)
})

it('does not trust silent success, an aborted challenge, a misleading branch or an unsupported host', async () => {
  run.mockResolvedValueOnce({ stdout: '' }).mockResolvedValue({ stdout: 'verified' })
  await expect(verifyOwner(version, signal)).rejects.toThrow('未发起合入')
  await expect(verifyOwner(version, AbortSignal.abort())).rejects.toThrow()
  await expect(verifyOwner({ ...version, base: 'test\u202eproduction' }, signal)).rejects.toThrow('未发起合入')
  platform('linux')
  await expect(verifyOwner(version, signal)).rejects.toThrow('未发起合入')
  expect(run).toHaveBeenCalledTimes(1)
})

it('does not stack concurrent device-owner prompts for a second browser', async () => {
  const challenge = Promise.withResolvers<{ stdout: string }>()
  run.mockReturnValueOnce(challenge.promise).mockResolvedValue({ stdout: 'verified' })
  const first = verifyOwner(version, signal)
  const second = verifyOwner(version, signal)
  challenge.resolve({ stdout: 'verified' })
  await first
  await expect(second).rejects.toThrow('正在验证')
  expect(run).toHaveBeenCalledTimes(1)
})
