// The dispatch cap: one PreToolUse hook on Agent that counts the running agents from Claude Code's own files
// (<session-dir>/subagents/agent-*.meta.json and the transcripts beside them) and keeps no state of its own. The hook is
// run as the harness runs it (documented stdin, exit code, stderr); verdict() is called directly for the cases.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, utimesSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from './lib/temp.mjs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { limits, runningAgents, freeGb, STALE_AGENT_MS } from '../scripts/lib/machine.mjs'
import { verdict } from '../scripts/dispatch-hook.mjs'
import { inTempSpace } from '../scripts/epic-mode.mjs'
import { tmpdir } from 'node:os'

const script = (name) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url)).replace(/\\/g, '/')
const GB = 2 ** 30
const lim = (o = {}) => limits({ cpuCount: 8, memBytes: 16 * GB, env: {}, ...o })
const desc = (description) => ({ tool_name: 'Agent', tool_use_id: 'tu', tool_input: { description, prompt: 'x', model: 'sonnet' } })
const running = (weight, description, quietMs = 60000) => ({ id: description, description, weight, quietMs })

test('verdict: under the cap passes; at the cap refuses, naming the running agents of that weight only', () => {
  const heavy = [running('heavy', 'builder: w1 s01', 60000), running('heavy', 'fix: w1 s02 words', 120000)]
  assert.equal(verdict(desc('builder: w1 s03'), { epic: true, running: heavy, lim: lim() }).block, false)
  const at = verdict(desc('builder: w1 s03'), { epic: true, running: [...heavy, running('heavy', 'builder: w1 s04', 1000)], lim: lim() })
  assert.equal(at.block, true)
  assert.match(at.reason, /3 heavy agents are running and the cap is 3/)
  assert.match(at.reason, /builder: w1 s01 \(quiet 1 min\); fix: w1 s02 words \(quiet 2 min\); builder: w1 s04/)
  assert.match(at.reason, /Wait for a handback/)
  const light = Array.from({ length: 9 }, (_, i) => running('light', `review-small: w1 s0${i}`))
  assert.equal(verdict(desc('review-small: w1 s09'), { epic: true, running: [...heavy, ...heavy, ...light], lim: lim() }).block, false, 'heavy agents do not count against light')
  assert.equal(verdict(desc('review-small: w1 s09'), { epic: true, running: [...light, running('light', 'walk: w1')], lim: lim() }).block, true)
  assert.equal(verdict(desc('builder: w1 s01'), { epic: true, running: [...light, ...light], lim: lim() }).block, false, 'light agents do not count against heavy')
})

test('verdict: one sharpen agent runs past the caps and takes no place from the others; a second waits like any other', () => {
  const full = [running('heavy', 'builder: 1'), running('heavy', 'builder: 2'), running('heavy', 'builder: 3')]
  assert.equal(verdict(desc('builder: w1 s09'), { epic: true, running: full, lim: lim() }).block, true)
  assert.equal(verdict(desc('sharpen: w1 gate on changed files'), { epic: true, running: full, lim: lim() }).block, false)
  const withSharpen = [...full, running('heavy', 'sharpen: w1 gate')]
  const second = verdict(desc('sharpen: w1 another'), { epic: true, running: withSharpen, lim: lim() })
  assert.equal(second.block, true)
  assert.match(second.reason, /3 heavy agents are running and the cap is 3/)
  assert.equal(verdict(desc('sharpen: w1 another'), { epic: true, running: [full[0], running('heavy', 'sharpen: w1 gate')], lim: lim() }).block, false, 'with room under the cap a second is an ordinary heavy agent')
  assert.equal(verdict(desc('builder: w1 s09'), { epic: true, running: [full[0], full[1], running('heavy', 'sharpen: w1 gate')], lim: lim() }).block, false, 'the sharpening agent does not count against the others')
})

