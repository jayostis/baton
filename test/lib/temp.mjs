// Every folder a test file makes goes under one `baton-tmp-` parent in the OS Temp folder, removed when the file's
// process ends. BATON_TEST_KEEP=1 leaves the parent, for the test that shows a file made one.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let parent
export const tempDir = (prefix) => {
  if (!parent) {
    parent = mkdtempSync(join(tmpdir(), 'baton-tmp-'))
    process.on('exit', () => {
      if (process.env.BATON_TEST_KEEP === '1') return
      try { rmSync(parent, { recursive: true, force: true, maxRetries: 3 }) } catch {}
    })
  }
  return mkdtempSync(join(parent, prefix))
}
