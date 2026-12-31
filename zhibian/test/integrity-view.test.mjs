import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sandbox } from './sandbox.mjs'
test('a damaged recovery object after cached resume prevents a green resume or omissions view', async (t) => {
  const { client, state } = sandbox(t)
  const a = client()
  const { checkpoint_id } = await a.enroll()
  const { task_id } = await a.create({ criteria: ['checked'] })
  await a.next(task_id, 'evidence', {
    action: 'pass',
    paths: ['@task'],
    requirement: 'checked',
    detail: 'current input checked',
  })
  const old = await a.request('resume', { task_id })
  assert.equal(old.readiness.gate, 'pass')
  const cp = await a.request('recover', { checkpoint_id })
  const db = new DatabaseSync(path.join(state, 'zhibian.sqlite'))
  try {
    db.prepare("UPDATE objects SET bytes=x'00' WHERE hash=?").run(cp.entries.items[0].hash)
  } finally {
    db.close()
  }
  const p = await a.request('resume', { task_id })
  assert.equal(p.readiness.gate, 'block')
  assert.ok(p.readiness.risks.includes('INTEGRITY'))
  assert.ok((await a.request('omissions', { task_id })).reasons.includes('INTEGRITY'))
  await assert.rejects(a.next(task_id, 'task', { action: 'complete' }), /BLOCK|INTEGRITY/)
})
