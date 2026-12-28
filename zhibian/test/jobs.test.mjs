import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

test('in-flight validation blocks across restart, stale results cannot close the gate, reissue fences the original token', async (t) => {
  const { client, write } = sandbox(t)
  const a = client('first')
  await a.enroll()
  const { task_id } = await a.create()
  const job = await a.next(task_id, 'evidence', {
    action: 'start',
    paths: ['a.ts', 'c.ts'],
    method: 'test',
    requirement: 'currency units',
    detail: 'compare input and rendered output',
  })
  const view = await a.request('resume', { task_id })
  assert.ok(view.impact_state.frontier.in_flight.includes(job.job_id))
  assert.ok(view.readiness.must_read.includes(job.job_id))
  a.close()
  const b = client('first')
  const gate = () => b.request('gate', { task_id })
  assert.equal((await gate()).counts.required, 0)
  assert.ok((await gate()).reasons.includes('WORK_IN_FLIGHT'))
  write('a.ts', 'export const a=6')
  await b.next(task_id, 'changes', { action: 'record', reason: 'customer correction' })
  const finish = (ticket) =>
    b.next(task_id, 'evidence', {
      action: 'finish',
      job_id: job.job_id,
      ticket,
      result: 'pass',
      detail: 'test report',
      details: { 'a.ts': 'input checked', 'c.ts': 'consumer checked' },
    })
  await assert.rejects(finish(job.ticket), /STALE_JOB/)
  const fresh = await b.next(task_id, 'evidence', {
    action: 'reissue',
    job_id: job.job_id,
    reason: 're-run on current snapshot',
  })
  await assert.rejects(finish(job.ticket), /STALE_JOB/)
  await finish(fresh.ticket)
  assert.ok(!(await gate()).reasons.includes('WORK_IN_FLIGHT'))
  assert.ok((await gate()).reasons.includes('PENDING_IMPACT'))
  assert.equal((await b.request('read', { section: 'jobs' })).items[0].attempts.length, 2)
})
test('job failure can reopen an explicit promise across distant objects without opening the independent control', async (t) => {
  const { client } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create()
  const next = (fields) => a.next(task_id, 'evidence', fields)
  const j = await next({
    action: 'start',
    paths: ['a.ts', 'c.ts'],
    method: 'replay',
    requirement: 'units',
    detail: 'compare bps',
  })
  const outcome = await next({
    action: 'finish',
    job_id: j.job_id,
    ticket: j.ticket,
    result: 'fail',
    detail: 'wrong units',
  })
  const gate = () => a.request('gate', { task_id })
  const g = await gate()
  assert.deepEqual(g.required.map((x) => x.object).sort(), ['a.ts', 'c.ts'])
  assert.ok(g.failed_checks.includes(outcome.evidence_id))
  await next({
    action: 'pass',
    paths: ['a.ts', 'c.ts'],
    method: 'replay',
    requirement: 'units',
    detail: 'units now consistent',
    details: { 'a.ts': 'adjusted', 'c.ts': 'verified' },
    retests: [outcome.evidence_id],
  })
  assert.equal((await gate()).status, 'pass')
})
