import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'
import { saveBackup, useBackup } from '../vault.mjs'
import { createKey, replicate, replicaStatus, receive } from '../replica.mjs'

async function shared(t) {
  const box = sandbox(t)
  const { dir, write, state, client } = box
  const secret = 'private demonstration of the retained payload'
  write('sample.dat', Buffer.concat([Buffer.from(secret), randomBytes(150000)]))
  const a = client()
  await a.enroll()
  const { task_id } = await a.create({ goal: 'continue after local device failure' })
  const settings = { key: path.join(dir, 'offline.key'), replica: path.join(dir, 'external-media') }
  createKey(settings.key)
  const backup = async (name) => {
    const archive = path.join(dir, name)
    const receipt = await saveBackup({ state, out: archive })
    return { ...settings, manifest: receipt.manifest, archive }
  }
  const first = await backup('first')
  return { ...box, a, task_id, settings, secret, first, backup }
}
test('out of order chunks, interruption, resumption and duplicate requests retain only the last verified prefix', async (t) => {
  const { first, settings, dir, secret, root, state, a, task_id, backup } = await shared(t)
  const x = replicate({ ...first, maxChunks: 1, reverse: true })
  assert.ok(x.remaining > 0)
  assert.equal(replicaStatus(settings).verified_through, 0)
  assert.throws(
    () => receive({ ...settings, manifest: first.manifest, out: path.join(dir, 'partial') }),
    /INCOMPLETE/
  )
  const complete = replicate(first)
  assert.equal(complete.remaining, 0)
  assert.equal(complete.verified_through, 2)
  assert.equal(replicate(first).written, 0)
  assert.ok(!fs.readFileSync(path.join(settings.replica, 'replica.sqlite')).includes(secret))
  await a.next(task_id, 'task', { action: 'note', text: 'new work before transfer' })
  const second = await backup('second')
  const next = replicate({ ...second, maxChunks: 1 })
  assert.equal(next.verified_through, 2)
  assert.equal(replicaStatus(settings).latest_announced, 3)
  assert.equal(replicate(second).verified_through, 3)
  assert.equal(replicate(first).verified_through, 3)
  a.close()
  fs.renameSync(root, path.join(dir, 'offline-project'))
  fs.renameSync(state, path.join(dir, 'offline-ledger'))
  fs.renameSync(second.archive, path.join(dir, 'offline-backup'))
  const copy = path.join(dir, 'offline-recovered')
  const recovered = receive({ ...settings, manifest: second.manifest, out: copy })
  assert.equal(recovered.events, 3)
  assert.equal(recovered.manifest, second.manifest)
  assert.equal(useBackup('verify', { archive: copy, manifest: second.manifest }).valid, true)
})
test('wrong key and damaged chunk cannot produce an accepted watermark, previous backups remain usable', async (t) => {
  const { first, settings, dir, a, task_id, backup } = await shared(t)
  replicate(first)
  await a.next(task_id, 'task', { action: 'decision', text: 'use v3' })
  const second = await backup('second')
  replicate(second)
  const wrong = path.join(dir, 'other.key')
  createKey(wrong)
  assert.throws(() => replicaStatus({ ...settings, key: wrong }), /UNLOCK_FAILED/)
  const file = path.join(settings.replica, 'replica.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.prepare("UPDATE parts SET body=x'0102' WHERE snapshot=? AND ordinal=0").run(second.manifest)
  } finally {
    db.close()
  }
  const status = replicaStatus(settings)
  assert.equal(status.verified_through, 2)
  assert.ok(status.damaged.includes(second.manifest))
  const out = path.join(dir, 'broken')
  assert.throws(() => receive({ ...settings, manifest: second.manifest, out }), /INTEGRITY|UNLOCK_FAILED/)
  assert.equal(fs.existsSync(out), false)
  assert.equal(receive({ ...settings, manifest: first.manifest, out }).events, 2)
})
test('independent backup lines may not share a replica and private material stays outside it', async (t) => {
  const one = await shared(t),
    two = await shared(t)
  replicate(one.first)
  assert.throws(() => replicate({ ...two.first, ...one.settings }), /WRONG_PROJECT/)
  assert.throws(() => replicate({ ...one.first, replica: one.first.archive }), /OUT_OF_SCOPE/)
  assert.throws(() => createKey(one.settings.key), /EXISTS|EEXIST/)
})

test('repair adds a verified alternative and keeps damaged material unchanged for inspection', async (t) => {
  const { first, settings, dir } = await shared(t)
  replicate(first)
  const file = path.join(settings.replica, 'replica.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.prepare("UPDATE parts SET body=x'0102' WHERE snapshot=? AND ordinal=0").run(first.manifest)
  } finally {
    db.close()
  }
  assert.equal(replicaStatus(settings).verified_through, 0)
  assert.throws(() => replicate(first), /INTEGRITY|UNLOCK_FAILED/)
  const recovery = replicate({ ...first, repair: true })
  assert.equal(recovery.repaired, 1)
  assert.equal(recovery.verified_through, 2)
  const read = new DatabaseSync(file, { readOnly: true })
  try {
    const old = read.prepare('SELECT body FROM parts WHERE snapshot=? AND ordinal=0').get(first.manifest)
    assert.ok(Buffer.from(old.body).equals(Buffer.from([1, 2])))
  } finally {
    read.close()
  }
  assert.equal(replicate(first).written, 0)
  assert.equal(receive({ ...settings, out: path.join(dir, 'repaired'), manifest: first.manifest }).valid, true)
})
