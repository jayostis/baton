// gate.sh --merge must say whether the merge happened: the orchestrator reads its exit code. It also names the jobs the PR
// never ran because they run on main only, and after a merge prints the wait on main's new head, or with --wait-main runs
// it when such jobs exist. A stub `gh` stands in for GitHub.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, realpathSync, symlinkSync,
} from 'node:fs'
import { join, delimiter } from 'node:path'
import { tempDir } from './lib/temp.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const gate = fileURLToPath(new URL('../scripts/gate.sh', import.meta.url)).replace(/\\/g, '/')
const BASH = process.env.BATON_TEST_BASH || 'bash'
const haveBash = spawnSync(BASH, ['-c', 'echo ok'], { encoding: 'utf8' }).stdout?.trim() === 'ok'
const bashIt = haveBash ? test : test.skip

const MERGED = 'f'.repeat(40)
const MAIN_ONLY = `on:
  push:
    branches: [main]
  pull_request:
jobs:
  tests:
    runs-on: ubuntu-latest
  build-pages:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
`
const PR_ONLY = 'on: [pull_request]\njobs:\n  tests:\n    runs-on: ubuntu-latest\n'

// A gh that reports an open, clean PR with passing checks and no open threads, serves one workflow file at the head,
// merges or fails as told, and reports main's run on the merge commit as told.
function stubGh({
  mergeExit = 0, workflow = PR_ONLY, mainConclusion = 'success', base = 'main', body = '', head = 'abc123',
  headRef = '', prState = 'OPEN', checksFail = '',
} = {}) {
  const dir = tempDir('gh-').replace(/\\/g, '/')
  const log = `${dir}/calls.log`
  writeFileSync(join(dir, 'check.yml'), workflow)
  writeFileSync(join(dir, 'body.md'), body)
  const script = `#!/usr/bin/env bash
echo "$*" >> "${log}"
case "$1 $2" in
  "pr view")
    case "$*" in
      *"--json state"*) echo ${prState} ;;
      *"--json headRefOid -q"*) echo ${head} ;;
      *mergeCommit*) echo ${MERGED} ;;
      *"--json body"*) cat "${dir}/body.md" ;;
      *) echo "${head} CLEAN ${base} ${headRef}" ;;
    esac ;;
  "pr checks") ${checksFail && `echo "${checksFail}" >&2; exit 1;`} case "$*" in *"-q '.[]|.name'"*|*".[]|.name"*) echo build ;; *) ;; esac ;;
  "api graphql") echo 0 ;;
  "api repos/o/r/contents/.github/workflows?ref=${head}")
    echo .github/workflows/check.yml; echo .github/workflows/README.md ;;
  "api -H") case "$*" in *check.yml*) cat "${dir}/check.yml" ;; *) exit 1 ;; esac ;;
  "repo view") case "$*" in *" -R "*) echo "unknown shorthand flag: 'R' in -R" >&2; exit 1 ;; *) echo main ;; esac ;;
  "issue view") case "$3" in 8) echo CLOSED ;; *) echo OPEN ;; esac ;;
  "issue close") ;;
  "pr merge") ${mergeExit === 0 ? 'echo "merged by stub"' : 'echo "GraphQL: Pull Request is not mergeable" >&2'}; exit ${mergeExit} ;;
  "run list")
    case "$*" in
      *"-q length"*) echo 1 ;;
      *"--json status"*) ;;
      *"--json conclusion"*) echo ${mainConclusion} ;;
      *) echo "${mainConclusion}  check  run 1" ;;
    esac ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac
`
  writeFileSync(join(dir, 'gh'), script)
  chmodSync(join(dir, 'gh'), 0o755)
  const cwd = tempDir('gate-cwd-')
  return {
    dir,
    calls: () => readFileSync(log, 'utf8'),
    run: (args, env = {}) => spawnSync(BASH, [gate, 'o/r', '5', ...args], { cwd, encoding: 'utf8', timeout: 60000, env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, BATON_EVENTS: '0', BATON_CLONES_ROOT: '', BATON_PROJECT_CONFIG: '', BATON_MACHINE_FILE: `${dir}/none.json`, ...env } }),
  }
}

