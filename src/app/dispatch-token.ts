/**
 * The dispatch token: a secret in the state directory that a Session's script on this machine presents to dispatch work
 * through the local Source. DSH's Web server requires a signed-in Peer for every route, which a script cannot obtain, so the
 * dispatch route admits anonymous requests and checks this token instead. Whoever can read the file, that is the deployer's
 * own processes, may dispatch.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const DISPATCH_TOKEN_FILE = 'dispatch-token'
const TOKEN = /^[A-Za-z0-9_-]{43}$/

/** Reads the dispatch token from `stateDir`, creating it readable by the owner only when it is missing or malformed. */
export function dispatchToken(stateDir: string): string {
  const path = join(stateDir, DISPATCH_TOKEN_FILE)
  try {
    const token = readFileSync(path, 'utf8').trim()
    if (TOKEN.test(token)) return token
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const token = randomBytes(32).toString('base64url')
  writeFileSync(path, `${token}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  return token
}

/** Whether an `Authorization` header carries `token` as a Bearer credential. */
export function bearerMatches(header: string | readonly string[] | undefined, token: string): boolean {
  const match = typeof header === 'string' ? /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header.trim()) : null
  return !!match && timingSafeEqual(Buffer.from(match[1]!), Buffer.from(token))
}
