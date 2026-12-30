// merge-set.sh merges pull requests that go in together, and its exit code is the result. A stub `gh` stands in for
// GitHub: what each pull request, run and job holds is in a JSON file it reads and writes, so the real gate.sh runs too.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, chmodSync, readFileSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { tempDir } from './lib/temp.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/merge-set.sh', import.meta.url)).replace(/\\/g, '/')
const BASH = process.env.BATON_TEST_BASH || 'bash'
const haveBash = spawnSync(BASH, ['-c', 'echo ok'], { encoding: 'utf8' }).stdout?.trim() === 'ok'
const bashIt = haveBash ? test : test.skip

const sha = (c) => c.repeat(40)
const [A, B, C, MERGE, OTHER] = ['a', 'b', 'c', 'd', 'e'].map(sha)

// The gh calls merge-set.sh and gate.sh make, answered from state.json and recorded in calls.log.
const STUB = `
const fs = require('node:fs')
const dir = __dirname
const a = process.argv.slice(2)
const line = a.join(' ')
// The call's number, taken with mkdir: reruns run side by side.
let n = 1
for (;;) { try { fs.mkdirSync(dir + '/call-' + n); break } catch { n++ } }
const failed = n === Number(process.env.STUB_FAIL_AT)
fs.appendFileSync(dir + '/calls.log', (failed ? '! ' : '') + line + '\\n')
if (failed) process.exit(1)
const s = JSON.parse(fs.readFileSync(dir + '/state.json', 'utf8'))
const save = () => fs.writeFileSync(dir + '/state.json', JSON.stringify(s))
const repo = a.includes('-R') ? a[a.indexOf('-R') + 1] : null
const pr = s.prs[repo + '#' + a[2]]
const out = (t) => { if (t !== undefined && t !== '') console.log(t) }
if (a[0] === 'pr' && a[1] === 'view') {
  if (line.includes('mergeCommit')) out(s.mergeCommit ?? '${MERGE}')
  else if (s.push && line.includes('mergeStateStatus') && s.push.before === repo + '#' + a[2]) { pr.head = s.push.to; save(); out(pr.head + ' CLEAN main ') }
  else if (line.includes('--json headRefOid -q')) out(pr.head)
  else if (line.includes('mergeStateStatus')) out(pr.head + ' ' + (pr.blocked ? 'BLOCKED' : 'CLEAN') + ' main ')
  else if (line.includes('headRefOid,state')) out(pr.head + ' ' + pr.state)
  else if (line.includes('--json state')) out(pr.state)
} else if (a[0] === 'pr' && a[1] === 'checks') {
  if (line.includes('name,link')) out(pr.link)
  else if (line.includes('.[]|.name')) out('build')
} else if (a[0] === 'pr' && a[1] === 'merge') {
  const match = a.includes('--match-head-commit') ? a[a.indexOf('--match-head-commit') + 1] : null
  if (match !== null && match !== pr.head) { console.error('GraphQL: Head branch was modified'); process.exit(1) }
  pr.state = 'MERGED'; pr.merged = pr.head; save()
}
else if (a[0] === 'repo') out('main')
else if (a[0] === 'release') {
  s.releaseViews = (s.releaseViews || 0) + 1; save()
  const r = s.releases[repo + ' ' + a[2]]
  if (!r || s.releaseViews <= r.after) process.exit(1)
  out(r.asset)
} else if (a[0] === 'run' && a[1] === 'rerun') {
  const run = Object.values(s.runs).find((x) => x.jobs.some((j) => String(j.id) === a[a.indexOf('--job') + 1]))
  run.attempt += 1
  run.jobs.find((j) => String(j.id) === a[a.indexOf('--job') + 1]).conclusion = run.after || 'success'
  save()
} else if (a[0] === 'run' && a[1] === 'view') out(s.log)
else if (a[0] === 'api' && a[1] === 'graphql') {
  const at = 'o/' + /name:"([^"]+)"/.exec(line)[1] + '#' + /number:(\\d+)/.exec(line)[1]
  if (s.push && s.push.after === at) { s.prs[s.push.move ?? at].head = s.push.to; save() }
  out('0')
}
else if (a[0] === 'api') {
  const url = a[1]
  let m
  if ((m = /actions\\/runs\\?head_sha=(\\w+)/.exec(url))) out(Object.entries(s.runs).filter(([, r]) => r.head === m[1]).map(([id]) => id).join('\\n'))
  else if ((m = /actions\\/runs\\/(\\d+)\\/jobs/.exec(url))) {
    const name = /select\\(\\.name=="([^"]+)"\\)/.exec(line)[1]
    out(s.runs[m[1]].jobs.filter((j) => j.name === name).map((j) => j.id + ' ' + j.conclusion).join('\\n'))
  } else if ((m = /actions\\/runs\\/(\\d+)$/.exec(url))) out(s.runs[m[1]].attempt + ' completed')
  else if ((m = /commits\\/(\\w+)$/.exec(url))) out((s.parents || {})[m[1]])
}
`