bashIt('gate.sh does not pass when the checks could not be read: an empty answer is not a green one', () => {
  const s = stubGh({ checksFail: 'HTTP 502: Bad Gateway' })
  const r = s.run(['--merge'])
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /cannot read .*checks: HTTP 502/)
  assert.doesNotMatch(s.calls(), /^pr merge/m)
  assert.equal(stubGh({ checksFail: "no checks reported on the 'x' branch" }).run([]).status, 0)
})

bashIt('gate.sh --merge exits non-zero, with gh\'s message, when gh pr merge fails; it does not say merged', () => {
  const r = stubGh({ mergeExit: 1 }).run(['--merge'])
  assert.notEqual(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /GATE PASSES/)
  assert.doesNotMatch(r.stdout, /^merged$/m)
  assert.match(r.stderr, /GraphQL: Pull Request is not mergeable/)
  assert.match(r.stderr, /MERGE FAILED/)
})

bashIt('gate.sh --merge exits 0, says merged and prints the wait on main\'s new head; without --merge it never merges', () => {
  const ok = stubGh()
  const merged = ok.run(['--merge'])
  assert.equal(merged.status, 0, merged.stdout + merged.stderr)
  assert.match(merged.stdout, /^merged$/m)
  assert.match(merged.stdout, new RegExp(`wait-ci\\.sh o/r --commit ${MERGED}`))
  assert.doesNotMatch(merged.stdout, /never ran/)
  const dry = stubGh({ mergeExit: 1 }).run([])
  assert.equal(dry.status, 0)
  assert.doesNotMatch(dry.stdout, /^merged$/m)
  assert.doesNotMatch(dry.stdout, /wait-ci/)
})

bashIt('gate.sh names the jobs the PR never ran, from the workflows at its head', () => {
  const s = stubGh({ workflow: MAIN_ONLY })
  const r = s.run([])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /jobs this PR never ran \(they run on main only\):\ncheck\.yml: build-pages/)
  assert.doesNotMatch(r.stdout, /check\.yml: tests/)
  assert.match(s.calls(), /contents\/\.github\/workflows\/check\.yml\?ref=abc123/)
  assert.doesNotMatch(s.calls(), /README\.md\?ref/, 'only .yml and .yaml files are read')
})

bashIt('gate.sh --merge --wait-main waits on main\'s new head when main-only jobs exist: exit 3 when main is red, 0 when green', () => {
  const red = stubGh({ workflow: MAIN_ONLY, mainConclusion: 'failure' }).run(['--merge', '--wait-main'])
  assert.equal(red.status, 3, red.stdout + red.stderr)
  assert.match(red.stdout, /^merged$/m)
  assert.match(red.stdout, /MAIN NOT PASSING/)
  const green = stubGh({ workflow: MAIN_ONLY }).run(['--merge', '--wait-main'])
  assert.equal(green.status, 0, green.stdout + green.stderr)
  assert.match(green.stdout, /main passed on ffff/)
  const none = stubGh({ mainConclusion: 'failure' })
  const skip = none.run(['--merge', '--wait-main'])
  assert.equal(skip.status, 0, 'no main-only jobs: the PR ran every job, so the gate does not wait')
  assert.doesNotMatch(none.calls(), /run list/)
  assert.match(skip.stdout, /wait-ci\.sh o\/r --commit/)
})

bashIt('gate.sh --merge, run from a folder that is no repository, says where it looked for the merged repo\'s clone', () => {
  const s = stubGh()
  const lost = s.run(['--merge'])
  assert.match(lost.stdout, /clones: cannot find the folder that holds the clones/)
  const empty = tempDir('clones-').replace(/\\/g, '/')
  const looked = s.run(['--merge'], { BATON_CLONES_ROOT: empty })
  assert.match(looked.stdout, /clones: no clone of o\/r under /)
})

