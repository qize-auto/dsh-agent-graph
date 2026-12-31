import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

test('a truncated scan cannot manufacture deletions, replace a good snapshot, or close prior checks', async (t) => {
  const { client, write } = sandbox(t)
  const a = client()
  const cp = await a.enroll()
  const { task_id } = await a.create()
  const b = client('A', { maxFiles: 2 })
  const diff = await b.request('changes', { task_id })
  assert.equal(diff.initial.filter((x) => x.type === 'deleted').length, 0)
  assert.ok(diff.initial.some((x) => x.path === 'd.ts' && x.type === 'unobserved'))
  await assert.rejects(
    b.next(task_id, 'changes', { action: 'record', reason: 'scan limit' }),
    /PARTIAL_INVENTORY/
  )
  const partial = await b.next(task_id, 'checkpoint', { reason: 'partial snapshot' })
  assert.equal(partial.complete, false)
  assert.equal((await b.request('recover', { action: 'preview' })).checkpoint_id, cp.checkpoint_id)
  assert.equal((await b.request('read', { section: 'retirements' })).total, 0)
  write('d.ts', null)
  const current = await a.next(task_id, 'changes', {
    action: 'record',
    reason: 'retirement observed after full scan',
  })
  assert.ok(current.changes.some((x) => x.path === 'd.ts' && x.type === 'deleted'))
})
test('loss of capture budget does not demote original content to an unexplained metadata-only checkpoint', async (t) => {
  const { client } = sandbox(t)
  const a = client()
  const cp = await a.enroll()
  const { task_id } = await a.create()
  const b = client('A', { maxFileBytes: 4 })
  const gate = await b.request('gate', { task_id })
  assert.ok(gate.gaps.some((g) => g.kind === 'size_limit'))
  await assert.rejects(
    b.next(task_id, 'changes', { action: 'record', reason: 'not enough memory' }),
    /PARTIAL_INVENTORY/
  )
  const original = await a.request('recover', { action: 'preview' })
  assert.equal(original.checkpoint_id, cp.checkpoint_id)
  assert.equal(original.entries.total, 4)
})

test('an intentional secret exclusion does not hide newer ordinary content during recovery', async (t) => {
  const { client, write } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create()
  write('a.ts', 'export const a=77')
  write('.env', 'private value')
  const changed = await a.next(task_id, 'changes', {
    action: 'record',
    reason: 'new value with private config',
  })
  const selected = await a.request('recover', { action: 'preview' })
  assert.equal(selected.checkpoint_id, changed.after_checkpoint)
  assert.equal(selected.complete, false)
  assert.ok(selected.excluded.includes('.env'))
  assert.equal(selected.authorized_files_complete, true)
})