const CONFIG = '# p\n\nrefresh_job: ready\nrelease_after_merge: `o/lib-*=build-{sha}:lib.tgz, o/other=v1:x`\n'

function setup({ prs, runs = {}, releases = {}, log = '', parents = {}, config = CONFIG, push, mergeCommit } = {}) {
  const dir = tempDir('ms-').replace(/\\/g, '/')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ prs, runs, releases, log, parents, push, mergeCommit }))
  writeFileSync(join(dir, 'stub.cjs'), STUB)
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash\nexec "${process.execPath.replace(/\\/g, '/')}" "${dir}/stub.cjs" "$@"\n`)
  chmodSync(join(dir, 'gh'), 0o755)
  writeFileSync(join(dir, 'calls.log'), '')
  writeFileSync(join(dir, 'project.md'), config)
  const calls = () => readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean)
  const exec = (env, args) => spawnSync(BASH, [script, ...args], {
    cwd: dir, encoding: 'utf8', timeout: 90000,
    env: {
      ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, BATON_EVENTS: '0', BATON_CLONES_ROOT: '',
      BATON_HOME: dir, CLAUDE_CODE_SESSION_ID: '', BATON_PROJECT_CONFIG: `${dir}/project.md`,
      BATON_MACHINE_FILE: `${dir}/none.json`, BATON_MERGE_POLL: '0.1', BATON_MERGE_TRIES: '4', ...env,
    },
  })
  const run = (...args) => exec({}, args)
  const merges = () => calls().filter((c) => c.startsWith('pr merge')).map((c) => `${c.split(' ')[4]}#${c.split(' ')[2]}`)
  const reruns = () => calls().filter((c) => c.startsWith('run rerun')).map((c) => c.split(' ').at(-1))
  const state = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  return { run, exec, calls, merges, reruns, state }
}

const open = (head, extra = {}) => ({ head, state: 'OPEN', ...extra })
const two = () => ({ 'o/lib-a#1': open(A), 'o/app#2': open(B) })
const built = { [`o/lib-a build-${MERGE}`]: { after: 1, asset: 'lib.tgz' } }
const set = [`o/lib-a#1@${A.slice(0, 10)}`, `o/app#2@${B}`]

bashIt('merge-set.sh: refuses when any head is not the reviewed one, before it reruns or merges anything', () => {
  const s = setup({ prs: two(), runs: { 10: { head: A, attempt: 1, jobs: [{ id: 100, name: 'ready', conclusion: 'failure' }] } } })
  const r = s.run(set[0], `o/app#2@${OTHER}`)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, new RegExp(`o/app#2 head ${B} is not the reviewed ${OTHER}`))
  assert.deepEqual([s.merges(), s.reruns()], [[], []])
})

bashIt('merge-set.sh: reruns only the refresh_job that is not green, merges in the order given, waits for the release', () => {
  const s = setup({
    prs: two(),
    releases: built,
    runs: {
      10: { head: A, attempt: 1, jobs: [{ id: 100, name: 'ready', conclusion: 'failure' }, { id: 101, name: 'build', conclusion: 'failure' }] },
      20: { head: B, attempt: 1, jobs: [{ id: 200, name: 'ready', conclusion: 'success' }] },
    },
  })
  const r = s.run(...set)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.deepEqual(s.reruns(), ['100'])
  assert.deepEqual(s.merges(), ['o/lib-a#1', 'o/app#2'])
  const calls = s.calls()
  assert.equal(calls.filter((c) => c.startsWith('release view')).length, 2, 'asked until the asset was there')
  assert.ok(calls.findIndex((c) => c.startsWith('pr merge 2')) > calls.findLastIndex((c) => c.startsWith('release view')))
  assert.match(r.stdout, /SET MERGED/)
})

