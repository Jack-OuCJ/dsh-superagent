import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Execution } from '../../src/core/model.ts'
import type { Host } from './host.ts'

/** Only the git subprocess is simulated; registration and the worktree backlinks are real files. */
export function registerWorktrees(h: Host, { directory, branch }: Execution, repositories: readonly string[]) {
  const root = realpathSync(directory)
  const remotes = new Map<string, string>()
  const rows = repositories.map(repository => {
    const name = basename(repository), cwd = join(root, name), git = `${cwd}.git`
    mkdirSync(cwd); mkdirSync(git)
    writeFileSync(join(cwd, '.git'), `gitdir: ${git}`)
    writeFileSync(join(git, 'gitdir'), join(cwd, '.git'))
    remotes.set(cwd, repository)
    return `${name}\tPR\t${name}\t${branch}\torigin/main`
  })
  h.hooks.stdout = (argv, { cwd }) => {
    if (argv[1] === 'rev-parse') return `${cwd}\n${cwd}.git\n${cwd}.git\n${branch}\n`
    if (argv[1] === 'remote') return `https://github.com/${remotes.get(cwd)}.git\n`
  }
  writeFileSync(join(root, '.repos.tsv'), rows.join('\n'))
}
