#!/usr/bin/env node
// Prints the machine's limits as `heavy_slots heavy_agents light_agents cpus` on one line (what heavy.sh reads), or
// `--json`. The slot count comes from BATON_HEAVY_SLOTS, else from the config epic-mode.mjs on recorded for this
// session, else from the limits file the dispatch hook writes from the project config (scripts/lib/machine.mjs), else
// from this machine's cpus and memory.

import { basename } from 'node:path'
import { readFileSync } from 'node:fs'
import { limits, readMachineSection, readLimitsFile, machineSection } from './lib/machine.mjs'
import { recorded } from './epic-mode.mjs'

if (process.argv[1] && basename(process.argv[1]) === 'machine.mjs') {
  let own = {}
  try { own = machineSection(readFileSync(recorded(process.env.CLAUDE_CODE_SESSION_ID).config, 'utf8')) } catch {}
  const l = limits({ config: { ...readMachineSection(), ...readLimitsFile(), ...own } })
  console.log(process.argv.includes('--json') ? JSON.stringify(l) : `${l.heavy_slots} ${l.heavy_agents} ${l.light_agents} ${l.cpus}`)
}
