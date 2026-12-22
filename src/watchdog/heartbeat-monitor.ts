/** Standalone entry. Never load the plugin, its settings, or its credential shims here. */
import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync, writeSync } from 'node:fs'

// Local OS notification only. Use fixed executables and pass the message as data, never as script text.
function notify(message: string) {
  const options = { stdio: 'ignore' as const, timeout: 3000, killSignal: 'SIGKILL' as const }
  if (process.platform === 'darwin') {
    spawnSync('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "SuperAgent Watchdog"',
      '-e', 'end run', message], { ...options, env: {} })
  } else if (process.platform === 'linux') {
    spawnSync('/usr/bin/notify-send', ['SuperAgent Watchdog', message], { ...options,
      env: { LANG: 'C.UTF-8', XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}` } })
  }
}

function publish(detail: string) {
  const message = `${new Date().toISOString()} SuperAgent ${detail}`
  try {
    const fd = openSync('watchdog-alerts.log', constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try { if (fstatSync(fd).isFile()) writeSync(fd, message + '\n') } finally { closeSync(fd) }
  } catch { /* The state directory may no longer be writable. */ }
  try { writeSync(2, message + '\n') } catch { /* The Host's log pipe may have closed too. */ }
  notify(message)
}

if (process.argv[2] === '--budget') {
  publish(process.argv[3]!)
} else {
  let lastBeat = '未收到'
  let stopped = false, alerted = false, missed = 0
  function alert(reason: string) {
    if (stopped || alerted) return
    alerted = true
    publish(`宿主${reason} (PID ${process.argv[2]})；最后心跳 ${lastBeat}。请检查宿主状态和服务日志。`)
  }
  // Count missed observations, not wall time: a sleeping computer may resume both processes late.
  const timer = setInterval(() => { if (++missed === 6) alert('心跳超时') }, 10_000)
  // An explicit stop and any number of pulses may be coalesced in one read.
  process.stdin.on('data', (chunk: Buffer) => {
    if (chunk.includes('!')) { stopped = true; return }
    lastBeat = new Date().toISOString()
    alerted = false
    missed = 0
  })
  function disconnect() {
    clearInterval(timer)
    alert('失联')
  }
  process.stdin.on('error', disconnect)
  process.stdin.on('end', disconnect)
}