test('verdict: a heavy agent for a step whose heavy agent is still writing is refused; once that one is quiet 15 minutes it passes', () => {
  const live = [running('heavy', 'builder: w1 s01 the step', 4 * 60000)]
  const fix = verdict(desc('fix: w1 s01 ci-red red build'), { epic: true, running: live, lim: lim() })
  assert.equal(fix.block, true)
  assert.match(fix.reason, /builder: w1 s01 the step is still working on w1 s01 \(quiet 4 min\)/)
  assert.match(fix.reason, /SendMessage/)
  assert.match(fix.reason, /15 minutes/)
  assert.equal(verdict(desc('builder: w1 s01 again'), { epic: true, running: [running('heavy', 'builder: w1 s01 the step', 16 * 60000)], lim: lim() }).block, false, 'quiet 16 minutes: taken for dead')
  assert.equal(verdict(desc('fix: w1 s02 words'), { epic: true, running: live, lim: lim() }).block, false, 'another step')
  assert.equal(verdict(desc('review-small: w1 s01'), { epic: true, running: live, lim: lim() }).block, false, 'a reader of the same step')
  assert.equal(verdict(desc('fix: w0 #641 words'), { epic: true, running: [running('heavy', 'fix: w0 #641 test', 60000)], lim: lim() }).block, true, 'a PR number is a step key too')
  assert.equal(verdict(desc('mechanical: wave-wide'), { epic: true, running: [running('heavy', 'mechanical: wave-wide x', 60000)], lim: lim() }).block, false, 'no step key, no match')
})

test('verdict: outside an epic, with BATON_MACHINE=0, or for any tool but Agent, nothing is refused', () => {
  const full = Array.from({ length: 12 }, (_, i) => running('heavy', `builder: ${i}`))
  assert.deepEqual(verdict(desc('builder: x'), { epic: false, running: full, lim: lim() }), { block: false })
  assert.deepEqual(verdict(desc('builder: x'), { epic: true, env: { BATON_MACHINE: '0' }, running: full, lim: lim() }), { block: false })
  assert.deepEqual(verdict({ tool_name: 'Bash', tool_input: {} }, { epic: true, running: full, lim: lim() }), { block: false })
})

// ---- runningAgents, on the files Claude Code writes

function session() {
  const base = tempDir('disp-')
  const dir = join(base, 'sess')
  const subs = join(dir, 'subagents')
  const agent = (id, description, { finished = false, quietMin = 1, toolUseId = `tu-${id}`, transcript = true } = {}) => {
    mkdirSync(subs, { recursive: true })
    writeFileSync(join(subs, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description, toolUseId, ...(finished ? { finished: true } : {}) }))
    if (transcript) writeFileSync(join(subs, `agent-${id}.jsonl`), '{}\n')
    const t = new Date(Date.now() - quietMin * 60000)
    utimesSync(join(subs, `agent-${id}.meta.json`), t, t)
    if (transcript) utimesSync(join(subs, `agent-${id}.jsonl`), t, t)
  }
  const machineFile = join(base, 'baton-machine.json')
  const env = {
    ...process.env, BATON_HOME: base, BATON_EPIC: '1', BATON_MACHINE: '', BATON_PROJECT_CONFIG: '',
    BATON_HEAVY_SLOTS: '2', BATON_HEAVY_AGENTS: '3', BATON_LIGHT_AGENTS: '10', BATON_MACHINE_FILE: machineFile,
    BATON_EVENTS: '0', BATON_DISK_FLOOR_GB: '0',
  }
  const run = (description, e = {}, input = {}) => {
    const r = spawnSync(process.execPath, [script('dispatch-hook.mjs')], {
      input: JSON.stringify({ session_id: 's1', transcript_path: join(base, 'sess.jsonl'), cwd: base, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'new', tool_input: { description, prompt: 'x', model: 'sonnet' }, ...input }),
      encoding: 'utf8', env: { ...env, ...e },
    })
    return { status: r.status, stderr: r.stderr, stdout: r.stdout }
  }
  return { base, dir, subs, agent, run, machineFile }
}

test('runningAgents: not finished and written within 90 minutes; a finished agent and a stale one are not running', () => {
  const s = session()
  s.agent('a1', 'builder: w1 s01', { quietMin: 5 })
  s.agent('a2', 'review-small: w1 s01')
  s.agent('a3', 'builder: w1 s02', { finished: true })
  s.agent('a4', 'builder: w1 s03', { quietMin: STALE_AGENT_MS / 60000 + 1 })
  s.agent('a5', 'fix: w1 s04', { transcript: false })
  const got = runningAgents(s.dir).map((a) => [a.description, a.weight]).sort()
  assert.deepEqual(got, [['builder: w1 s01', 'heavy'], ['fix: w1 s04', 'heavy'], ['review-small: w1 s01', 'light']])
  assert.deepEqual(runningAgents(s.dir, { exceptToolUse: 'tu-a1' }).map((a) => a.id).sort(), ['a2', 'a5'])
  assert.deepEqual(runningAgents(join(s.base, 'nothing')), [])
})

