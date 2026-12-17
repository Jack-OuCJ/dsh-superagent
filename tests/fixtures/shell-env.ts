/** DSH's execution environment boundary, shared by Runtime instances on one test host. */
type Target = 'local' | 'remote' | 'subagent'
type Caller = { id: string }
type Contribution = {
  name: string
  resolve(agent: Caller | undefined, target: Target): Readonly<Record<string, string | undefined>> | undefined
}

export function shellEnvRegistry() {
  let current: Contribution | undefined
  const required = new Map<string, string>()
  return {
    registerExecutionEnv(contributor: Contribution) {
      if (current) throw new Error('Duplicate execution policy')
      current = contributor
      return () => { if (current === contributor) current = undefined }
    },
    requireExecutionEnv(name: string, sessionId: string) { required.set(sessionId, name) },
    executionEnv(agent: Caller | undefined, target: Target) {
      const env = current?.resolve(agent, target)
      const name = agent && required.get(agent.id)
      if (name && (current?.name !== name || !env)) throw new Error('Required execution policy unavailable')
      return env
    },
  }
}
