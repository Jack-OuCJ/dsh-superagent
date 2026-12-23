/** Read the documented prepare-command prefix on upgrade. Only visit leading
 * assignments, never look for a flag inside arguments, comments or shell code.
 * At launch override the literal in memory, since sh would otherwise let it
 * shadow the Ticket's environment. The saved command is always left intact. */
export function workflowPrepare(prepare: string, override?: boolean) {
  let command = prepare.trim(), enabled = false
  // Skip comments and simple `set -e` style preambles, but stop at an
  // unfamiliar word: an expansion may contain spaces and assignment-like data.
  const preamble = /(?:#[^\n]*\n|set[ \t]+-[a-zA-Z]+[ \t]*(?:;|\n|&&))\s*/y
  let start = 0
  while (preamble.test(command)) start = preamble.lastIndex
  const prefix = /(?:env|export)[ \t]+/y
  prefix.lastIndex = start
  // Consume simple variable references as part of the word. Never split a
  // braced default at its internal spaces, or descend into command substitution.
  const reference = /\$(?:[A-Za-z_]|\{[^{}$'"`\\]*\})/.source
  const quoted = `"(?:${/[^"$\\`]/.source}|${reference})*"`
  const plain = /[^\s'"\\$;&|<>()`]/.source
  const word = `(?:'[^']*'|${quoted}|${reference}|${plain})*`
  const assignment = new RegExp(`[A-Za-z_][A-Za-z0-9_]*=${word}(?=[ \\t;\\n&|<>]|$)[ \\t]*`, 'y')
  assignment.lastIndex = prefix.test(command) ? prefix.lastIndex : start
  for (let match; (match = assignment.exec(command));) {
    const flag = /^DSH_WORKFLOW_DEBUG=(['"]?)([01])\1$/.exec(match[0].trimEnd())
    if (!flag) continue
    enabled = flag[2] === '1'
    if (override !== undefined) {
      const at = match.index + flag[0].indexOf(flag[2]!)
      command = command.slice(0, at) + (override ? '1' : '0') + command.slice(at + 1)
    }
  }
  return { command, enabled: override ?? enabled }
}

export const workflowDebugDefault = (executor: { prepare: string; workflowDebug?: boolean }) =>
  executor.workflowDebug ?? workflowPrepare(executor.prepare).enabled