// ---- the hook, as run

test('hook: under the cap passes, at the cap refuses naming the running agents, a handback frees a place', () => {
  const s = session()
  s.agent('a1', 'builder: s1')
  s.agent('a2', 'builder: s2')
  assert.equal(s.run('builder: s3').status, 0, 'two running, cap three')
  s.agent('a3', 'fix: s3 words')
  const refused = s.run('builder: s4')
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /3 heavy agents are running and the cap is 3/)
  assert.match(refused.stderr, /builder: s1.*builder: s2.*fix: s3 words/)
  assert.equal(s.run('review-small: s1').status, 0, 'a reviewer is light')
  s.agent('a1', 'builder: s1', { finished: true })
  assert.equal(s.run('builder: s4').status, 0, 'Claude Code marked a1 finished')
  s.agent('a4', 'builder: s4')
  assert.equal(s.run('builder: s5').status, 2)
})

test('hook: a stale agent does not count, so a resumed session recovers once its 90 quiet minutes are up', () => {
  const s = session()
  for (const n of [1, 2, 3]) s.agent(`a${n}`, `builder: s${n}`, { quietMin: 30 })
  assert.equal(s.run('builder: s4').status, 2, 'killed by a restart 30 minutes ago, no finished: still counted')
  for (const n of [1, 2, 3]) s.agent(`a${n}`, `builder: s${n}`, { quietMin: 91 })
  assert.equal(s.run('builder: s4').status, 0)
})

test('hook: one sharpen agent passes the cap; outside an epic, with BATON_MACHINE=0 or on another tool nothing is refused', () => {
  const s = session()
  for (const n of [1, 2, 3]) s.agent(`a${n}`, `builder: s${n}`)
  assert.equal(s.run('builder: s4').status, 2)
  assert.equal(s.run('sharpen: w1 gate').status, 0)
  s.agent('a4', 'sharpen: w1 gate')
  assert.equal(s.run('sharpen: w1 another').status, 2, 'a second sharpen waits like any other')
  assert.equal(s.run('builder: s4', { BATON_EPIC: '' }).status, 0)
  assert.equal(s.run('builder: s4', { BATON_MACHINE: '0' }).status, 0)
  assert.equal(s.run('builder: s4', {}, { tool_name: 'Bash' }).status, 0)
})

test('hook fails open: no subagents folder, an unparsable meta, no transcript path, or garbage on stdin lets the dispatch through', () => {
  const s = session()
  assert.equal(s.run('builder: s1').status, 0, 'a fresh session has no subagents folder')
  assert.equal(s.run('builder: s1').stderr, '')
  for (const n of [1, 2, 3]) s.agent(`a${n}`, `builder: s${n}`)
  writeFileSync(join(s.subs, 'agent-bad.meta.json'), '{ not json')
  const open = s.run('builder: s4')
  assert.equal(open.status, 0)
  assert.match(open.stderr, /baton dispatch hook: .*dispatch allowed/)
  assert.equal(open.stderr.trim().split('\n').length, 1, 'one line')
  assert.equal(s.run('builder: s4', {}, { transcript_path: undefined }).status, 0)
  assert.equal(spawnSync(process.execPath, [script('dispatch-hook.mjs')], { input: 'garbage', encoding: 'utf8' }).status, 0)
})

