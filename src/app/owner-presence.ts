import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { CenterTarget } from './api.ts'

const exec = promisify(execFile)

// An authenticated browser (including automation) can obtain a preview and drive a real click.
// Require a fresh device-owner check outside the renderer. Never accept credentials or a browser
// assertion of presence. Only the OS sees the biometric/passcode; no authentication is cached.
const check = `
import Foundation
import LocalAuthentication
let context = LAContext()
context.touchIDAuthenticationAllowableReuseDuration = 0
guard let reason = ProcessInfo.processInfo.environment["MERGE_REASON"],
      context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { exit(2) }
context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
    guard ok else { exit(1) }
    print("verified")
    exit(0)
}
dispatchMain()
`

type Version = CenterTarget & { head: string; base: string; sha: string }
let verifying = false
export async function verifyOwner(pull: Version, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (verifying) throw new Error('正在验证其他合入请求，请稍后重新确认')
  if (process.platform !== 'darwin') throw new Error('此主机不支持系统本人验证，未发起合入')
  const { repository, number, head, base, sha } = pull
  // Ref names are untrusted and never interpolated into source or a shell. Reject directional controls
  // rather than displaying a different target in the native prompt.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(repository + head + base)) throw new Error('无法安全显示分支名称，未发起合入')
  const reason = `确认合入 ${repository} #${number}\n${head} → ${base}\nSHA ${sha}`
  verifying = true
  try {
    const result = await exec('/usr/bin/swift', ['-e', check], { signal, cwd: '/', timeout: 90_000, maxBuffer: 16_384,
      env: { PATH: '/usr/bin:/bin', MERGE_REASON: reason } }).catch(() => undefined)
    if (signal.aborted || result?.stdout.trim() !== 'verified') {
      throw new Error('系统本人验证未通过或已取消，未发起合入。请检查 macOS 身份验证和 Swift 命令行工具。')
    }
  } finally { verifying = false }
}
