import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

async function offer(t, ttl = 300) {
  const box = sandbox(t)
  const a = box.client('A', { ttl }),
    b = box.client('B', { ttl })
  await a.enroll()
  const { task_id } = await a.create({ goal: 'move', constraints: ['keep edits'], paths: ['a.ts'] })
  const before = await a.request('resume', { task_id })
  await a.next(task_id, 'task', { action: 'ack', ack: before.readiness.must_read })
  const h = await a.next(task_id, 'handoff', { action: 'offer', to: 'B', next: 'verify unclaimed changes' })
  return { ...box, a, b, task_id, h }
}
test('external change during handoff can be recovered without accepting a stale offer or overwriting user work', async (t) => {
  const { a, b, h, task_id, write } = await offer(t)
  const before = await b.request('resume', { task_id })
  assert.deepEqual(before.readiness.unread, before.readiness.must_read)
  write('d.ts', 'export const d=100')
  await assert.rejects(
    b.next(task_id, 'handoff', { action: 'accept', handoff_id: h.handoff_id, ack: before.readiness.must_read }),
    /STALE_REVISION/
  )
  const r = await a.next(task_id, 'handoff', {
    action: 'withdraw',
    handoff_id: h.handoff_id,
    reason: 'external edit',
  })
  assert.ok(r.lease_epoch > h.lease_epoch)
  assert.ok((await a.request('gate', { task_id })).dirty)
  await a.next(task_id, 'changes', { action: 'record', reason: 'external edit' })
  assert.deepEqual((await a.request('gate', { task_id })).outside_scope, ['d.ts'])
})
test('after loss of sender only intended recipient with current acknowledgments recovers a stranded offer', async (t) => {
  const { client, a, b, task_id, h, write } = await offer(t, 10)
  const c = client('C')
  const recover = { action: 'takeover', reason: 'sender offline' }
  await assert.rejects(b.next(task_id, 'claim', recover), /WRITE_CONFLICT/)
  const clock = Date.now
  try {
    const arrived = clock() + 20000
    Date.now = () => arrived
    write('a.ts', 'export const a=8')
    const pkt = await b.request('resume', { task_id })
    await assert.rejects(
      c.next(task_id, 'claim', { ...recover, ack: pkt.readiness.must_read }),
      /ACCESS_DENIED/
    )
    await assert.rejects(b.next(task_id, 'claim', recover), /CONTEXT_UNREAD/)
    const received = await b.next(task_id, 'claim', { ...recover, ack: pkt.readiness.must_read })
    assert.ok(received.lease_epoch > h.lease_epoch)
    await assert.rejects(a.next(task_id, 'task', { action: 'note', text: 'late' }), /NOT_OWNER/)
    assert.equal((await b.request('gate', { task_id })).status, 'block')
    assert.equal((await b.request('read', { section: 'handoffs' })).items[0].status, 'expired')
  } finally {
    Date.now = clock
  }
})
test('lease heartbeat preserves the revision and a valid in-flight job, substantive instruction changes do not', async (t) => {
  const { client } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create()
  const start = () =>
    a.next(task_id, 'evidence', {
      action: 'start',
      paths: ['b.ts'],
      method: 'fixture',
      detail: 'check b',
      requirement: 'contract',
    })
  const finish = (job) =>
    a.next(task_id, 'evidence', {
      action: 'finish',
      ticket: job.ticket,
      job_id: job.job_id,
      result: 'pass',
      detail: 'ok',
    })
  const x = await start()
  const heartbeat = await a.next(task_id, 'claim', { action: 'renew' })
  assert.equal(x.task_rev, heartbeat.task_rev)
  await finish(x)
  const y = await start()
  await a.next(task_id, 'task', { action: 'correct', text: 'use basis points' })
  await assert.rejects(finish(y), /STALE_JOB/)
})
test('a new constraint fences draft writes until the current operator confirms reading it', async (t) => {
  const { client } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create({ paths: ['a.ts'] })
  await a.next(task_id, 'task', { action: 'constraint', text: 'no automatic external calls' })
  const prepare = () =>
    a.next(task_id, 'change', {
      action: 'prepare',
      effect_key: 'x1',
      feature_id: 'feature1',
      paths: ['a.ts'],
      reason: 'check',
      expected: 'safe',
    })
  await assert.rejects(prepare(), /CONTEXT_UNREAD/)
  const p = await a.request('resume', { task_id })
  await a.next(task_id, 'task', { action: 'ack', ack: p.readiness.must_read })
  await prepare()
})
