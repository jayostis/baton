// clean.mjs: gives back the disk an epic fills. Real repositories, worktrees and folders in a Temp of its own; `now` is
// moved forward where a test needs worktrees older than 2 hours.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync, writeFileSync, realpathSync, existsSync, utimesSync, readdirSync, rmSync, symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tempDir } from './lib/temp.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { plan, apply, describe, nameMatcher, readClean, MIN_AGE_MS } from '../scripts/clean.mjs'
import { run } from '../scripts/lib/exec.mjs'
import { removeFolder } from '../scripts/lib/worktrees.mjs'

const script = fileURLToPath(new URL('../scripts/clean.mjs', import.meta.url))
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
const win = process.platform === 'win32'
const LATER = Date.now() + 3 * 60 * 60 * 1000
const longAgo = new Date(Date.now() - 3 * 60 * 60 * 1000)
const age = (path) => {
  utimesSync(path, longAgo, longAgo)
  for (const e of readdirSync(path, { withFileTypes: true })) {
    const p = join(path, e.name)
    if (e.isDirectory()) age(p)
    else utimesSync(p, longAgo, longAgo)
  }
}
const paths = (p) => p.worktrees.map((w) => w.path.split('/').pop()).sort()
const keptWhy = (p, name) => p.keptWorktrees.find((k) => k.path.endsWith(`/${name}`))?.why

// alpha has a worktree for each way a branch can stand; beta has two detached ones. With `bare`, no repositories at
// all.
function layout({ bare = false } = {}) {
  const base = fwd(realpathSync(tempDir('cl-')))
  const root = `${base}/clones`
  mkdirSync(`${base}/remotes`); mkdirSync(root); mkdirSync(`${base}/tmp`)
  const clones = {}
  const outer = fwd(realpathSync(tempDir('cl-out-')))
  const keep = [`${root}/.worktrees/keep`, `${root}/.worktrees/holds-keep/data`, `${root}/.worktrees/CASEY`]
  const result = () => ({ base, root, outer, tmp: `${base}/tmp`, clones, clean: { temp_patterns: [], keep } })
  if (bare) return result()
  for (const name of ['alpha', 'beta']) {
    git(`${base}/remotes`, 'init', '--bare', '-b', 'main', `${name}.git`)
    git(root, 'clone', `${base}/remotes/${name}.git`, name)
    clones[name] = `${root}/${name}`
    commit(clones[name], 'one')
    git(clones[name], 'push', 'origin', 'main')
  }
  const a = clones.alpha
  git(a, 'config', 'status.showUntrackedFiles', 'no')
  writeFileSync(`${a}/.git/info/exclude`, 'node_modules/\n')
  // Merged into main on the remote, the branch left on it / deleted from it.
  for (const n of ['merged-kept', 'merged-gone']) {
    git(a, 'switch', '-c', `feat/${n}`); commit(a, n); git(a, 'push', 'origin', `feat/${n}`); git(a, 'switch', 'main')
    git(a, 'merge', '--no-ff', '-m', n, `feat/${n}`)
  }
  git(a, 'push', 'origin', 'main')
  git(a, 'push', 'origin', '--delete', 'feat/merged-gone')
  git(a, 'switch', '-c', 'feat/open'); commit(a, 'open'); git(a, 'push', 'origin', 'feat/open')
  git(a, 'switch', 'main')
  git(a, 'switch', '-c', 'feat/unpushed'); commit(a, 'unpushed'); git(a, 'switch', 'main')
  for (const n of ['merged-kept', 'merged-gone', 'open', 'unpushed']) {
    git(a, 'worktree', 'add', `${root}/.worktrees/${n}`, `feat/${n}`)
  }
  for (const n of ['dirty', 'locked', 'keep', 'holds-keep', 'casey']) {
    git(a, 'worktree', 'add', '--detach', `${root}/.worktrees/${n}`, 'main')
  }
  git(a, 'worktree', 'add', '--detach', `${outer}/outside`, 'main')
  writeFileSync(`${root}/.worktrees/dirty/notes.txt`, 'x')
  mkdirSync(`${outer}/linked`); writeFileSync(`${outer}/linked/target.txt`, 'x')
  mkdirSync(`${root}/.worktrees/merged-gone/node_modules/@s`, { recursive: true })
  symlinkSync(`${outer}/linked`, `${root}/.worktrees/merged-gone/node_modules/@s/pkg`, win ? 'junction' : 'dir')
  git(a, 'worktree', 'lock', `${root}/.worktrees/locked`)
  const b = clones.beta
  git(b, 'worktree', 'add', '--detach', `${root}/.worktrees/detached-merged`, 'main')
  commit(b, 'local-only'); git(b, 'switch', '-c', 'local'); git(b, 'switch', 'main')
  git(b, 'reset', '-q', '--hard', 'origin/main')
  git(b, 'worktree', 'add', '--detach', `${root}/.worktrees/detached-ahead`, 'local')
  return result()
}

