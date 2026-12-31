import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sandbox } from './sandbox.mjs'

test('a denied write receives a separate immutable reason without moving the project or exposing request text', async (t) => {
  const { client, state } = sandbox(t)
  const a = client(),
    b = client('B')
  const { project_id } = await a.enroll()
  const { task_id } = await a.create()
  const before = await a.request('resume', { task_id })
  await assert.rejects(
    b.next(task_id, 'task', { op_id: 'denied-operation', action: 'note', text: 'sensitive rejected message' }),
    /NOT_OWNER/
  )
  const after = await a.request('resume', { task_id })
  assert.equal(after.versions.event_seq, before.versions.event_seq)
  assert.equal(after.impact_state.basis_id, before.impact_state.basis_id)
  const checks = await a.request('audit', { action: 'rejections' })
  assert.equal(checks.total, 1)
  assert.equal(checks.items[0].reason_code, 'NOT_OWNER')
  assert.equal(checks.items[0].op_id, 'denied-operation')
  assert.equal(checks.items[0].actor, 'B')
  assert.equal(checks.items[0].project_id, project_id)
  assert.ok(!JSON.stringify(checks).includes('sensitive rejected message'))
  assert.equal((await a.request('audit', { action: 'verify' })).rejections, 1)
  const raw = new DatabaseSync(path.join(state, 'zhibian.sqlite'))
  try {
    assert.throws(() => raw.exec('DELETE FROM rejections'), /immutable/)
  } finally {
    raw.close()
  }
})
test('pure reads, wrong-project requests and inspect-only instances create no governance events', async (t) => {
  const { client } = sandbox(t)
  const a = client()
  await a.enroll()
  await a.request('open')
  await assert.rejects(
    a.act('task', { action: 'create', project_id: 'other', goal: 'incorrect' }),
    /WRONG_PROJECT/
  )
  await assert.rejects(client('reader', { mode: 'inspect' }).create(), /ACCESS_DENIED/)
  await assert.rejects(a.request('read', { section: 'file', path: '../outside.ts' }), /INVALID_PATH/)
  assert.equal((await a.request('audit', { action: 'rejections' })).total, 0)
})
