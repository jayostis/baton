// session-pull.mjs, the SessionStart hook that brings the plugin's folder to baton's latest main: it pulls only on a
// clean main, and says nothing. Real repositories in Temp; the timeout is checked on the argv it passes.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, realpathSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from './lib/temp.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pull, whyNot, FETCH_MS } from '../scripts/session-pull.mjs'
import { run, fakeRun } from '../scripts/lib/exec.mjs'

const script = fileURLToPath(new URL('../scripts/session-pull.mjs', import.meta.url))
const fwd = (p) => p.replace(/\\/g, '/')
const gitEnv = {
  ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
}
const git = (cwd, ...args) => {
  const config = ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main']
  const r = spawnSync('git', [...config, ...args], { cwd, encoding: 'utf8', env: gitEnv })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const commit = (dir, name) => {
  writeFileSync(join(dir, name), `${name}\n`)
  git(dir, 'add', name)
  git(dir, 'commit', '-m', name)
}

// A plugin folder cloned from a remote that is one commit ahead of it. `ahead()` is the remote's head, `here()` the
// folder's.
function plugin() {
  const base = fwd(realpathSync(tempDir('sp-')))
  git(base, 'init', '--bare', '-b', 'main', 'remote.git')
  git(base, 'clone', `${base}/remote.git`, 'plugin')
  const dir = `${base}/plugin`
  commit(dir, 'one'); git(dir, 'push', 'origin', 'main')
  git(base, 'clone', `${base}/remote.git`, 'other')
  commit(`${base}/other`, 'two'); git(`${base}/other`, 'push', 'origin', 'main')
  const head = (d) => () => git(d, 'rev-parse', 'HEAD')
  return { base, dir, here: head(dir), ahead: head(`${base}/other`) }
}

test('pull: a clean main is fast-forwarded; a branch, changes, untracked files, a diverged main are left', () => {
  const p = plugin()
  assert.equal(whyNot(p.dir, run), null)
  assert.equal(pull(p.dir, run), true)
  assert.equal(p.here(), p.ahead())
  const table = [
    ['on a branch', (d) => git(d, 'switch', '-c', 'work'), 'not on main'],
    ['a modified tracked file', (d) => writeFileSync(join(d, 'one'), 'changed'), 'uncommitted or untracked changes'],
    ['an untracked file', (d) => writeFileSync(join(d, 'new.txt'), 'x'), 'uncommitted or untracked changes'],
    ['detached', (d) => git(d, 'checkout', '--detach'), 'not on main'],
  ]
  for (const [name, setup, why] of table) {
    const q = plugin()
    setup(q.dir)
    const head = q.here()
    assert.equal(whyNot(q.dir, run), why, name)
    assert.equal(pull(q.dir, run), false, name)
    assert.equal(q.here(), head, `${name}: unchanged`)
    assert.notEqual(head, q.ahead())
  }
  const diverged = plugin()
  commit(diverged.dir, 'local-only')
  const local = diverged.here()
  assert.equal(pull(diverged.dir, run), false)
  assert.equal(diverged.here(), local, 'never merges')
})

test('pull: a folder in another repository or in none is not pulled; a fetch gets 5 s, a failed one stops', () => {
  const p = plugin()
  mkdirSync(`${p.dir}/nested`)
  assert.equal(whyNot(`${p.dir}/nested`, run), 'not a repository of its own')
  assert.equal(pull(`${p.dir}/nested`, run), false)
  assert.equal(whyNot(p.base, run), 'not a repository of its own')
  const slow = fakeRun([
    { cmd: 'git', match: (a) => a.includes('--show-toplevel'), result: { out: '/x/plugin' } },
    { cmd: 'git', match: (a) => a.includes('symbolic-ref'), result: { out: 'main' } },
    { cmd: 'git', match: (a) => a.includes('status'), result: { out: '' } },
    { cmd: 'git', match: (a) => a.includes('fetch'), result: { ok: false, code: null, err: 'ETIMEDOUT' } },
  ])
  assert.equal(pull('/x/plugin', slow), false)
  assert.equal(slow.calls.find((c) => c.args.includes('fetch')).timeout, FETCH_MS)
  assert.equal(FETCH_MS, 5000)
  assert.equal(slow.calls.some((c) => c.args.includes('merge')), false, 'no merge after a failed fetch')
})

test('whyNot: paths differing only in case are one folder on Windows and two elsewhere', () => {
  const at = (top) => fakeRun([
    { cmd: 'git', match: (a) => a.includes('--show-toplevel'), result: { out: top } },
    { cmd: 'git', match: (a) => a.includes('symbolic-ref'), result: { out: 'main' } },
    { cmd: 'git', match: (a) => a.includes('status'), result: { out: '' } },
  ])
  assert.equal(whyNot('/x/plugin', at('/X/Plugin'), true), null)
  assert.equal(whyNot('/x/plugin', at('/X/Plugin'), false), 'not a repository of its own')
})

test('the hook: pulls and prints nothing, even outside a repository; BATON_SESSION_PULL=0 turns it off', () => {
  const p = plugin()
  const hook = (dir, env = {}) => spawnSync(process.execPath, [script], {
    input: '{"hook_event_name":"SessionStart"}', encoding: 'utf8', env: { ...gitEnv, CLAUDE_PLUGIN_ROOT: dir, ...env },
  })
  const off = hook(p.dir, { BATON_SESSION_PULL: '0' })
  assert.notEqual(p.here(), p.ahead())
  assert.deepEqual([off.status, off.stdout, off.stderr], [0, '', ''])
  const on = hook(p.dir)
  assert.deepEqual([on.status, on.stdout, on.stderr], [0, '', ''])
  assert.equal(p.here(), p.ahead())
  const lost = hook(join(p.base, 'nowhere'))
  assert.deepEqual([lost.status, lost.stdout, lost.stderr], [0, '', ''])
  assert.equal(readFileSync(join(p.dir, 'two'), 'utf8').trim(), 'two')
})
