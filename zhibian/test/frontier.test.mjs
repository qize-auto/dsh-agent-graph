import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

test('incomplete propagation survives loss of process and replays every original root without duplicate cause or generation', async (t) => {
  const src = { 'r.ts': 'export const n=1', 'z.ts': 'export const x=0' }
  for (let i = 1; i <= 14; i++) src[i + '.ts'] = "import './" + (i === 1 ? 'r' : i - 1) + "'"
  const { write, client } = sandbox(t, src)
  const a = client('A', { budget: 3 })
  await a.enroll()
  const { task_id } = await a.create()
  write('r.ts', 'export const n=2')
  const rec = await a.next(task_id, 'changes', { action: 'record', reason: 'first' })
  assert.equal(rec.incomplete, true)
  const first = await a.request('gate', { task_id })
  assert.equal(first.status, 'block')
  assert.ok(first.reasons.includes('PENDING_REPLAY'))
  assert.ok(first.required.length < 15)
  await assert.rejects(
    a.next(task_id, 'evidence', { action: 'pass', paths: ['r.ts'], detail: 'early' }),
    /PENDING_REPLAY/
  )
  a.close()
  const b = client('A')
  const p = await b.request('resume', { task_id })
  const f = p.impact_state.frontier
  assert.ok(f.processed_seq < f.target_seq)
  assert.deepEqual(f.queued, [rec.delta])
  const refreshed = await b.next(task_id, 'changes', { action: 'replay', reason: 'recovery' })
  assert.equal(refreshed.incomplete, false)
  const done = await b.request('gate', { task_id })
  assert.equal(done.required.length, 15)
  assert.ok(!done.required.some((x) => x.object === 'z.ts'))
  assert.equal(done.unsettled.length, 0)
  for (const r of done.required) {
    assert.equal(r.generation, 1, r.object)
    assert.equal(r.remaining.length, new Set(r.remaining.map((x) => x.id)).size)
  }
  assert.equal((await b.next(task_id, 'changes', { action: 'replay', reason: 'same' })).replayed_count, 0)
})
test('replay after a later delta never rolls the graph backwards or discards pending work', async (t) => {
  const { client, write } = sandbox(t)
  const a = client('A', { budget: 1 })
  await a.enroll()
  const { task_id } = await a.create()
  write('a.ts', 'export const a=10')
  await a.next(task_id, 'changes', { action: 'record', reason: 'A' })
  write('d.ts', 'export const d=44')
  await a.next(task_id, 'changes', { action: 'record', reason: 'D' })
  const before = (await a.request('open')).snapshot_id
  await a.next(task_id, 'changes', { action: 'replay', reason: 'resume' })
  const r = await a.request('gate', { task_id })
  assert.equal(r.snapshot_id, before)
  assert.ok(!r.dirty)
  assert.deepEqual(r.required.map((x) => x.object).sort(), ['a.ts', 'b.ts', 'c.ts', 'd.ts'])
})
