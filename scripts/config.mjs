#!/usr/bin/env node
// Prints one `key: value` of the project config, for a shell script: from the config epic-mode.mjs on recorded for this
// session, else from the one the hooks would read. Nothing when neither gives it; exit 1 when one of them cannot be read,
// which is not the same as a key left out.
//
//   node config.mjs <key>

import { readFileSync } from 'node:fs'
import { configValue, projectConfigPath } from './lib/machine.mjs'
import { recorded } from './epic-mode.mjs'

for (const path of [recorded(process.env.CLAUDE_CODE_SESSION_ID).config, projectConfigPath()]) {
  let value = null
  try { value = path && configValue(readFileSync(path, 'utf8'), process.argv[2]) } catch (e) {
    console.error(`config.mjs: cannot read the project config ${path}: ${e.code ?? e.message}`)
    process.exit(1)
  }
  if (value) { console.log(value); break }
}