bashIt('merge-set.sh: stops at the gate\'s first refusal, and at a release that never appears', () => {
  const blocked = setup({ prs: { 'o/app#1': open(A), 'o/app#2': open(B, { blocked: true }), 'o/app#3': open(C) } })
  const r = blocked.run(`o/app#1@${A}`, `o/app#2@${B}`, `o/app#3@${C}`)
  assert.equal(r.status, 1, r.stdout)
  assert.match(r.stderr, /STOP: the gate refused o\/app#2/)
  assert.deepEqual(blocked.merges(), ['o/app#1'])
  const late = setup({ prs: two() })
  const l = late.run(...set)
  assert.equal(l.status, 1, l.stdout)
  assert.match(l.stderr, new RegExp(`STOP: o/lib-a has no lib.tgz in release build-${MERGE}`))
  assert.deepEqual(late.merges(), ['o/lib-a#1'])
})

bashIt('merge-set.sh: with no config keys it reruns nothing and waits for nothing', () => {
  const s = setup({ prs: two(), config: '# nothing\n', runs: { 10: { head: A, attempt: 1, jobs: [{ id: 100, name: 'ready', conclusion: 'failure' }] } } })
  const r = s.run(...set)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.deepEqual(s.reruns(), [])
  assert.equal(s.calls().filter((c) => c.startsWith('release')).length, 0)
  assert.match(r.stdout, /refresh_job none, release_after_merge none/)
})

bashIt('merge-set.sh --combined: reruns the job and merges only when its log names every partner head given', () => {
  const combined = (log, { conclusion = 'success', parents = {} } = {}) => {
    const s = setup({
      prs: { 'o/app#2': open(B, { link: 'https://github.com/o/app/actions/runs/30/job/300' }), 'o/lib-a#1': open(A) },
      releases: built,
      runs: { 30: { head: B, attempt: 1, after: conclusion, jobs: [{ id: 300, name: 'together', conclusion: 'success' }] } },
      log,
      parents,
    })
    return { ...s, r: s.run(set[0], set[1], '--combined', 'o/app#2:together') }
  }
  const good = combined(`together\tcheck\to/lib-a is ${A}`)
  assert.equal(good.r.status, 0, good.r.stdout + good.r.stderr)
  assert.deepEqual(good.reruns(), ['300'])
  assert.deepEqual(good.merges(), ['o/lib-a#1', 'o/app#2'])
  const behind = combined(`together\tcheck\tlib-a is ${C}`, { parents: { [C]: A } })
  assert.equal(behind.r.status, 0, 'tested as a merge commit whose second parent is the head')
  for (const [why, log, opts] of [
    ['another commit', `lib-a is ${OTHER}`],
    ['the head, on another repository\'s line', `lib-a-extras is ${A}\nlib-a is ${OTHER}`],
    ['no commit at all', 'lib-a: checked out main'],
    ['an empty log', ''],
    ['a red job', `lib-a is ${A}`, { conclusion: 'failure' }],
  ]) {
    const bad = combined(log, opts)
    assert.equal(bad.r.status, 1, why)
    assert.match(bad.r.stderr, /STOP:/, why)
    assert.deepEqual(bad.merges(), [], why)
  }
})

bashIt('merge-set.sh: nothing to merge, a spec with no sha or a malformed --combined is usage, exit 2', () => {
  const s = setup({ prs: two() })
  for (const args of [[], ['o/app#2'], ['app#2@' + B], [set[0], '--combined'], [set[0], '--combined', 'o/app#2'], [set[0], '--force']]) {
    assert.equal(s.run(...args).status, 2, args.join(' '))
  }
  assert.deepEqual(s.calls(), [])
})

bashIt('merge-set.sh: a head pushed between the check and the merge is not merged', () => {
  // Before the gate reads the head, and after it has read it: the gate refuses the first, GitHub the second.
  for (const [push, why] of [[{ before: 'o/app#2' }, /head .* is not .*/], [{ after: 'o/app#2' }, /MERGE FAILED/]]) {
    const s = setup({ prs: two(), releases: built, push: { ...push, to: OTHER } })
    const r = s.run(...set)
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stderr, why)
    assert.match(r.stderr, /STOP: the gate refused o\/app#2/)
    assert.equal(s.state().prs['o/app#2'].state, 'OPEN')
  }
})

bashIt('merge-set.sh: a short sha is resolved to the full head once, at the start', () => {
  const prs = () => ({ 'o/app#1': open(B), 'o/app#2': open(A) })
  const short = [`o/app#1@${B.slice(0, 8)}`, `o/app#2@${A.slice(0, 10)}`]
  const s = setup({ prs: prs() })
  assert.equal(s.run(...short).status, 0)
  assert.ok(s.calls().some((c) => c.includes(`--match-head-commit ${A}`)), s.calls().join('\n'))
  // o/app#2 moves, while #1 is at the gate, to a head that starts with the same short sha.
  const near = A.slice(0, 10) + 'f'.repeat(30)
  const moved = setup({ prs: prs(), push: { after: 'o/app#1', move: 'o/app#2', to: near } })
  const r = moved.run(...short)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, new RegExp(`o/app#2 head ${near} is not the reviewed ${A}`))
  assert.equal(moved.state().prs['o/app#2'].state, 'OPEN')
})

