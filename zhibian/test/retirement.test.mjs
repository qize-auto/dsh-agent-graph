import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

test('former feature names remain searchable; mixed changes retain per-object retirement and recovery details', async (t) => {
  const { client, write } = sandbox(t)
  const a = client()
  const { project_id } = await a.enroll()
  const { task_id } = await a.create({ paths: ['a.ts', 'd.ts'] })
  const feature_id = 'legacy.lookup'
  const next = (tool, args) => a.next(task_id, tool, args)
  const record = (feature_name, change_type, reason) =>
    next('changes', { action: 'record', feature_id, feature_name, change_type, reason })
  write('a.ts', 'export const a=10')
  const x = await record('查找客户', 'modify', 'first')
  write('a.ts', 'export const a=11')
  write('d.ts', null)
  const y = await record('检索联系人', 'rename', 'drop unused implementation')
  const query = await a.request('audit', { action: 'lookup', query: '查找客户' })
  assert.equal(query.features.length, 1)
  assert.equal(query.features[0].display_name, '检索联系人')
  assert.deepEqual((await a.request('audit', { action: 'lookup', query: 'nonexistent' })).features, [])
  const get = async () => (await a.request('read', { section: 'retirements', path: 'd.ts' })).items[0]
  const retired = await get()
  assert.equal(retired.feature_id, feature_id)
  assert.equal(retired.project_id, project_id)
  assert.equal(retired.status, 'pending')
  assert.equal(retired.before_checkpoint, x.after_checkpoint)
  assert.equal(retired.delta, y.delta)
  const confirm = (retirement) =>
    next('evidence', {
      action: 'pass',
      requirement: 'confirm_removal',
      paths: ['d.ts'],
      detail: 'no consumers remain',
      retirement,
    })
  const details = {
    reason: 'replaced',
    consumer_check: 'all callers migrated',
    data: 'no customer data removed',
    replacement: 'a.ts',
    restore_conditions: 'rebuild old version',
  }
  await assert.rejects(confirm({ ...details, last_good: 'unrelated-version' }), /WRONG_BASELINE/)
  const verified = await confirm({ ...details, last_good: retired.last_good })
  const latest = await get()
  assert.equal(latest.status, 'reviewed')
  assert.equal(latest.confirmation, verified.evidence_id)
  assert.equal(latest.retirement.data, details.data)
  const trace = await a.request('audit', { action: 'trace', feature_id })
  assert.ok(trace.records.some((e) => e.retirement?.residual_data === details.data))
  await next('evidence', { action: 'revoke', evidence_id: verified.evidence_id, detail: 'new information' })
  assert.equal((await get()).status, 'reopened')
})
test('deleting a required export leaves a contract blocker despite manual evidence', async (t) => {
  const { client, write } = sandbox(t, { 'a.ts': 'export const n=1', 'consumer.ts': "import {n} from './a'" })
  const a = client()
  await a.enroll()
  const { task_id } = await a.create({ goal: 'retire module' })
  write('a.ts', null)
  const x = await a.next(task_id, 'changes', { action: 'record', reason: 'retired', feature_id: 'module' })
  const q = await a.request('read', { section: 'retirements' })
  assert.equal(q.items[0].delta, x.delta)
  assert.ok(q.items[0].consumers.includes('consumer.ts'))
  assert.ok((await a.request('gate', { task_id })).reasons.includes('BROKEN_CONTRACT'))
})
