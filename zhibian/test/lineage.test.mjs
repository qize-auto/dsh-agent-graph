import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { saveBackup, useBackup } from '../vault.mjs'

async function recovery(t, earlier = false) {
  const box = sandbox(t)
  const { dir, client, write, state } = box
  write('.env', 'values stay private')
  const a = client('A')
  const { checkpoint_id } = await a.enroll()
  const { task_id } = await a.create({ goal: 'keep working', criteria: ['verify'] })
  write('d.ts', 'export const d=8')
  if (earlier) write('new.ts', 'export const addition=true')
  const event = await a.next(task_id, 'changes', { action: 'record', reason: 'source change' })
  const before = await a.request('gate', { task_id })
  const archive = path.join(dir, 'backup')
  const snapshot = await saveBackup({ state, out: archive })
  a.close()
  const params = {
    archive,
    manifest: snapshot.manifest,
    checkpoint: earlier ? checkpoint_id : event.after_checkpoint,
  }
  const root = path.join(dir, 'recovered')
  const target = path.join(dir, 'archive-state')
  useBackup('extract', { ...params, restore: root })
  const result = useBackup('fork', { ...params, root, state: target })
  const restored = client('replacement', { root, state: target })
  const get = (name, input) => restored.api.call(name, input)
  return { ...box, root, result, task_id, before, checkpoint_id, event, get }
}
test('intentional exclusions remain explicit and do not create ghost deletion obligations on fork', async (t) => {
  const { task_id, get, before, result } = await recovery(t)
  const p = await get('resume', { task_id })
  assert.deepEqual(
    (await get('gate', { task_id })).required.map((x) => x.object).sort(),
    before.required.map((x) => x.object).sort()
  )
  assert.ok(p.recovery.excluded.includes('.env'))
  assert.equal(p.versions.checkpoint_id, result.checkpoint_id)
  assert.ok(!p.changes.some((x) => x.target === '.env' && x.layer === 'deleted'))
  assert.equal((await get('changes', { compare: 'initial' })).initial.length, 0)
})
test('new project identity may query only explicitly inherited historical checkpoints', async (t) => {
  const { get, checkpoint_id, event } = await recovery(t)
  const old = await get('recover', { action: 'preview', checkpoint_id })
  const newer = await get('recover', { action: 'preview', checkpoint_id: event.after_checkpoint })
  assert.notEqual(
    old.entries.items.find((x) => x.path === 'd.ts').hash,
    newer.entries.items.find((x) => x.path === 'd.ts').hash
  )
  assert.equal(old.inherited, true)
  assert.equal((await get('audit', { action: 'verify' })).valid, true)
})
test('older recovery point yields an explicit paused review task for actual historical differences', async (t) => {
  const { get, result } = await recovery(t, true)
  assert.ok(result.reconciliation_task)
  const q = await get('gate', { task_id: result.reconciliation_task })
  assert.equal(q.task.status, 'paused')
  const missing = q.required.find((r) => r.object === 'new.ts')
  assert.equal(missing.claim, 'inspect_recovery')
  assert.ok(!q.required.some((r) => r.object === '.env'))
  assert.ok(q.required.every((r) => r.task === result.reconciliation_task))
  assert.ok((await get('resume', {})).selection_required)
})

test('previous unresolved inspection of a file not present yet is explicitly reclassified and remains actionable', async (t) => {
  const { task_id, get, result } = await recovery(t, true)
  const initial = await get('gate', { task_id })
  const missing = initial.required.filter((x) => x.object === 'new.ts')
  assert.deepEqual(
    missing.map((x) => x.claim),
    ['inspect_recovery']
  )
  const auth = await get('claim', {
    action: 'acquire',
    op_id: 'acquire',
    project_id: result.project_id,
    task_id,
    task_rev: initial.task.task_rev,
  })
  const current = await get('gate', { task_id })
  const arg = {
    project_id: result.project_id,
    task_id,
    task_rev: auth.task_rev,
    lease_epoch: auth.lease_epoch,
    basis: current.basis_id,
    action: 'pass',
    paths: ['new.ts'],
    requirement: 'inspect_recovery',
    detail: 'created after recovery point',
  }
  await assert.rejects(get('evidence', { ...arg, op_id: 'wrong', checkpoint_id: 'other' }), /WRONG_BASELINE/)
  await get('evidence', { ...arg, op_id: 'accepted', checkpoint_id: result.origin.checkpoint_id })
  assert.ok(!(await get('gate', { task_id })).required.some((x) => x.object === 'new.ts'))
  assert.ok(
    (await get('gate', { task_id: result.reconciliation_task })).required.some((x) => x.object === 'new.ts')
  )
})

test('an existing unconfirmed change to an excluded file keeps its cause without inventing a new deletion', async (t) => {
  const { client, dir, state, write } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create()
  write('.env', 'redacted')
  const x = await a.next(task_id, 'changes', { action: 'record', reason: 'private material was added' })
  const archive = path.join(dir, 'archive')
  const { manifest } = await saveBackup({ state, out: archive })
  const root = path.join(dir, 'copy'),
    next = path.join(dir, 'new')
  useBackup('extract', { archive, manifest, restore: root })
  useBackup('fork', { archive, manifest, root, state: next })
  const b = client('new', { root, state: next })
  const g = await b.api.call('gate', { task_id })
  const pending = g.required.filter((row) => row.object === '.env')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].claim, 'inspect_recovery')
  assert.ok(pending[0].remaining.some((c) => c.change === x.delta))
})