// One layout for the two tests that need worktrees, built when the first asks; the second removes some.
let shared
const full = () => (shared ??= layout())

test('plan: a clean, old worktree goes if its branch is gone or merged; the rest stay, with the reason', () => {
  const l = full()
  const fresh = plan({ root: l.root, tmp: l.tmp, clean: l.clean })
  assert.deepEqual(paths(fresh), [], 'all of them were touched a minute ago')
  assert.equal(keptWhy(fresh, 'merged-gone'), 'touched in the last 2 hours')
  const p = plan({ root: l.root, tmp: l.tmp, clean: l.clean, now: LATER })
  assert.deepEqual(paths(p), ['detached-merged', 'merged-gone', 'merged-kept', ...(win ? [] : ['casey'])].sort())
  assert.equal(p.worktrees.find((w) => w.path.endsWith('merged-gone')).why, 'its branch is gone from the remote')
  assert.equal(p.worktrees.find((w) => w.path.endsWith('merged-kept')).why, 'merged into main')
  assert.equal(keptWhy(p, 'dirty'), 'uncommitted or untracked changes')
  assert.equal(keptWhy(p, 'locked'), 'locked')
  assert.equal(keptWhy(p, 'open'), 'its branch is on the remote and not merged into main')
  assert.equal(keptWhy(p, 'unpushed'), 'its branch is gone from the remote but its HEAD is on no remote branch')
  assert.equal(keptWhy(p, 'detached-ahead'), 'detached at a commit not merged into main')
  assert.equal(keptWhy(p, 'keep'), 'under keep')
  assert.equal(keptWhy(p, 'holds-keep'), 'under keep', 'a keep inside the worktree')
  assert.equal(keptWhy(p, 'casey'), win ? 'under keep' : undefined, 'a case-only difference is one path on Windows')
  assert.equal(keptWhy(p, 'outside'), 'outside the clones folder and Temp')
  assert.ok(p.worktrees.every((w) => w.bytes > 0))
})

