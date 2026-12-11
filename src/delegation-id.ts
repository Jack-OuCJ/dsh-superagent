const prefix = 'dsh-superagent-delegation-'

export const delegationSessionId = (workerId: string): string => `${prefix}${workerId}`
export const delegationWorkerId = (sessionId: string): string | undefined =>
  sessionId.startsWith(`${prefix}worker-`) ? sessionId.slice(prefix.length) : undefined