test('hook: writes the limits it resolved, from the project config, for heavy.sh to read', () => {
  const s = session()
  const config = join(s.base, 'project.md')
  writeFileSync(config, '## machine\nheavy_slots: 5\nheavy_agents: 7\n')
  s.run('builder: s1', { BATON_PROJECT_CONFIG: config, BATON_HEAVY_SLOTS: '', BATON_HEAVY_AGENTS: '' })
  const f = JSON.parse(readFileSync(s.machineFile, 'utf8'))
  assert.deepEqual([f.heavy_slots, f.heavy_agents, f.light_agents], [5, 7, 10])
  const read = spawnSync(process.execPath, [script('machine.mjs')], { encoding: 'utf8', cwd: s.base, env: { ...process.env, BATON_HOME: s.base, BATON_MACHINE_FILE: s.machineFile, BATON_HEAVY_SLOTS: '', BATON_HEAVY_AGENTS: '', BATON_LIGHT_AGENTS: '', BATON_PROJECT_CONFIG: '' } })
  assert.match(read.stdout, /^5 7 10 \d+\s*$/)
  const env = spawnSync(process.execPath, [script('machine.mjs')], { encoding: 'utf8', cwd: s.base, env: { ...process.env, BATON_HOME: s.base, BATON_MACHINE_FILE: s.machineFile, BATON_HEAVY_SLOTS: '3', BATON_PROJECT_CONFIG: '' } })
  assert.match(env.stdout, /^3 /, 'BATON_HEAVY_SLOTS wins over the file')
  const none = spawnSync(process.execPath, [script('machine.mjs')], { encoding: 'utf8', cwd: s.base, env: { ...process.env, BATON_HOME: s.base, BATON_MACHINE_FILE: join(s.base, 'missing.json'), BATON_HEAVY_SLOTS: '', BATON_PROJECT_CONFIG: '' } })
  assert.match(none.stdout, /^\d+ \d+ 10 \d+\s*$/, 'no file: the machine defaults')
  assert.equal(existsSync(join(s.base, 'sess', 'baton-agents.json')), false, 'no state file of its own')
  assert.deepEqual(readdirSync(s.base).filter((n) => /lock|agents/.test(n)), [])
})

// ---- the disk floor

test('disk floor: a dispatch is refused below disk_floor_gb (default 20), naming the free GB and clean.mjs', () => {
  const dispatch = desc('review-small: w1 s01')
  assert.equal(lim().disk_floor_gb, 20)
  assert.equal(lim({ config: { disk_floor_gb: '35' } }).disk_floor_gb, 35)
  assert.equal(lim({ config: { disk_floor_gb: '35' }, env: { BATON_DISK_FLOOR_GB: '5' } }).disk_floor_gb, 5)
  assert.equal(lim({ config: { disk_floor_gb: '0' } }).disk_floor_gb, 0, '0 turns the floor off')
  assert.equal(lim({ env: { BATON_DISK_FLOOR_GB: '2.5' } }).disk_floor_gb, 2.5, 'decimals')
  for (const bad of ['lots', '-1', '1e3', '2.']) {
    const r = lim({ config: { disk_floor_gb: bad } })
    assert.equal(r.disk_floor_gb, 20, `${bad} falls back to 20`)
    assert.match(r.disk_floor_note, /disk_floor_gb ".*" is negative or not a number: the floor is 20 GB/)
  }
  assert.equal(lim().disk_floor_note, undefined)
  const blocks = (over) => verdict(dispatch, { epic: true, running: [], lim: lim(), ...over }).block
  const low = verdict(dispatch, { epic: true, running: [], lim: lim(), free: 12.34 })
  assert.equal(low.block, true, 'a light agent too')
  assert.match(low.reason, /12\.3 GB free/)
  assert.match(low.reason, /floor of 20 GB/)
  assert.match(low.reason, /scripts\/clean\.mjs" --apply/)
  assert.equal(blocks({ free: 20 }), false, 'at the floor passes')
  assert.equal(blocks({ free: null }), false, 'unreadable free space lets it through')
  assert.equal(blocks({ lim: lim({ config: { disk_floor_gb: '10' } }), free: 12 }), false)
  assert.equal(blocks({ lim: lim({ config: { disk_floor_gb: '0' } }), free: 0 }), false, 'floor 0 is off')
  assert.equal(blocks({ epic: false, free: 1 }), false, 'outside an epic')
  assert.equal(blocks({ env: { BATON_MACHINE: '0' }, free: 1 }), false)
})

test('disk floor, as the hook runs: the config and BATON_DISK_FLOOR_GB set the floor on the real free space', () => {
  const s = session()
  const config = join(s.base, 'project.md')
  const floor = (e = {}) => s.run('builder: s1', { BATON_DISK_FLOOR_GB: '', BATON_PROJECT_CONFIG: config, ...e })
  const set = (gb) => writeFileSync(config, `## machine\ndisk_floor_gb: ${gb}\n`)
  set('99999999')
  const refused = floor()
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /GB free on the drive holding the clones, below the floor of 99999999 GB/)
  assert.equal(floor({ BATON_DISK_FLOOR_GB: '0' }).status, 0, 'the variable beats the config')
  set('0')
  assert.equal(floor().status, 0, '0 is off')
  set('lots')
  const junk = floor()
  assert.match(junk.stderr, /is negative or not a number: the floor is 20 GB/)
  assert.equal(s.run('builder: s1', { BATON_DISK_FLOOR_GB: '99999999', BATON_MACHINE: '0' }).status, 0)
  const real = freeGb(s.base)
  assert.ok(real > 0 && Number.isFinite(real), `a real reading: ${real}`)
  assert.equal(freeGb(join(s.base, 'not', 'there')), real, 'the nearest existing parent, same drive')
})