test('apply: removes what plan listed with git worktree remove, never forcing; prunes a stale record', () => {
  const l = full()
  rmSync(`${l.root}/.worktrees/open`, { recursive: true })
  const p = plan({ root: l.root, tmp: l.tmp, clean: l.clean, now: LATER })
  assert.equal(p.prunable, 1)
  assert.match(describe(p).join('\n'), /would remove worktree .*merged-gone \(alpha, feat\/merged-gone, 0\.00 GB\)/)
  assert.ok(existsSync(`${l.root}/.worktrees/merged-gone`), 'listing removes nothing')
  writeFileSync(`${l.root}/.worktrees/merged-kept/late.txt`, 'written between the plan and the apply')
  const r = apply(p)
  assert.match(r.lines.join('\n'), /skipped worktree .*merged-kept: .*untracked/, 'git refuses one changed since')
  assert.match(r.lines.join('\n'), /removed worktree .*merged-gone/)
  for (const gone of ['merged-gone', 'detached-merged']) {
    assert.equal(existsSync(`${l.root}/.worktrees/${gone}`), false, gone)
  }
  for (const stays of ['merged-kept', 'dirty', 'locked', 'unpushed', 'keep']) {
    assert.equal(existsSync(`${l.root}/.worktrees/${stays}`), true, stays)
  }
  assert.equal(existsSync(`${l.outer}/outside`), true)
  assert.equal(existsSync(`${l.outer}/linked/target.txt`), true, 'a junction in a removed worktree is not followed')
  assert.equal(existsSync(l.clones.alpha), true)
  assert.doesNotMatch(git(l.clones.alpha, 'worktree', 'list'), /wt\/open/, 'pruned')
})

test('nameMatcher: a glob matches one folder name; only wildcards, or a separator, match nothing', () => {
  const m = nameMatcher('cascade-evals-*')
  assert.deepEqual(['cascade-evals-1a', 'cascade-evals-'].map(m), [true, true])
  assert.deepEqual(['xcascade-evals-1', 'cascade-eval-1'].map(m), [false, false])
  assert.equal(nameMatcher('a.b?')('a.bz'), true)
  assert.equal(nameMatcher('a.b?')('aXbz'), false, 'a dot is a dot')
  for (const bad of ['*', '?*', '**', '../*', 'a/*', 'a\\*', '']) assert.equal(nameMatcher(bad)('anything'), false, bad)
})

test('temp: a matching, old, unkept folder goes; the rest stay, with why; --apply says what it could not', () => {
  const l = layout({ bare: true })
  const put = (path, text) => writeFileSync(`${l.tmp}/${path}`, text)
  const mk = (name, files = ['f.bin']) => {
    mkdirSync(`${l.tmp}/${name}`)
    for (const f of files) put(`${name}/${f}`, 'x'.repeat(1000))
  }
  for (const n of ['old', 'stuck', 'new', 'inner', 'wt', 'repo']) mk(`cascade-evals-${n}`)
  mk('kept-pod-1'); mk('unrelated'); mk('cascade-evals-deep', [])
  mkdirSync(`${l.tmp}/cascade-evals-deep/sub`)
  put('cascade-evals-wt/.git', 'gitdir: elsewhere'); put('cascade-evals-wt/new.txt', 'uncommitted')
  mkdirSync(`${l.tmp}/cascade-evals-repo/.git`)
  put('cascade-evals-file.txt', 'x')
  put('cascade-evals-deep/sub/.git', 'gitdir: elsewhere'); put('cascade-evals-deep/sub/new.txt', 'untracked')
  const old = ['old', 'stuck', 'inner', 'wt', 'repo', 'deep'].map((n) => `cascade-evals-${n}`)
  for (const n of [...old, 'kept-pod-1', 'unrelated']) age(`${l.tmp}/${n}`)
  put('cascade-evals-inner/fresh.txt', 'written a minute ago')
  const clean = { temp_patterns: ['cascade-evals-*', 'kept-pod-*', '*'], keep: [`${l.tmp}/kept-pod-1`] }
  const p = plan({ root: l.root, tmp: l.tmp, clean, fetch: false })
  assert.deepEqual(p.temp.map((t) => t.path.split('/').pop()), ['cascade-evals-old', 'cascade-evals-stuck'])
  const holdsGit = 'holds a .git: a worktree or repo, left to the worktree pass'
  const recent = 'written in the last 2 hours'
  assert.deepEqual(Object.fromEntries(p.keptTemp.map((k) => [k.path.split('/').pop(), k.why])), {
    'cascade-evals-file.txt': 'not a folder',
    'cascade-evals-deep': holdsGit,
    'cascade-evals-wt': holdsGit,
    'cascade-evals-repo': holdsGit,
    'cascade-evals-inner': recent,
    'cascade-evals-new': recent,
    'kept-pod-1': 'under keep',
  })
  assert.ok(p.temp.every((t) => t.bytes === 1000))
  assert.equal(existsSync(`${l.tmp}/cascade-evals-old`), true, 'planning removes nothing')
  const busy = () => Object.assign(new Error('busy'), { code: 'EBUSY' })
  const r = apply(p, {
    remove: (path) => {
      if (path.endsWith('stuck')) throw busy()
      return removeFolder(path)
    },
  })
  assert.match(r.lines.join('\n'), /temp .*cascade-evals-old: removed/)
  assert.match(r.lines.join('\n'), /temp .*cascade-evals-stuck: skipped \(EBUSY\)/)
  assert.equal(r.freed, 1000)
  const left = readdirSync(l.tmp).sort()
  const stays = old.filter((n) => n !== 'cascade-evals-old')
  assert.deepEqual(left, [...stays, 'cascade-evals-file.txt', 'cascade-evals-new', 'kept-pod-1', 'unrelated'].sort())
})

