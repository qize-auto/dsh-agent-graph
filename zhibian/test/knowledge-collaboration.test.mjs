import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { provision } from '../authority.mjs'

test('knowledge commit requires independent domain reviews and accepts two reviewers', async (t) => {
  const box = sandbox(t, { 'a.ts': 'export const a=1' })
  const { credentials, access } = provision(path.join(box.dir, 'keys'), {
    manager: ['coordinator'],
    author: ['worker'],
    contract: ['worker', 'reviewer'],
    recovery: ['worker', 'reviewer'],
  })
  const [manager, author, contract, recovery] = credentials.map((x) =>
    box.client(x.name, { access, credential: x.file })
  )
  await manager.enroll()
  const task = await author.create({ goal: 'review knowledge', criteria: ['knowledge checked'] })
  const source = await author.act('source', { action: 'register', path: 'a.ts', kind: 'code' })
  const proposed = await author.next(task.task_id, 'knowledge', {
    action: 'propose',
    topic: 'architecture',
    title: 'Architecture',
    text: 'Reviewed architecture.',
    source_ids: [source.source_id],
    review_domains: ['contract', 'recovery'],
  })
  await assert.rejects(
    author.next(task.task_id, 'knowledge', { action: 'commit', candidate_id: proposed.candidate_id }),
    /REVIEW_REQUIRED/
  )
  const request = async (reviewer, domain) =>
    author.next(task.task_id, 'knowledge', {
      action: 'review_request',
      candidate_id: proposed.candidate_id,
      reviewer,
      domain,
    })
  const c = await request('contract', 'contract')
  const r = await request('recovery', 'recovery')
  await contract.next(task.task_id, 'knowledge', {
    action: 'review',
    review_id: c.review_id,
    review_basis: c.basis,
    verdict: 'approve',
    detail: 'contract source matches',
    artifact_ref: 'test:contract',
  })
  await recovery.next(task.task_id, 'knowledge', {
    action: 'review',
    review_id: r.review_id,
    review_basis: r.basis,
    verdict: 'approve',
    detail: 'recovery source matches',
    artifact_ref: 'test:recovery',
  })
  const committed = await author.next(task.task_id, 'knowledge', {
    action: 'commit',
    candidate_id: proposed.candidate_id,
  })
  assert.equal(committed.claim.status, 'current')
})

test('knowledge combination blocks conflicting candidates before any current claim is written', async (t) => {
  const box = sandbox(t, { 'a.ts': 'export const a=1', 'b.ts': 'export const b=1' })
  const author = box.client('author')
  await author.enroll()
  const task = await author.create({ goal: 'combine knowledge', criteria: ['knowledge checked'] })
  const one = await author.act('source', { action: 'register', path: 'a.ts', kind: 'code' })
  const two = await author.act('source', { action: 'register', path: 'b.ts', kind: 'code' })
  const first = await author.next(task.task_id, 'knowledge', {
    action: 'propose', topic: 'boundary', title: 'Boundary', text: 'A boundary', source_ids: [one.source_id],
  })
  const second = await author.next(task.task_id, 'knowledge', {
    action: 'propose', topic: 'boundary', title: 'Boundary', text: 'B boundary', source_ids: [two.source_id],
  })
  const result = await author.next(task.task_id, 'knowledge', {
    action: 'combine', candidate_ids: [first.candidate_id, second.candidate_id],
  })
  assert.equal(result.status, 'blocked')
  assert.equal(result.conflicts.length, 1)
  assert.equal((await author.request('knowledge', { action: 'claims' })).total, 0)
})
