// Every folder a test file makes goes under one parent in the OS Temp folder, removed when the file's process ends.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let parent
export const tempDir = (prefix) => {
  if (!parent) {
    parent = mkdtempSync(join(tmpdir(), 'baton-test-'))
    process.on('exit', () => rmSync(parent, { recursive: true, force: true, maxRetries: 3 }))
  }
  return mkdtempSync(join(parent, prefix))
}