test('the command: lists, removes with --apply, reads the config, says when it has no clones folder', () => {
  const l = layout({ bare: true })
  mkdirSync(`${l.tmp}/cascade-evals-old`)
  writeFileSync(`${l.tmp}/cascade-evals-old/f.bin`, 'x'.repeat(2048))
  age(`${l.tmp}/cascade-evals-old`)
  mkdirSync(`${l.tmp}/keep-me`); age(`${l.tmp}/keep-me`)
  const config = `${l.base}/project.md`
  const section = `## clean\ntemp_patterns: cascade-evals-*, keep-*\nkeep: "${l.tmp}/keep-me", /c/zz/yy\n`
  writeFileSync(config, `${section}\n## machine\nheavy_slots: 2\n`)
  assert.deepEqual(
    readClean({ BATON_PROJECT_CONFIG: config }),
    { temp_patterns: ['cascade-evals-*', 'keep-*'], keep: [`${l.tmp}/keep-me`, win ? 'c:/zz/yy' : '/c/zz/yy'] },
    'a quoted keep and a /c/ one are read as the paths they name',
  )
  const env = {
    ...gitEnv, BATON_CLONES_ROOT: l.root, BATON_PROJECT_CONFIG: config, TEMP: l.tmp, TMP: l.tmp, TMPDIR: l.tmp,
    BATON_MACHINE_FILE: `${l.base}/none.json`,
  }
  const go = (...args) => {
    return spawnSync(process.execPath, [script, '--no-fetch', ...args], { cwd: l.base, encoding: 'utf8', env })
  }
  const listed = go()
  assert.equal(listed.status, 0, listed.stderr)
  assert.match(listed.stdout, /would remove temp .*cascade-evals-old \(0\.00 GB\)/)
  assert.match(listed.stdout, /would remove 0 worktrees and 1 temp folders/)
  assert.match(listed.stdout, /kept 1 temp folders that match: under keep/)
  assert.match(listed.stdout, /run with --apply/)
  assert.equal(existsSync(`${l.tmp}/cascade-evals-old`), true)
  const done = go('--apply')
  assert.match(done.stdout, /temp .*cascade-evals-old: removed/)
  assert.deepEqual(readdirSync(l.tmp), ['keep-me'])
  const noClones = { ...env, BATON_CLONES_ROOT: '', BATON_PROJECT_CONFIG: '' }
  const lost = spawnSync(process.execPath, [script], { cwd: tmpdir(), encoding: 'utf8', env: noClones })
  assert.match(lost.stdout, /cannot find the folder that holds the clones/)
  assert.equal(lost.status, 0)
})