// The set of the sweeps: one job to refresh, one release to wait for, and a combined job.
const whole = () => ({
  prs: { 'o/lib-a#1': open(A), 'o/app#2': open(B, { link: 'https://github.com/o/app/actions/runs/30/job/300' }) },
  releases: built,
  runs: {
    20: { head: B, attempt: 1, jobs: [{ id: 200, name: 'ready', conclusion: 'failure' }] },
    30: { head: B, attempt: 1, jobs: [{ id: 300, name: 'together', conclusion: 'success' }] },
  },
  log: `together\tcheck\tlib-a is ${A}`,
})
const wholeArgs = [...set, '--combined', 'o/app#2:together']

bashIt('merge-set.sh: whichever gh call fails, it says STOP or merges the whole set, and claims nothing it did not read', () => {
  const control = setup(whole())
  assert.equal(control.run(...wholeArgs).status, 0)
  const total = control.calls().length
  assert.ok(total > 20, `${total} calls`)
  const wrong = []
  // Every call takes minutes (each is a run of the script): BATON_SWEEP=1 fails each in turn, after a change to
  // merge-set.sh or gate.sh; otherwise five, spread over the run. The tests below hold the reads that once passed.
  const step = process.env.BATON_SWEEP === '1' ? 1 : Math.ceil(total / 5)
  for (let n = 1; n <= total; n += step) {
    const s = setup(whole())
    const r = s.exec({ STUB_FAIL_AT: String(n) }, wholeArgs)
    const calls = s.calls()
    const at = calls.findIndex((c) => c.startsWith('! '))
    const what = `call ${n} (${(calls[at] ?? 'none').slice(0, 90)})`
    const prs = s.state().prs
    const merged = Object.values(prs).filter((p) => p.state === 'MERGED').length
    if (r.status === 0 && merged !== 2) wrong.push(`${what}: exit 0 with ${merged} merged`)
    if (r.status !== 0 && (r.status !== 1 || !/STOP: /.test(r.stderr))) wrong.push(`${what}: exit ${r.status} with no STOP`)
    if (/is not merged/.test(r.stderr)) wrong.push(`${what}: "is not merged", ${merged} merged`)
    if (calls.some((c) => /^release view build- /.test(c))) wrong.push(`${what}: waited for a release of no commit`)
    calls.forEach((c, i) => {
      if (!c.startsWith('run rerun')) return
      const before = calls.slice(0, i).findLast((x) => /^(! )?api repos\/o\/app\/actions\/runs\/\d+ /.test(x))
      if (before?.startsWith('! ')) wrong.push(`${what}: reran after a failed read of the run`)
    })
  }
  assert.deepEqual(wrong, [])
})

bashIt('merge-set.sh: a failed read of the attempt before a rerun stops it; nothing is rerun or merged', () => {
  const control = setup(whole())
  control.run(...wholeArgs)
  const calls = control.calls()
  const n = calls.findIndex((c) => c.startsWith('run rerun')) // calls are numbered from 1: the read before it
  const s = setup(whole())
  const r = s.exec({ STUB_FAIL_AT: String(n) }, wholeArgs)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /cannot read run 30's attempt/)
  assert.deepEqual([s.reruns(), s.merges()], [[], []])
})

bashIt('merge-set.sh: a config that cannot be read is a STOP, before anything is rerun or merged', () => {
  const s = setup(whole())
  const r = s.exec({ BATON_PROJECT_CONFIG: '/no/such/project.md' }, wholeArgs)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /cannot read the project config/)
  assert.match(r.stderr, /STOP: /)
  assert.deepEqual([s.reruns(), s.merges()], [[], []])
})

bashIt('merge-set.sh: an empty merge commit stops at once, without asking for a release', () => {
  const s = setup({ ...whole(), mergeCommit: '' })
  const r = s.run(...set)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /STOP: cannot read o\/lib-a#1's merge commit/)
  assert.equal(s.calls().filter((c) => c.startsWith('release')).length, 0)
})

bashIt('merge-set.sh: a state that cannot be read after a merge is reported as that, not as unmerged', () => {
  const control = setup(whole())
  control.run(...set)
  const calls = control.calls()
  const n = calls.findIndex((c, i) => c.startsWith('pr view 1 ') && c.includes('--json state -q') && i > calls.findIndex((x) => x.startsWith('pr merge'))) + 1
  const s = setup(whole())
  const r = s.exec({ STUB_FAIL_AT: String(n) }, set)
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /STOP: .*o\/lib-a#1.*state could not be read/)
  assert.doesNotMatch(r.stderr, /is not merged/)
})
