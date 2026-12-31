import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createService } from '../service.mjs'
test('explicit root, sibling state, protected view and path validation', async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'z-isolate-'))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  const root = path.join(d, 'project')
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, 'README.md'), '# Example')
  assert.throws(() => createService({ root, state: path.join(root, 'state') }), /OUT_OF_SCOPE/)
  const service = createService({ root, state: path.join(d, 'state'), mode: 'inspect' })
  await assert.rejects(service.call('open', { mode: 'enroll', op_id: 'obs' }), /ACCESS_DENIED/)
  await assert.rejects(service.call('read', { section: 'file', path: '../other' }), /INVALID_PATH/)
  service.close()
})
