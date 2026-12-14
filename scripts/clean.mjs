#!/usr/bin/env node
// Gives back the disk an epic fills, at a wave boundary:
//
//   node clean.mjs [--apply] [--no-fetch] [--verbose]
//
// Without --apply it lists what it would remove and the GB; --apply removes. It removes only
//   (a) git worktrees of the clones under the clones folder (the way clones.mjs finds it), kept out unless clean
//       (no uncommitted or untracked changes; ignored files are fine), not locked, untouched for 2 hours, and either
//       their branch is gone from the remote (with HEAD on some remote branch, so nothing unpushed is lost) or their
//       HEAD is merged into the remote's default branch, then `git worktree prune`;
//   (b) folders directly in the OS Temp folder that match the project config's `## clean` section, `temp_patterns:`
//       (globs, comma separated), with nothing in them written for 2 hours. One it cannot delete is skipped and said
//       so.
// A Temp folder holding a `.git` (a worktree or a repo) is left to pass (a). The remote's default branch is the only
// "merged" it knows: a PR's own base is not asked, because the gate removes a worktree at merge time, when the branch
// is known.
// `keep:` in that section (comma separated paths, quoted or as `/c/...` too) is never touched, and neither is
// anything outside the clones folder and Temp.
// Docker is never touched: `docker volume prune` and `system prune` delete databases. A worktree's size leaves out
// node_modules, which is hard-linked across worktrees and frees little.

import { readdirSync, lstatSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { run as realRun, isMain } from './lib/exec.mjs'
import { findRoot, mainClones } from './clones.mjs'
import {
  listWorktrees, changes, removeWorktree, removeFolder, lastTouched, heldBack, underKeep, readClean, slash,
} from './lib/worktrees.mjs'

export const FETCH_MS = 30000
export const MIN_AGE_MS = 2 * 60 * 60 * 1000
const gb = (bytes) => (bytes / 2 ** 30).toFixed(2)

export { readClean }

// A glob (`*`, `?`) as a pattern for one folder name. A pattern with no literal character, or with a path separator,
// matches nothing: `*` must never be able to empty Temp.
export function nameMatcher(pattern, platform = process.platform) {
  if (!/[^*?]/.test(pattern) || /[\\/]/.test(pattern)) return () => false
  const source = pattern.replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  const re = new RegExp(`^${source}$`, platform === 'win32' ? 'i' : '')
  return (name) => re.test(name)
}

// Bytes under `path`, when anything in it was last written, and whether a `.git` (file or folder) is anywhere in it,
// links not followed.
export function scan(path, { skipNodeModules = false } = {}) {
  let bytes = 0
  let newest = 0
  let hasGit = false
  const stack = [path]
  while (stack.length) {
    const dir = stack.pop()
    let names
    try { names = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of names) {
      const p = `${dir}/${e.name}`
      let st
      try { st = lstatSync(p) } catch { continue }
      newest = Math.max(newest, st.mtimeMs)
      if (e.name === '.git') hasGit = true
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) { if (!(skipNodeModules && e.name === 'node_modules')) stack.push(p) } else bytes += st.size
    }
  }
  try { newest = Math.max(newest, lstatSync(path).mtimeMs) } catch {}
  return { bytes, newest, hasGit }
}

// What would be removed and what stays, with the reason. Reads, and fetches each clone's remote unless `fetch` is
// false.
export function plan({
  root, tmp = tmpdir(), clean = { temp_patterns: [], keep: [] }, run = realRun, now = Date.now(), fetch = true,
} = {}) {
  const out = { worktrees: [], keptWorktrees: [], prunable: 0, temp: [], keptTemp: [], notes: [] }
  for (const c of mainClones(root, run)) {
    if (fetch && !run('git', ['-C', c.dir, 'fetch', '--prune', '--quiet', 'origin'], { timeout: FETCH_MS }).ok) {
      out.notes.push(`${c.name}: fetch failed or timed out, judging by what it last knew of the remote`)
    }
    const target = `refs/remotes/origin/${c.def}`
    const hasDefault = run('git', ['-C', c.dir, 'rev-parse', '--verify', '-q', target]).ok
    const pruning = run('git', ['-C', c.dir, 'worktree', 'prune', '--dry-run', '--verbose'])
    out.prunable += `${pruning.out}\n${pruning.err}`.split('\n').filter((l) => l.startsWith('Removing ')).length
    for (const w of listWorktrees(c.dir, run).slice(1)) {
      const keep = (why) => out.keptWorktrees.push({ path: w.path, why })
      if (!existsSync(w.path)) continue
      const held = heldBack(w.path, { root, tmp, keep: clean.keep })
      if (held) { keep(held); continue }
      if (w.locked) { keep('locked'); continue }
      const touched = lastTouched(w.path, run)
      const dirty = changes(w.path, run)
      if (dirty) { keep(dirty); continue }
      if (now - touched < MIN_AGE_MS) { keep('touched in the last 2 hours'); continue }
      if (!hasDefault) { keep(`no ${target.replace('refs/remotes/', '')} to judge by`); continue }
      const merged = run('git', ['-C', c.dir, 'merge-base', '--is-ancestor', w.head, target]).ok
      let why
      if (w.branch && !run('git', ['-C', c.dir, 'rev-parse', '--verify', '-q', `refs/remotes/origin/${w.branch}`]).ok) {
        if (!run('git', ['-C', c.dir, 'branch', '-r', '--contains', w.head]).out) {
          keep('its branch is gone from the remote but its HEAD is on no remote branch')
          continue
        }
        why = 'its branch is gone from the remote'
      } else if (merged) why = `merged into ${c.def}`
      else {
        const standing = w.branch ? 'its branch is on the remote and' : 'detached at a commit'
        keep(`${standing} not merged into ${c.def}`)
        continue
      }
      const sized = scan(w.path, { skipNodeModules: true })
      out.worktrees.push({ repo: c.name, dir: c.dir, path: w.path, branch: w.branch, why, ...sized })
    }
  }
  const matchers = clean.temp_patterns.map((p) => nameMatcher(p))
  let names = []
  try { names = readdirSync(tmp) } catch {}
  for (const name of names.sort()) {
    if (!matchers.some((m) => m(name))) continue
    const path = `${slash(tmp)}/${name}`
    const keep = (why) => out.keptTemp.push({ path, why })
    let st
    try { st = lstatSync(path) } catch { continue }
    if (!st.isDirectory()) { keep(st.isSymbolicLink() ? 'a link' : 'not a folder'); continue }
    if (underKeep(path, clean.keep)) { keep('under keep'); continue }
    const s = scan(path)
    if (s.hasGit) { keep('holds a .git: a worktree or repo, left to the worktree pass'); continue }
    if (now - s.newest < MIN_AGE_MS) { keep('written in the last 2 hours'); continue }
    out.temp.push({ path, bytes: s.bytes })
  }
  return out
}

