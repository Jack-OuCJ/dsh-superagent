import { spawn, type ChildProcess } from 'node:child_process'
import { Socket } from 'node:net'
import { fileURLToPath } from 'node:url'

import type { RecoveryState } from './recovery.ts'

function launch(stateDir: string, budgetAlert?: string): ChildProcess {
  const entry = fileURLToPath(import.meta.url).endsWith('.ts') ? './heartbeat-monitor.ts' : './heartbeat-monitor.js'
  const monitor = fileURLToPath(new URL(entry, import.meta.url))
  const args = budgetAlert === undefined ? [String(process.pid)] : ['--budget', budgetAlert]
  const child = spawn(process.execPath, [monitor, ...args], { cwd: stateDir, detached: true, windowsHide: true,
    env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: [budgetAlert === undefined ? 'pipe' : 'ignore', 'ignore', 'inherit'] })
  child.unref()
  return child
}

/** One shot after the caller commits the fault-cycle receipt, independent of the Host heartbeat. */
export function alertRecoveryBudget(stateDir: string, ticketId: string, evidence: { action?: RecoveryState['action']; sha?: string } = {}): void {
  // Ticket IDs come from core.key(). Never put a title, reason or raw error on the command line.
  const id = /^[a-f0-9]{32}$/.test(ticketId) ? ticketId : '编号不可用'
  const actions = new Map([['launch', '启动执行会话'], ['step', '重试模型请求'], ['wake', '唤醒执行会话'], ['restart', '恢复中断的执行'], ['reconcile', '核对创建回执']])
  const last = actions.get(evidence.action ?? '') ?? '恢复执行'
  const detail = evidence.sha && /^[a-f0-9]{40}$/.test(evidence.sha)
    ? '提交 ' + evidence.sha.slice(0, 12) + ' 的 PR 创建结果未知，请核对远端，不要重复创建。'
    : '最后尝试：' + last + '。请检查执行记录和网络连接，再决定是否重试。'
  const message = '工单 ' + id + ' 自动恢复预算耗尽。' + detail
  let warned = false
  const fallback = () => {
    if (warned) return
    warned = true
    console.error('SuperAgent ' + message + '本机通知进程不可用。')
  }
  try {
    const child = launch(stateDir, message)
    child.once('error', fallback)
    child.once('exit', code => { if (code !== 0) fallback() })
  } catch { fallback() }
}

/** One private pipe per Runtime: no shared PID file, polling of application state or inherited CLI credentials. */
export function startHeartbeat(stateDir: string): () => void {
  let done = false, timer: NodeJS.Timeout | undefined
  function unavailable() {
    if (done) return
    done = true
    clearInterval(timer)
    console.error('SuperAgent: 宿主心跳监督不可用，请检查服务日志。')
  }
  let child: ChildProcess
  try { child = launch(stateDir) } catch { unavailable(); return () => {} }
  child.on('error', unavailable)
  child.once('close', unavailable)
  const pipe = child.stdin
  if (pipe instanceof Socket) pipe.unref()
  pipe?.on('error', unavailable)
  const beat = () => { if (pipe?.writable && !pipe.writableNeedDrain) pipe.write('.') }
  timer = setInterval(beat, 10_000).unref()
  beat()
  return () => {
    if (done) return
    done = true
    clearInterval(timer)
    if (pipe?.writable) pipe.end('!')
  }
}
