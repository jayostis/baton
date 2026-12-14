// What the gate (after a merge) and clean.mjs both need to know about a clone's linked worktrees. Everything takes
// `run` (scripts/lib/exec.mjs) so a test can use a real repository or a recording double.

import { statSync, lstatSync, readdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { projectConfigPath, keyValueSection } from './machine.mjs'

export const slash = (p) => String(p).replace(/\\/g, '/').replace(/\/$/, '')

// A path as it compares: forward slashes, and lower case on Windows, where the drive letter and folders are not
// case-sensitive.
export const same = (p) => (process.platform === 'win32' ? slash(p).toLowerCase() : slash(p))

// A path from the config as it compares: quotes dropped, and on Windows a Git Bash `/c/...` as `c:/...`.
export const configPath = (p) => {
  const q = String(p).trim().replace(/^(["'])(.*)\1$/, '$2')
  return process.platform === 'win32' ? slash(q).replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:') : slash(q)
}

// The `## clean` section of the project config: { temp_patterns: [...], keep: [...] }.
export function readClean(env = process.env, cwd = process.cwd()) {
  const list = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  let section = {}
  try {
    const path = projectConfigPath(env, cwd)
    if (path) section = keyValueSection(readFileSync(path, 'utf8'), 'clean')
  } catch {}
  return { temp_patterns: list(section.temp_patterns), keep: list(section.keep).map(configPath) }
}

// Whether `path` is a `keep:` entry, inside one, or holds one.
export const underKeep = (path, keep) => keep.some((k) => within(path, k) || within(k, path))

// Why a worktree at `path` is never removed by clean.mjs or the gate, or null: outside the clones folder and Temp, or
// under a `keep`.
export function heldBack(path, { root, tmp = tmpdir(), keep = [] }) {
  if (!within(path, root) && !within(path, tmp)) return 'outside the clones folder and Temp'
  if (underKeep(path, keep)) return 'under keep'
  return null
}

// Whether `child` is `parent` or inside it.
export const within = (child, parent) => same(child) === same(parent) || same(child).startsWith(`${same(parent)}/`)

// The worktrees of the repository at `dir`, the main one first: where each is, what it has checked out (`branch` is
// null when detached) and whether git has it locked.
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

// Null when the worktree has no uncommitted or untracked changes (ignored files, such as node_modules, do not count),
// else why it is kept. A status git cannot read counts as changes.
export function changes(path, run) {
  const r = run('git', ['-C', path, 'status', '--porcelain', '--untracked-files=all'])
  if (!r.ok) return `its status cannot be read: ${r.err.split('\n')[0]}`
  return r.out ? 'uncommitted or untracked changes' : null
}

// Returns false when `path` is already gone; any other failure to look at it throws. A `path` that is itself a link
// is only unlinked. Else every link (junction or symlink) under it is unlinked without following it, then the rest of
// the folder removed.
export function removeFolder(path, { lstat = lstatSync } = {}) {
  let top
  try { top = lstat(path) } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
  if (top.isSymbolicLink()) { rmSync(path, { recursive: true, force: true }); return true }
  const stack = [path]
  while (stack.length) {
    const dir = stack.pop()
    let names
    try { names = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of names) {
      const p = `${dir}/${e.name}`
      let st
      try { st = lstatSync(p) } catch { continue }
      if (st.isSymbolicLink()) rmSync(p, { recursive: true, force: true })
      else if (st.isDirectory()) stack.push(p)
    }
  }
  rmSync(path, { recursive: true, force: true })
  return true
}

// `git worktree remove` without --force, after a status that sees every untracked file. git leaves a folder holding
// a junction (node_modules/@scope/pkg) behind and exits 0, so what is left is removed with its links unlinked, never
// followed.
// Returns null once the folder is gone, or why it stayed.
export function removeWorktree(dir, path, run) {
  const dirty = changes(path, run)
  if (dirty) return dirty
  const r = run('git', ['-C', dir, 'worktree', 'remove', path])
  if (!r.ok) return r.err.split('\n')[0] || 'git worktree remove failed'
  if (existsSync(path)) {
    try { removeFolder(path) } catch (e) { return `git removed it but the folder is left: ${e.code ?? e.message}` }
  }
  return existsSync(path) ? 'git removed it but the folder is left' : null
}

// When anything in the worktree's git admin folder (HEAD, index, the folder) was last written, in ms; 0 when
// unreadable.
export function lastTouched(path, run) {
  const gitdir = run('git', ['-C', path, 'rev-parse', '--absolute-git-dir']).out
  let newest = 0
  for (const p of [path, gitdir, gitdir && `${gitdir}/HEAD`, gitdir && `${gitdir}/index`]) {
    try { if (p) newest = Math.max(newest, statSync(p).mtimeMs) } catch {}
  }
  return newest
}
