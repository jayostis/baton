// What the gate (after a merge) and clean.mjs both need to know about a clone's linked worktrees. Everything takes `run`
// (scripts/lib/exec.mjs) so a test can use a real repository or a recording double.

import { statSync } from 'node:fs'

export const slash = (p) => String(p).replace(/\\/g, '/').replace(/\/$/, '')

// A path as it compares: forward slashes, and lower case on Windows, where the drive letter and folders are not case-sensitive.
export const same = (p) => (process.platform === 'win32' ? slash(p).toLowerCase() : slash(p))

// Whether `child` is `parent` or inside it.
export const within = (child, parent) => same(child) === same(parent) || same(child).startsWith(`${same(parent)}/`)

// The worktrees of the repository at `dir`, the main one first: where each is, what it has checked out (`branch` is null
// when detached) and whether git has it locked.
export function listWorktrees(dir, run) {
  const r = run('git', ['-C', dir, 'worktree', 'list', '--porcelain'])
  if (!r.ok) return []
  return r.out.split(/\r?\n\r?\n/).filter(Boolean).map((block) => {
    const w = { path: null, head: null, branch: null, locked: false }
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) w.path = slash(line.slice(9))
      else if (line.startsWith('HEAD ')) w.head = line.slice(5)
      else if (line.startsWith('branch refs/heads/')) w.branch = line.slice(18)
      else if (line === 'locked' || line.startsWith('locked ')) w.locked = true
    }
    return w
  }).filter((w) => w.path)
}

// Null when the worktree has no uncommitted or untracked changes (ignored files, such as node_modules, do not count), else
// why it is kept. A status git cannot read counts as changes.
export function changes(path, run) {
  const r = run('git', ['-C', path, 'status', '--porcelain'])
  if (!r.ok) return `its status cannot be read: ${r.err.split('\n')[0]}`
  return r.out ? 'uncommitted or untracked changes' : null
}

// `git worktree remove` without --force, which itself refuses a worktree with changes. Returns null, or why it stayed.
export function removeWorktree(dir, path, run) {
  const r = run('git', ['-C', dir, 'worktree', 'remove', path])
  return r.ok ? null : r.err.split('\n')[0] || 'git worktree remove failed'
}

// When anything in the worktree's git admin folder (HEAD, index, the folder) was last written, in ms; 0 when unreadable.
export function lastTouched(path, run) {
  const gitdir = run('git', ['-C', path, 'rev-parse', '--absolute-git-dir']).out
  let newest = 0
  for (const p of [path, gitdir, gitdir && `${gitdir}/HEAD`, gitdir && `${gitdir}/index`]) {
    try { if (p) newest = Math.max(newest, statSync(p).mtimeMs) } catch {}
  }
  return newest
}
