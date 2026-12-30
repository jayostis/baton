#!/usr/bin/env node
// Marks the current session as running an epic, which is what turns the model rule on.
//
//   node epic-mode.mjs on [<project config>] | off | status
//
// The marker is one file per session, <BATON home>/epic/<session id>, keyed by CLAUDE_CODE_SESSION_ID, which the
// hooks receive as session_id. BATON_EPIC=1 in the environment does the same for a session that cannot write the file.
// `on` reads the config (the one named, else the one the hooks would read) and refuses, exit 1, when its `run_folders`
// is inside a session's temp space. It records that config's absolute path in the marker: the dispatch hook and
// machine.mjs read it first, so the folder a call runs in does not change the epic's limits.

import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } from 'node:fs'
import { join, basename, dirname, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { batonHome } from './lib/runlog.mjs'
import { projectConfigPath, configValue } from './lib/machine.mjs'

export const markerPath = (sessionId, home = batonHome()) => join(home, 'epic', String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_'))

// A path as it would be written on disk: `~` and Git Bash's `/c/` spelled out, links and short names followed as far as
// the path exists, forward slashes.
export function canonical(path) {
  let p = String(path).replace(/^~(?=$|[\\/])/, () => homedir())
  if (process.platform === 'win32') p = p.replace(/^\/([a-z])(?=\/|$)/i, '$1:')
  let head = resolve(p)
  const tail = []
  while (!existsSync(head) && dirname(head) !== head) { tail.unshift(basename(head)); head = dirname(head) }
  try { head = realpathSync.native(head) } catch {}
  return join(head, ...tail).replace(/\\/g, '/').replace(/\/$/, '')
}

// Whether `path` is inside a session's temp space: the OS temp folder, or any folder named `scratchpad`. A new session
// does not find what is there, and a cleanup may delete it.
export function inTempSpace(path) {
  const fold = (p) => { const c = canonical(p); return `${process.platform === 'win32' ? c.toLowerCase() : c}/` }
  const p = fold(path)
  return p.toLowerCase().includes('/scratchpad/') || [tmpdir(), '/tmp'].some((t) => p.startsWith(fold(t)))
}

// What `on` recorded for the session, `{config}`; {} with no marker, or an empty one.
export function recorded(sessionId) {
  try { return sessionId ? JSON.parse(readFileSync(markerPath(sessionId), 'utf8')) ?? {} : {} } catch { return {} }
}

export function inEpic(sessionId, env = process.env) {
  return env.BATON_EPIC === '1' || Boolean(sessionId && existsSync(markerPath(sessionId)))
}

if (process.argv[1] && basename(process.argv[1]) === 'epic-mode.mjs') {
  const [verb, named] = process.argv.slice(2)
  const id = process.env.CLAUDE_CODE_SESSION_ID
  if (!['on', 'off', 'status'].includes(verb) || !id) {
    console.error(!id ? 'epic-mode: CLAUDE_CODE_SESSION_ID is not set; export BATON_EPIC=1 instead' : 'usage: epic-mode.mjs on [<project config>]|off|status')
    process.exit(2)
  }
  const path = markerPath(id)
  if (verb === 'on') {
    const config = named ?? projectConfigPath()
    let text = ''
    try { if (config) text = readFileSync(config, 'utf8') } catch (e) {
      if (named) { console.error(`epic-mode: cannot read the project config ${named}: ${e.code ?? e.message}`); process.exit(2) }
    }
    const runs = configValue(text, 'run_folders')
    if (runs && inTempSpace(runs)) {
      console.error(`epic-mode: run_folders (${runs}, in ${resolve(config)}) is inside a session's temp space: a new session will not find it and a cleanup can delete it. Name a durable folder, such as ~/.baton/runs, then run this again.`)
      process.exit(1)
    }
    mkdirSync(dirname(path), { recursive: true })
    const now = recorded(id)
    if (text) now.config = canonical(config)
    writeFileSync(path, JSON.stringify(now))
  } else if (verb === 'off') rmSync(path, { force: true })
  console.log(`epic mode ${existsSync(path) ? 'on' : 'off'} for session ${id}`)
}
