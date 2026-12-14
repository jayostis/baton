#!/usr/bin/env node
// SessionStart hook: brings the plugin's own folder to baton's latest main, so a session loads what was merged since
// the last one. It runs `git fetch` (at most 5 s) and fast-forwards, and only when the folder is its own repository,
// is on `main` and has no uncommitted or untracked changes. It never switches branches, never merges, and says
// nothing whatever happens: a session must not start with noise, or wait. BATON_SESSION_PULL=0 turns it off.

import { fileURLToPath } from 'node:url'
import { run as realRun, isMain } from './lib/exec.mjs'

export const FETCH_MS = 5000

// Why the folder is left alone, or null when it may be pulled.
export function whyNot(dir, run = realRun, windows = process.platform === 'win32') {
  const top = run('git', ['-C', dir, 'rev-parse', '--show-toplevel'])
  const norm = (p) => {
    const path = String(p).replace(/\\/g, '/').replace(/\/$/, '')
    return windows ? path.toLowerCase() : path
  }
  if (!top.ok || norm(top.out) !== norm(dir)) return 'not a repository of its own'
  const branch = run('git', ['-C', dir, 'symbolic-ref', '--short', '-q', 'HEAD'])
  if (!branch.ok || branch.out !== 'main') return 'not on main'
  const status = run('git', ['-C', dir, 'status', '--porcelain'])
  if (!status.ok || status.out) return 'uncommitted or untracked changes'
  return null
}

// Fast-forwards `dir` when whyNot allows. Returns whether it pulled; any failure, a fetch past FETCH_MS included, is
// false.
export function pull(dir, run = realRun) {
  if (whyNot(dir, run)) return false
  if (!run('git', ['-C', dir, 'fetch', '--quiet'], { timeout: FETCH_MS }).ok) return false
  return run('git', ['-C', dir, 'merge', '--ff-only', '--quiet', '@{upstream}']).ok
}

if (isMain(import.meta.url)) {
  try {
    if (process.env.BATON_SESSION_PULL !== '0') {
      pull(process.env.CLAUDE_PLUGIN_ROOT || fileURLToPath(new URL('..', import.meta.url)))
    }
  } catch {}
}