// Removes what `plan` listed. Returns the lines to print and the bytes freed.
export function apply(p, { run = realRun, remove = removeFolder } = {}) {
  const lines = []
  let freed = 0
  for (const w of p.worktrees) {
    const failed = removeWorktree(w.dir, w.path, run)
    if (failed) { lines.push(`skipped worktree ${w.path}: ${failed}`); continue }
    freed += w.bytes
    lines.push(`removed worktree ${w.path} (${gb(w.bytes)} GB)`)
  }
  for (const dir of new Set(p.worktrees.map((w) => w.dir))) run('git', ['-C', dir, 'worktree', 'prune'])
  for (const t of p.temp) {
    try {
      if (remove(t.path) === false) { lines.push(`temp ${t.path}: already gone`); continue }
      if (existsSync(t.path)) { lines.push(`temp ${t.path}: skipped (left behind)`); continue }
      freed += t.bytes
      lines.push(`temp ${t.path}: removed`)
    } catch (e) {
      lines.push(`temp ${t.path}: skipped (${e.code ?? e.message})`)
    }
  }
  return { lines, freed }
}

export function describe(p, { apply: applying = false, verbose = false } = {}) {
  const lines = []
  const verb = applying ? 'removing' : 'would remove'
  for (const n of p.notes) lines.push(`note: ${n}`)
  if (!applying) {
    for (const w of p.worktrees) {
      lines.push(`would remove worktree ${w.path} (${w.repo}, ${w.branch ?? 'detached'}, ${gb(w.bytes)} GB): ${w.why}`)
    }
    for (const t of p.temp) lines.push(`would remove temp ${t.path} (${gb(t.bytes)} GB)`)
  }
  const reasons = new Map()
  for (const k of p.keptWorktrees) reasons.set(k.why, (reasons.get(k.why) ?? 0) + 1)
  if (verbose) for (const k of [...p.keptWorktrees, ...p.keptTemp]) lines.push(`kept ${k.path}: ${k.why}`)
  else if (p.keptWorktrees.length) {
    const counted = [...reasons].map(([why, n]) => `${n} ${why}`).join('; ')
    lines.push(`kept ${p.keptWorktrees.length} worktrees: ${counted} (--verbose names them)`)
  }
  if (!verbose && p.keptTemp.length) {
    const why = p.keptTemp.map((k) => k.why).join('; ')
    lines.push(`kept ${p.keptTemp.length} temp folders that match: ${why} (--verbose names them)`)
  }
  if (p.prunable) {
    const drops = applying ? 'drops' : 'would drop'
    lines.push(`${p.prunable} worktree records point at folders that are gone: git worktree prune ${drops} them`)
  }
  const bytes = [...p.worktrees, ...p.temp].reduce((n, x) => n + x.bytes, 0)
  const hint = applying ? '' : ' (run with --apply to remove them)'
  lines.push(`${verb} ${p.worktrees.length} worktrees and ${p.temp.length} temp folders, ${gb(bytes)} GB${hint}`)
  return lines
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2)
  try {
    const root = findRoot(process.cwd())
    if (!root || !existsSync(root)) {
      console.log('clean: cannot find the folder that holds the clones (set BATON_CLONES_ROOT, or a `clones` section ' +
        'with `root:` in the project config): nothing cleaned')
      process.exit(0)
    }
    const applying = args.includes('--apply')
    const clean = readClean()
    console.log(`clean: clones ${root}, temp ${slash(tmpdir())}, ${clean.temp_patterns.length} temp patterns, ` +
      `${clean.keep.length} keep`)
    const p = plan({ root, clean, fetch: !args.includes('--no-fetch') })
    for (const line of describe(p, { apply: applying, verbose: args.includes('--verbose') })) console.log(line)
    if (applying) {
      const r = apply(p)
      for (const line of r.lines) console.log(line)
      console.log(`freed ${gb(r.freed)} GB`)
    }
  } catch (e) { console.error(`clean.mjs: ${e.message}`); process.exit(1) }
}
