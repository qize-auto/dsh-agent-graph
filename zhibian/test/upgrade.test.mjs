import fs from 'node:fs'
import test from 'node:test'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'
import { digest } from '../common.mjs'
import { saveBackup, useBackup } from '../vault.mjs'

test('older database can be read and forked, never implicitly upgraded or mutated', async (t) => {
  const { dir, state, client } = sandbox(t)
  const a = client('old')
  await a.enroll()
  const { task_id } = await a.create({ criteria: ['recheck permissions'] })
  a.close()
  const file = path.join(state, 'zhibian.sqlite')
  const db = new DatabaseSync(file)
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2)
    db.exec('PRAGMA user_version=1; PRAGMA journal_mode=DELETE')
  } finally {
    db.close()
  }
  const before = digest(fs.readFileSync(file))
  const b = client('current')
  const old = await b.request('open')
  assert.equal(old.capabilities.schema, 1)
  assert.equal(old.capabilities.state_write, false)
  await assert.rejects(b.create(), /UPGRADE_REQUIRED/)
  assert.equal((await b.request('resume', { task_id })).readiness.continuation, 'inspect')
  b.close()
  const archive = path.join(dir, 'backup')
  const saved = await saveBackup({ state, out: archive })
  const opts = { archive, manifest: saved.manifest }
  const root = path.join(dir, 'newroot'),
    next = path.join(dir, 'next')
  assert.ok(useBackup('extract', { ...opts, restore: root }).verified)
  const newWork = useBackup('fork', { ...opts, root, state: next })
  assert.ok(newWork.committed)
  const c = client('new', { root, state: next })
  const q = await c.api.call('open')
  assert.equal(q.capabilities.schema, 2)
  assert.equal(q.capabilities.state_write, true)
  assert.equal(q.tasks[0].owner, null)
  assert.equal(digest(fs.readFileSync(file)), before)
})
test('unknown format cannot be opened for writing or implicitly downgraded', async (t) => {
  const { state, client } = sandbox(t)
  const a = client()
  await a.enroll()
  a.close()
  const file = path.join(state, 'zhibian.sqlite')
  const db = new DatabaseSync(file)
  db.exec('PRAGMA user_version=999; PRAGMA journal_mode=DELETE')
  db.close()
  const before = digest(fs.readFileSync(file))
  await assert.rejects(client('user').request('open'), /UNSUPPORTED_SCHEMA/)
  assert.equal(digest(fs.readFileSync(file)), before)
})
