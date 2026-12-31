import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scan } from '../snapshot.mjs'

test('unknown files, hidden CI and dist are visible; do not keep secret and database bytes', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'z-scope-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const d of ['dist', '.github', '.github/workflows']) mkdirSync(path.join(dir, d))
  const save = (p, v) => writeFileSync(path.join(dir, p), v)
  save('start.bat', 'run.py')
  save('dist/app.js', 'output')
  save('.github/workflows/run.yml', 'test: unit')
  save('a.json.gz', Buffer.from([1, 3, 0]))
  save('keep.db', 'private-db-value')
  save('.env.dev', 'private-token-value')
  save('secret-lite.txt', 'api_key=0123456789ABCDEF')
  const snap = scan(dir, { capture: true })
  assert.equal(snap.files.length, 7)
  assert.ok(snap.files.find((f) => f.rel === 'a.json.gz').hash)
  assert.equal(snap.files.find((f) => f.rel === 'dist/app.js').scope, 'artifact')
  assert.equal(snap.files.filter((f) => f.scope === 'restricted').length, 3)
  assert.equal(snap.files.filter((f) => f.scope === 'restricted' && f.bytes).length, 0)
  save('start.bat', 'init20')
  assert.notEqual(scan(dir).snapshot_id, snap.snapshot_id)
  assert.ok(scan(dir, { maxFiles: 2 }).gaps.length)
})
