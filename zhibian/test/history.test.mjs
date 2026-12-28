import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import Ajv from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import { sandbox } from './sandbox.mjs'

const ajv = new Ajv({ strict: false, allErrors: true })
formats(ajv)
const check = ajv.compile(JSON.parse(fs.readFileSync(new URL('../contracts/event-v1.json', import.meta.url))))
async function context(t) {
  const box = sandbox(t)
  const a = box.client()
  await a.enroll()
  const { task_id } = await a.create({ paths: ['d.ts'], goal: 'retire old refund endpoint' })
  const next = (tool, fields) => a.next(task_id, tool, fields)
  return { ...box, a, next, task_id }
}
test('observed removal keeps original bytes, audit correction never rewrites original, query as-of', async (t) => {
  const { a, next, write, task_id } = await context(t)
  write('d.ts', null)
  const r = await next('changes', {
    action: 'record',
    reason: 'replace old API',
    feature_id: 'api.refund',
    feature_name: 'Refund',
    change_type: 'delete',
  })
  const at = async (seq) => a.request('audit', { action: 'trace', feature_id: 'api.refund', through: seq })
  const v = await at(r.event_seq)
  assert.equal(v.records.length, 1)
  const entry = v.records[0]
  assert.ok(check(entry), JSON.stringify(check.errors))
  assert.equal(entry.who.principal, 'A')
  assert.equal(entry.change_type, 'delete')
  assert.ok(entry.retirement.last_good_ref)
  assert.equal(entry.retirement.approved_by, 'unknown')
  assert.equal(entry.objects[0].action, 'delete')
  assert.equal(entry.security.assessment, 'not_checked')
  assert.equal(entry.record_kind, 'imported')
  const cp = await a.request('recover', { action: 'preview', checkpoint_id: r.before_checkpoint })
  assert.equal(cp.entries.items.find((x) => x.path === 'd.ts').hash, entry.objects[0].before_ref)
  const original = await a.request('history', { lookup_op: r.op_id })
  const amendment = await a.act('audit', {
    action: 'correct',
    task_id,
    lookup_op: r.op_id,
    text: 'replacement will be API v2',
    reason: 'corrected replacement name',
  })
  const now = await at(amendment.event_seq)
  assert.equal(now.records.length, 2)
  assert.ok(check(now.records[1]), JSON.stringify(check.errors))
  assert.ok(now.records[1].supersedes.includes(entry.event_id))
  assert.deepEqual(now.records[0], entry)
  assert.deepEqual((await at(r.event_seq)).records, [entry])
  assert.deepEqual(await a.request('history', { lookup_op: r.op_id }), original)
  assert.equal((await a.request('audit', { action: 'verify' })).valid, true)
})
test('functional and security findings need evidence bound to the right artifact and environment', async (t) => {
  const { a, next, write, task_id } = await context(t)
  const risk = await next('risk', {
    action: 'record',
    title: 'screen shows last result after empty response',
    category: 'security',
    severity: 'high',
    scope: 'd.ts',
    owner: 'A',
    environment: 'desktop',
    reason: 'cache not cleared',
    next: 'reproduce in isolated fixture',
  })
  const risk_id = risk.risk_id
  const update = async (action, fields = {}) => {
    const list = await a.request('risk', { task_id })
    return next('risk', { action, risk_id, risk_rev: list.items[0].rev, reason: 'test', ...fields })
  }
  assert.ok((await a.request('gate', { task_id })).reasons.includes('OPEN_RISK'))
  await update('assess', { impact_status: 'affected' })
  await update('treat', { treatment: 'mitigated' })
  await assert.rejects(update('retest', { evidence_ids: [] }), /MISSING_EVIDENCE/)
  write('d.ts', 'export const d=0')
  await next('changes', { action: 'record', reason: 'remove cache' })
  const wrong = await next('evidence', {
    action: 'pass',
    paths: ['d.ts'],
    method: 'check',
    environment: 'browser',
    detail: 'browser reload',
  })
  await assert.rejects(update('retest', { evidence_ids: [wrong.evidence_id] }), /RETEST_SCOPE/)
  await next('evidence', { action: 'revoke', evidence_id: wrong.evidence_id, detail: 'wrong scope' })
  const right = await next('evidence', {
    action: 'pass',
    paths: ['d.ts'],
    method: 'check',
    environment: 'desktop',
    detail: 'desktop reload',
  })
  await update('retest', { evidence_ids: [right.evidence_id] })
  const rows = (await a.request('risk', { task_id })).items
  assert.equal(rows[0].status, 'verified')
  assert.notEqual(rows[0].observed_snapshot, rows[0].verified_snapshot)
  assert.ok(!(await a.request('gate', { task_id })).reasons.includes('OPEN_RISK'))
  await next('evidence', { action: 'revoke', evidence_id: right.evidence_id, detail: 'wrong instance' })
  assert.ok((await a.request('gate', { task_id })).reasons.includes('OPEN_RISK'))
})
test('scope exception can only be disposed by explicit review and has a durable reason', async (t) => {
  const { a, next, write, task_id } = await context(t)
  write('a.ts', 'export const a=3')
  const recorded = await next('changes', { action: 'record', reason: 'noticed unrelated external edit' })
  const gate = () => a.request('gate', { task_id })
  assert.ok((await gate()).outside_scope.includes('a.ts'))
  await a.act('audit', {
    action: 'attribute',
    task_id,
    change_id: recorded.delta,
    paths: ['a.ts'],
    origin: 'pre_existing',
    reason: 'confirmed external work',
    basis: (await gate()).basis_id,
  })
  assert.equal((await gate()).outside_scope.length, 0)
  assert.ok((await gate()).required.some((x) => x.object === 'a.ts'))
})