bashIt('gate.sh --merge into a branch other than the default closes each open issue the body closes, once; into the default it leaves them to GitHub', () => {
  const body = 'Part of #1\n\nCloses #7\nFixes https://github.com/o/v/issues/9\ncloses #7\nResolves #8\nSee #10'
  const epic = stubGh({ base: 'epic/x', body })
  const r = epic.run(['--merge'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.deepEqual(r.stdout.match(/^closed .*$/gm), ['closed o/r#7', 'closed o/v#9'])
  assert.match(epic.calls(), /issue close 7 -R o\/r -c Done on epic\/x: https:\/\/github.com\/o\/r\/pull\/5/)
  const main = stubGh({ body })
  main.run(['--merge'])
  assert.doesNotMatch(main.calls(), /issue close/)
})

// A clone of o/r with four merged feature branches, each with a worktree: a clean one, one with an untracked file,
// one a commit ahead of what was merged and one a commit behind it. The clean one also holds an ignored node_modules.
function mergedBranches() {
  const gitEnv = {
    ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  }
  const git = (cwd, ...args) => {
    const config = ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main']
    const r = spawnSync('git', [...config, ...args], { cwd, encoding: 'utf8', env: gitEnv })
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const root = realpathSync(tempDir('gw-')).replace(/\\/g, '/')
  mkdirSync(`${root}/remotes/o`, { recursive: true })
  mkdirSync(`${root}/clones`)
  git(`${root}/remotes/o`, 'init', '--bare', '-b', 'main', 'r.git')
  git(`${root}/clones`, 'clone', `${root}/remotes/o/r.git`, 'r')
  const clone = `${root}/clones/r`
  const commit = (dir, name) => {
    writeFileSync(join(dir, name), `${name}\n`)
    git(dir, 'add', name)
    git(dir, 'commit', '-m', name)
  }
  writeFileSync(join(clone, '.gitignore'), 'node_modules/\n')
  git(clone, 'add', '-f', '.gitignore')
  git(clone, 'commit', '-m', 'ignore')
  git(clone, 'push', 'origin', 'main')
  git(clone, 'config', 'status.showUntrackedFiles', 'no')
  const away = realpathSync(tempDir('gw-away-')).replace(/\\/g, '/')
  const wtPath = (n) => `${n === 'outside' ? away : root}/wt/${n}`
  const heads = {}
  for (const n of ['clean', 'untracked', 'ahead', 'behind', 'outside', 'held']) {
    git(clone, 'switch', '-c', `feat/${n}`)
    commit(clone, n)
    if (n === 'behind') commit(clone, 'behind-2')
    git(clone, 'push', 'origin', `feat/${n}`)
    heads[n] = git(clone, 'rev-parse', 'HEAD')
    git(clone, 'switch', 'main')
    git(clone, 'merge', '--no-ff', '-m', `merge ${n}`, `feat/${n}`)
    git(clone, 'worktree', 'add', wtPath(n), `feat/${n}`)
  }
  git(clone, 'push', 'origin', 'main')
  writeFileSync(`${root}/wt/untracked/notes.txt`, 'x')
  commit(`${root}/wt/ahead`, 'more')
  git(`${root}/wt/behind`, 'reset', '--hard', 'HEAD~1')
  mkdirSync(`${root}/wt/clean/node_modules/@s`, { recursive: true })
  writeFileSync(`${root}/wt/clean/node_modules/dep.js`, 'x')
  mkdirSync(`${root}/linked`); writeFileSync(`${root}/linked/target.txt`, 'x')
  const kind = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(`${root}/linked`, `${root}/wt/clean/node_modules/@s/pkg`, kind)
  writeFileSync(`${root}/project.md`, `## clean\nkeep: ${root}/wt/held/data\n`)
  // Temp is the folder that holds the worktrees, so `outside` (in a folder of its own) is neither under the clones
  // nor in Temp.
  const gateRun = (n) => stubGh({ head: heads[n], headRef: `feat/${n}` }).run(['--merge'], {
    BATON_CLONES_ROOT: `${root}/clones`, BATON_PROJECT_CONFIG: `${root}/project.md`,
    TEMP: root, TMP: root, TMPDIR: root,
  })
  return { root, clone, heads, git, wtPath, gateRun }
}

bashIt('gate.sh --merge removes a clean worktree at the merged head and its branch; keeps one with changes', () => {
  const m = mergedBranches()
  const clean = m.gateRun('clean')
  assert.equal(clean.status, 0, clean.stdout + clean.stderr)
  assert.match(clean.stdout, new RegExp(`^worktree removed: ${m.root}/wt/clean \\(feat/clean\\)$`, 'm'))
  assert.match(clean.stdout, /^branch deleted: feat\/clean$/m)
  assert.equal(existsSync(`${m.root}/wt/clean`), false, 'an ignored node_modules is no change; its junction goes')
  assert.equal(existsSync(`${m.root}/linked/target.txt`), true, 'what the junction pointed at is untouched')
  assert.equal(m.git(m.clone, 'branch', '--list', 'feat/clean'), '')
  const behind = m.gateRun('behind')
  assert.match(behind.stdout, /^worktree removed: .*\/wt\/behind \(feat\/behind\)$/m, 'an ancestor of the head goes')
  assert.match(behind.stdout, /^branch deleted: feat\/behind$/m)
  const kept = [
    ['untracked', 'uncommitted or untracked changes'], ['ahead', 'has commits the merged head'],
    ['outside', 'outside the clones folder and Temp'], ['held', 'under keep'],
  ]
  for (const [n, why] of kept) {
    const r = m.gateRun(n)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^worktree kept: .*/wt/${n}: .*${why}`, 'm'))
    assert.match(r.stdout, new RegExp(`^branch kept: feat/${n}, a worktree of it stays$`, 'm'))
    assert.equal(existsSync(m.wtPath(n)), true, `${n} is still there`)
    assert.notEqual(m.git(m.clone, 'branch', '--list', `feat/${n}`), '')
  }
})

bashIt('gate.sh --merge with no worktree still deletes the merged local branch, and never the clone\'s own', () => {
  const m = mergedBranches()
  m.git(m.clone, 'worktree', 'remove', '--force', `${m.root}/wt/clean`)
  assert.match(m.gateRun('clean').stdout, /^branch deleted: feat\/clean$/m)
  const own = stubGh({ head: m.heads.clean, headRef: 'main' })
    .run(['--merge'], { BATON_CLONES_ROOT: `${m.root}/clones` })
  assert.match(own.stdout, /^branch kept: main is the clone's own checked-out branch$/m)
  assert.equal(m.git(m.clone, 'branch', '--show-current'), 'main')
})

bashIt('gate.sh --merge shows a crash of clones.mjs (--pull, --merged) on stderr and still exits 0: it merged', () => {
  const file = `${tempDir('gc-').replace(/\\/g, '/')}/not-a-folder`
  writeFileSync(file, 'x')
  const r = stubGh({ headRef: 'feat/x' }).run(['--merge'], { BATON_CLONES_ROOT: file })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^merged$/m)
  assert.match(r.stderr, /^clones\.mjs --pull: .+$/m)
  assert.match(r.stderr, /^clones\.mjs --merged: .+$/m)
})

bashIt('gate.sh --merge merges with --match-head-commit the head it judged; --head refuses any other, merged or not', () => {
  const head = 'a'.repeat(40)
  const other = 'b'.repeat(40)
  for (const args of [['--merge'], ['--merge', '--head', head]]) {
    const ok = stubGh({ head })
    const r = ok.run(args)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(ok.calls(), new RegExp(`^pr merge 5 -R o/r --merge --match-head-commit ${head}$`, 'm'))
  }
  for (const prState of ['OPEN', 'MERGED']) {
    const moved = stubGh({ head, prState })
    const r = moved.run(['--merge', '--head', other])
    assert.equal(r.status, 1, `${prState}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, new RegExp(`head ${head} is not ${other}`))
    assert.doesNotMatch(moved.calls(), /^pr merge/m)
  }
  assert.equal(stubGh({ head, prState: 'MERGED' }).run(['--merge', '--head', head]).status, 0)
  assert.equal(stubGh({ head }).run(['--head', head.slice(0, 10)]).status, 2, 'a short sha is usage')
  assert.equal(stubGh({ head }).run(['--head']).status, 2)
})