test('removeFolder: a gone path is reported gone; any other lstat failure throws, is skipped, not counted', () => {
  const base = fwd(realpathSync(tempDir('cl-rf-')))
  const eperm = () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }) }
  assert.throws(() => removeFolder(`${base}/x`, { lstat: eperm }), { code: 'EPERM' })
  const p = { worktrees: [], temp: [{ path: `${base}/x`, bytes: 7 }, { path: `${base}/gone`, bytes: 9 }] }
  mkdirSync(`${base}/x`)
  const r = apply(p, { remove: (path) => removeFolder(path, { lstat: path.endsWith('/x') ? eperm : undefined }) })
  assert.match(r.lines.join('\n'), /temp .*\/x: skipped \(EPERM\)/)
  assert.match(r.lines.join('\n'), /temp .*\/gone: already gone/)
  assert.doesNotMatch(r.lines.join('\n'), /: removed/)
  assert.equal(r.freed, 0)
  assert.equal(existsSync(`${base}/x`), true)
  const left = apply({ worktrees: [], temp: [{ path: `${base}/x`, bytes: 7 }] }, { remove: () => true })
  assert.match(left.lines.join('\n'), /x: skipped \(left behind\)/)
  assert.equal(left.freed, 0, 'freed counts only folders actually removed')
})

test('removeFolder: a path that is itself a link is unlinked, and nothing it points at is touched', () => {
  const base = fwd(realpathSync(tempDir('cl-rf-')))
  mkdirSync(`${base}/target/inner`, { recursive: true }); writeFileSync(`${base}/target/inner/f.txt`, 'x')
  mkdirSync(`${base}/other`); writeFileSync(`${base}/other/o.txt`, 'x')
  const kind = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(`${base}/other`, `${base}/target/link`, kind)
  symlinkSync(`${base}/target`, `${base}/entry`, kind)
  assert.equal(removeFolder(`${base}/gone`), false)
  removeFolder(`${base}/entry`)
  assert.equal(existsSync(`${base}/entry`), false)
  assert.equal(existsSync(`${base}/target/link/o.txt`), true, 'a link inside what the path pointed at is left in place')
  assert.equal(existsSync(`${base}/target/inner/f.txt`), true)
})


test('a test file makes its Temp folders under one baton-tmp- parent, and leaves none, pass or fail', () => {
  const lib = pathToFileURL(fileURLToPath(new URL('./lib/temp.mjs', import.meta.url))).href
  const failing = join(tempDir('failing-'), 'fails.test.mjs')
  writeFileSync(failing, `import { test } from 'node:test'\nimport { tempDir } from '${lib}'\n` +
    "test('fails', () => { tempDir('x-'); throw new Error('red') })\n")
  const walk = fileURLToPath(new URL('./walk.test.mjs', import.meta.url))
  const inSandbox = (file, env = {}) => {
    const sandbox = tempDir('sandbox-')
    const childEnv = { ...process.env, TEMP: sandbox, TMP: sandbox, TMPDIR: sandbox, ...env }
    delete childEnv.NODE_TEST_CONTEXT
    const r = spawnSync(process.execPath, ['--test', file], { encoding: 'utf8', env: childEnv })
    return { r, left: readdirSync(sandbox) }
  }
  const made = inSandbox(walk, { BATON_TEST_KEEP: '1' })
  assert.match(made.r.stdout, /ℹ pass [1-9]/)
  assert.equal(made.left.length, 1, 'one parent for the whole file')
  assert.match(made.left[0], /^baton-tmp-/)
  const passed = inSandbox(walk)
  assert.match(passed.r.stdout, /ℹ pass [1-9]/)
  assert.match(passed.r.stdout, /ℹ fail 0/)
  assert.deepEqual(passed.left, [])
  assert.equal(inSandbox(failing, { BATON_TEST_KEEP: '1' }).left.length, 1, 'the failing file made a folder')
  const red = inSandbox(failing)
  assert.match(red.r.stdout, /ℹ fail 1/)
  assert.notEqual(red.r.status, 0)
  assert.deepEqual(red.left, [])
})
