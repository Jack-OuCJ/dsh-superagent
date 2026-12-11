/** Owner-authored chat commands for transferring the live SuperAgent entry point. */
import type { UserMessage } from '@deepseek-ai/dsh-llm'

export const MASTER_EFFECTS = ['assessment', 'relay', 'notice'] as const

/** A safe, user-facing refusal to change the binding. */
export class MasterRebindError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) { super(message) }
}

export interface MasterRebindResult { masterId: string; previousMasterId: string; changed: boolean }

/** Match a complete, plain-text control sentence, not text quoted in another request or sent by a Source. */
export function isMasterCommand(message: UserMessage): boolean {
  const source = message.source
  if (source.kind !== 'user' || !('rpcId' in source) || typeof source.rpcId !== 'string'
    || ('principal' in source && source.principal !== undefined)) return false
  const [content] = message.content
  if (message.content.length !== 1 || content?.type !== 'text') return false
  const text = content.text.trim().replace(/[ \t　]+/gu, '').toLowerCase()
  return /^(?:我要|我想|请|帮我|请帮我)?(?:把|将)当前(?:这个)?(?:session|会话)(?:设为|设置为|作为|设成)(?:superagent的?)?主(?:session|会话)[。！.!]?$/u.test(text)
    || text === '/superagent-master'
}