// ---- epic-mode.mjs: where the run folder may be

const epicMode = (baton, args, env = {}) => spawnSync(process.execPath, [script('epic-mode.mjs'), ...args], {
  encoding: 'utf8', cwd: baton,
  env: { ...process.env, BATON_HOME: baton, CLAUDE_CODE_SESSION_ID: 's1', BATON_PROJECT_CONFIG: '', CLAUDE_PLUGIN_OPTION_PROJECT_CONFIG: '', ...env },
})
const configIn = (dir, text, name = 'project.md') => { const p = join(dir, name); writeFileSync(p, text); return p }

test('inTempSpace: the OS temp folder and any folder named scratchpad, nothing that only looks like one', () => {
  for (const p of [tmpdir(), join(tmpdir(), 'a', 'runs'), '/home/x/scratchpad/runs', '/srv/Scratchpad', 'C:\\Users\\x\\s\\scratchpad\\baton-runs']) assert.equal(inTempSpace(p), true, p)
  process.env.BATON_TEST_TEMP = tmpdir()
  for (const p of ['%BATON_TEST_TEMP%/runs', '$BATON_TEST_TEMP/runs', '${BATON_TEST_TEMP}']) assert.equal(inTempSpace(p), true, `a variable is read, not taken as a folder name: ${p}`)
  delete process.env.BATON_TEST_TEMP
  for (const p of [`${tmpdir()}-kept`, '/srv/scratchpads/runs', '/srv/my-scratchpad', '~/.baton/runs']) assert.equal(inTempSpace(p), false, p)
})

