import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DISPATCH_TOKEN_FILE, bearerMatches, dispatchToken } from '../src/app/dispatch-token.ts'

it('creates the dispatch token readable by the owner only, keeps it, and replaces a malformed one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-token-'))
  const path = join(dir, DISPATCH_TOKEN_FILE)
  const token = dispatchToken(dir)
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(dispatchToken(dir)).toBe(token)
  writeFileSync(path, 'broken', { mode: 0o644 })
  const next = dispatchToken(dir)
  expect(next).not.toBe(token)
  expect(readFileSync(path, 'utf8').trim()).toBe(next)
  expect(statSync(path).mode & 0o777).toBe(0o600)
})

it('accepts only the exact token as a Bearer credential', () => {
  const token = 'x'.repeat(43)
  expect(bearerMatches(`Bearer ${token}`, token)).toBe(true)
  expect(bearerMatches(`bearer ${token}`, token)).toBe(false)
  expect(bearerMatches(`Bearer ${'y'.repeat(43)}`, token)).toBe(false)
  expect(bearerMatches(token, token)).toBe(false)
  expect(bearerMatches(undefined, token)).toBe(false)
  expect(bearerMatches([`Bearer ${token}`], token)).toBe(false)
})
