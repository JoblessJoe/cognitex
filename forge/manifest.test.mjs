import test from 'node:test'
import assert from 'node:assert/strict'
import { validateManifest } from './manifest.mjs'
const ok = { id: 'c1', parent: null, seam: 'hook', hypothesis: 'x', fix_tasks: ['a'], regression_risk: [], lines_changed: 12 }
test('valid manifest', () => assert.deepEqual(validateManifest(ok), []))
test('each missing field is reported', () => {
  assert.equal(validateManifest({}).length, 7)
  assert.match(validateManifest({ ...ok, seam: 'magic' })[0], /seam/)
  assert.match(validateManifest({ ...ok, parent: undefined })[0], /parent/)
  assert.match(validateManifest({ ...ok, lines_changed: -1 })[0], /lines_changed/)
})