test('epic-mode on: refuses a run_folders inside temp space with exit 1, naming a durable place, and does not turn on', () => {
  const baton = tempDir('em-')
  for (const bad of [join(tmpdir(), 'runs'), '/home/x/scratchpad/baton-runs', '`/home/x/scratchpad/baton-runs`']) {
    const r = epicMode(baton, ['on', configIn(baton, `# p\n\nrun_folders: ${bad}\n`)])
    assert.equal(r.status, 1, `${bad}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, /run_folders .*temp/s)
    assert.match(r.stderr, /~\/\.baton\/runs/)
    assert.match(epicMode(baton, ['status']).stdout, /epic mode off/)
  }
  const named = epicMode(baton, ['on'], { BATON_PROJECT_CONFIG: configIn(baton, `run_folders: ${join(tmpdir(), 'runs')}\n`) })
  assert.equal(named.status, 1, 'with no argument, the config the hooks would read')
  for (const text of ['run_folders: ~/.baton/runs\n', '# nothing about run folders\n', 'run_folders:\n']) {
    assert.equal(epicMode(baton, ['on', configIn(baton, text)]).status, 0, text)
  }
  assert.equal(epicMode(baton, ['on']).status, 0, 'no config at all')
  assert.equal(epicMode(baton, ['on', join(baton, 'missing.md')]).status, 2, 'a named config that cannot be read')
  assert.equal(epicMode(baton, ['off']).status, 0)
})

test('epic-mode on: a relative run_folders is read from the config\'s folder, not from the current one', () => {
  const baton = tempDir('em-')
  const repo = fileURLToPath(new URL('..', import.meta.url))
  const config = configIn(baton, 'run_folders: runs\n')
  const r = spawnSync(process.execPath, [script('epic-mode.mjs'), 'on', config], {
    encoding: 'utf8', cwd: repo, env: { ...process.env, BATON_HOME: baton, CLAUDE_CODE_SESSION_ID: 's1' },
  })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /run_folders .*temp/s)
})

// ---- the epic's own config sets the limits, not the folder a call runs in

test('the config epic-mode on was given sets the limits, for the hook and machine.mjs, from any folder', () => {
  const s = session()
  const epic = configIn(s.base, '## machine\nheavy_slots: 1\nheavy_agents: 1\n\n## clones\nroot: /srv/clones\n', 'epic.md')
  const elsewhere = join(s.base, 'elsewhere')
  mkdirSync(join(elsewhere, '.baton'), { recursive: true })
  writeFileSync(join(elsewhere, '.baton', 'project.md'), '## machine\nheavy_slots: 4\nheavy_agents: 4\nlight_agents: 2\n')
  const unset = { BATON_HEAVY_SLOTS: '', BATON_HEAVY_AGENTS: '', BATON_LIGHT_AGENTS: '' }
  const hook = () => s.run('builder: w1 s02', unset, { cwd: elsewhere })
  const slots = (env = {}) => spawnSync(process.execPath, [script('machine.mjs')], {
    encoding: 'utf8', cwd: elsewhere,
    env: { ...process.env, BATON_HOME: s.base, CLAUDE_CODE_SESSION_ID: 's1', BATON_MACHINE_FILE: s.machineFile, BATON_PROJECT_CONFIG: '', CLAUDE_PLUGIN_OPTION_PROJECT_CONFIG: '', ...unset, ...env },
  }).stdout.split(' ').slice(0, 3).join(' ')
  s.agent('a1', 'builder: w1 s01')
  assert.equal(hook().status, 0, 'nothing recorded: the folder\'s config, cap four')
  assert.equal(slots(), '4 4 2')
  assert.equal(epicMode(s.base, ['on', epic]).status, 0)
  assert.equal(slots(), '1 1 2', 'before any dispatch: the recorded config over the limits file, the folder for what it leaves out')
  const refused = hook()
  assert.equal(refused.status, 2, refused.stderr)
  assert.match(refused.stderr, /cap is 1/)
  const written = JSON.parse(readFileSync(s.machineFile, 'utf8'))
  assert.deepEqual([written.heavy_slots, written.heavy_agents, written.light_agents, written.clones_root], [1, 1, 2, '/srv/clones'])
  assert.equal(slots({ BATON_HEAVY_SLOTS: '3' }).split(' ')[0], '3', 'the environment still wins')
  assert.equal(epicMode(s.base, ['on']).status, 0)
  assert.equal(slots(), '1 1 2', 'on again, with no config to hand, keeps the one recorded')
  writeFileSync(s.machineFile, '{}')
  unlinkSync(epic)
  assert.equal(slots(), '4 4 2', 'a recorded config that is gone falls back')
})

test('epic-mode on records the run folder it is given, the folder of a HANDOFF.md too, and refuses one in temp space', () => {
  const baton = tempDir('em-')
  const config = configIn(baton, 'run_folders: ~/.baton/runs\n')
  const run = () => JSON.parse(readFileSync(join(baton, 'epic', 's1'), 'utf8')).run
  assert.equal(epicMode(baton, ['on', config, '/srv/epics/e1']).status, 0)
  assert.match(run(), /\/srv\/epics\/e1$/)
  assert.equal(epicMode(baton, ['on', config]).status, 0)
  assert.match(run(), /\/srv\/epics\/e1$/, 'on again without it keeps it')
  assert.equal(epicMode(baton, ['on', config, '/srv/epics/e2/HANDOFF.md']).status, 0)
  assert.match(run(), /\/srv\/epics\/e2$/)
  const r = epicMode(baton, ['on', config, join(tmpdir(), 'runs', 'e3')])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /run folder .*temp.*~\/\.baton\/runs/s)
  assert.match(run(), /\/srv\/epics\/e2$/, 'a refused call changes nothing')
})
