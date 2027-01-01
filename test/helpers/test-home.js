import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Everything the plugin persists (ledger, saved bash output) goes to a scratch dir, never ~/.dsh.
process.env.COGNITEX_HOME = mkdtempSync(join(tmpdir(), 'cognitex-test-home-'))
export const COGNITEX_TEST_HOME = process.env.COGNITEX_HOME
