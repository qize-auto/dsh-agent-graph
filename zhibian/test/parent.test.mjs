import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

test('a parent waits for descendants, a newly reopened child invalidates the prior parent decision', async (t) => {
  const { client } = sandbox(t)
  const a = client()
  await a.enroll()
  const parent = (await a.create({ goal: 'deliver', criteria: ['all parts'] })).task_id
  const child = (await a.create({ goal: 'compute fee', criteria: ['fee'], parent_task_id: parent })).task_id
  const leaf = (await a.create({ goal: 'round', criteria: ['round'], parent_task_id: child })).task_id
  const confirm = (task_id, criterion) =>
    a.next(task_id, 'evidence', { action: 'pass', paths: ['@task'], requirement: criterion, detail: 'checked' })
  const complete = (task_id) => a.next(task_id, 'task', { action: 'complete' })
  const gate = (task_id) => a.request('gate', { task_id })
  await confirm(parent, 'all parts')
  const g = await gate(parent)
  assert.ok(g.reasons.includes('OPEN_SUBTASK'))
  assert.deepEqual(g.open_subtasks.sort(), [child, leaf].sort())
  await assert.rejects(complete(parent), /BLOCK/)
  await confirm(leaf, 'round')
  await complete(leaf)
  await confirm(child, 'fee')
  await complete(child)
  await complete(parent)
  await assert.rejects(a.create({ parent_task_id: parent }), /NOT_READY/)
  await a.next(leaf, 'claim', { action: 'reopen', reason: 'new failure' })
  const current = await gate(parent)
  assert.equal(current.status, 'block')
  assert.notEqual(current.task.status, 'done')
  assert.ok(current.required.some((o) => o.object === '@task' && o.claim === 'all parts'))
})
test('a cancellation retains unresolved work, reopening requires scope, owner and reason', async (t) => {
  const { client } = sandbox(t)
  const a = client('A'),
    b = client('B')
  await a.enroll()
  const { task_id } = await a.create({ criteria: ['required'], paths: ['a.ts'] })
  await a.next(task_id, 'task', { action: 'cancel', reason: 'wait for source' })
  assert.ok((await a.request('gate')).required.some((x) => x.claim === 'required'))
  await assert.rejects(b.next(task_id, 'claim', { action: 'reopen', reason: 'take over' }), /ACCESS_DENIED/)
  await assert.rejects(a.next(task_id, 'claim', { action: 'reopen' }), /INVALID_INPUT/)
  await a.next(task_id, 'claim', { action: 'reopen', reason: 'ready now' })
  const gate = await a.request('gate', { task_id })
  assert.equal(gate.task.status, 'active')
  assert.equal(gate.status, 'block')
})
test('coverage alone does not confer completion without acceptance, current authority and explicit acknowledgment', async (t) => {
  const { client } = sandbox(t)
  const a = client()
  await a.enroll()
  const first = await a.create()
  assert.equal((await a.request('gate', { task_id: first.task_id })).completion_allowed, false)
  const { task_id } = await a.create({ criteria: ['test'], constraints: ['read first'] })
  await a.next(task_id, 'evidence', { action: 'pass', paths: ['@task'], requirement: 'test', detail: 'ok' })
  assert.equal((await a.request('gate', { task_id })).completion_allowed, false)
  const view = await a.request('resume', { task_id })
  await a.next(task_id, 'task', { action: 'ack', ack: view.readiness.must_read })
  assert.equal((await a.request('gate', { task_id })).completion_allowed, true)
})
