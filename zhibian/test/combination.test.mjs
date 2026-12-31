import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { provision } from '../authority.mjs'
import { invoke } from '../protocol.mjs'
import { randomUUID } from 'node:crypto'

async function shared(t) {
  const box = sandbox(t, {
    'app.ts': "import {price} from './math';export const shown=price",
    'math.ts': 'export const price=20',
  })
  const { access, credentials } = provision(path.join(box.dir, 'keys'), {
    mgr: ['coordinator', 'archivist'],
    alice: ['worker', 'reviewer'],
    bob: ['worker'],
    review: ['reviewer'],
    second: { person: 'review', roles: ['reviewer'] },
    ops: ['reviewer'],
  })
  const restore = path.join(box.dir, 'composition')
  const [mgr, alice, bob, review, second, ops] = credentials.map((x) =>
    box.client(x.name, { access, credential: x.file, restore })
  )
  const { project_id } = await mgr.enroll()
  async function stage(c, p, content) {
    const { task_id } = await c.create({ paths: [p] })
    const effect_key = 'per-task-' + task_id
    const x = await c.next(task_id, 'change', {
      action: 'prepare',
      paths: [p],
      reason: 'update',
      feature_id: 'price',
      expected: 'compatible',
      effect_key,
    })
    const r = await c.next(task_id, 'change', {
      action: 'stage',
      change_id: x.change_id,
      effect_key,
      files: [{ path: p, content }],
    })
    return { ...r, task_id }
  }
  const x = await stage(alice, 'math.ts', 'export const price=25')
  const y = await stage(bob, 'app.ts', "import {price} from './math';export const shown=price*100")
  const candidate_ids = [x.candidate_id, y.candidate_id]
  const preview = await mgr.request('integrate', { action: 'preview', candidate_ids })
  const combination_id = preview.combination_id
  const rec = await mgr.act('integrate', {
    action: 'record',
    candidate_ids,
    combination_id,
    reason: 'check client and server together',
  })
  const vote = (client, domain, extra = {}) =>
    invoke(client.api, 'review', {
      project_id,
      op_id: randomUUID(),
      action: 'combination',
      combination_id,
      domain,
      review_basis: rec.review_basis,
      verdict: 'approve',
      detail: 'checked ' + domain,
      artifact_ref: 'local:receipt-' + domain,
      ...extra,
    })
  const assemble = () =>
    mgr.act('integrate', {
      action: 'assemble',
      candidate_ids,
      combination_id,
      review_basis: rec.review_basis,
      reason: 'isolated build',
    })
  return {
    ...box,
    mgr,
    alice,
    bob,
    review,
    second,
    ops,
    restore,
    x,
    y,
    rec,
    vote,
    assemble,
    combination_id,
    candidate_ids,
  }
}
test('combined output binds candidate contents, source, two separate principals and disjoint domains', async (t) => {
  const { mgr, alice, review, second, ops, x, rec, vote, assemble, restore, root } = await shared(t)
  assert.ok(rec.review_basis)
  const contents = await review.request('read', {
    section: 'candidate',
    candidate_id: x.candidate_id,
    path: 'math.ts',
  })
  assert.equal(contents.items[0].text, 'export const price=25')
  await assert.rejects(assemble(), /REVIEW_REQUIRED/)
  await assert.rejects(vote(alice, 'contract'), /SELF_REVIEW/)
  await vote(review, 'contract')
  await assert.rejects(vote(second, 'recovery'), /DISTINCT_REVIEWER/)
  await assert.rejects(assemble(), /REVIEW_REQUIRED/)
  await vote(ops, 'recovery')
  const combined = await assemble()
  assert.equal(combined.scope, 'isolated_combination')
  assert.equal(combined.production_permitted, false)
  await mgr.act('recover', {
    action: 'restore',
    checkpoint_id: combined.checkpoint_id,
    manifest: combined.manifest,
  })
  assert.equal(fs.readFileSync(path.join(restore, 'math.ts'), 'utf8'), 'export const price=25')
  assert.ok(fs.readFileSync(path.join(restore, 'app.ts'), 'utf8').endsWith('*100'))
  assert.equal(fs.readFileSync(path.join(root, 'math.ts'), 'utf8'), 'export const price=20')
})
test('changed source or a missing independent review invalidates a combination', async (t) => {
  const { vote, review, ops, assemble, write } = await shared(t)
  const x = await vote(review, 'contract')
  await vote(ops, 'recovery')
  await vote(review, 'contract', { verdict: 'revoke', review_id: x.review_id })
  await assert.rejects(assemble(), /REVIEW_REQUIRED/)
  await vote(review, 'contract')
  write('math.ts', 'export const price=28')
  await assert.rejects(assemble(), /STALE_REVISION/)
})
test('a rejected combination remains blocked even after a vote from a second reviewer and a repeated record', async (t) => {
  const { vote, review, ops, assemble, mgr, candidate_ids, combination_id } = await shared(t)
  await vote(review, 'contract', { verdict: 'reject' })
  await mgr.act('integrate', { action: 'record', candidate_ids, combination_id, reason: 'duplicate request' })
  await vote(ops, 'recovery')
  await assert.rejects(assemble(), /REVIEW_REQUIRED/)
})
