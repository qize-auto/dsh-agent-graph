import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { provision } from '../authority.mjs'

async function team(t) {
  const box = sandbox(t)
  const { access, credentials } = provision(path.join(box.dir, 'keys'), {
    mgr: ['coordinator'],
    a: ['worker', 'reviewer'],
    b: ['worker', 'reviewer'],
    r: ['reviewer'],
    alias: { person: 'a', roles: ['reviewer'] },
  })
  const [mgr, a, b, r, alias] = credentials.map(({ name, file }) =>
    box.client(name, { access, credential: file })
  )
  await mgr.enroll()
  const info = await mgr.act('team', {
    action: 'create',
    name: 'Core',
    members: ['mgr', 'a', 'b', 'r', 'alias'],
  })
  const team_id = info.team_id
  const assign = (assignee, paths, fields = {}) =>
    mgr.act('assign', {
      action: 'create',
      team_id,
      goal: 'review ' + paths[0],
      paths,
      assignee,
      reason: 'new feature',
      ...fields,
    })
  return { ...box, mgr, a, b, r, alias, assign, team_id }
}
test('team grants, atomic folder and logical resource reservation, release, waiting cycles', async (t) => {
  const { a, b, mgr, assign, team_id } = await team(t)
  const x = await assign('a', ['src'], { resources: ['schema/orders'] })
  await assert.rejects(b.next(x.task_id, 'claim', { action: 'acquire' }), /ACCESS_DENIED/)
  await a.next(x.task_id, 'claim', { action: 'acquire' })
  await assert.rejects(assign('b', ['d.ts', 'src/index.ts']), /WRITE_CONFLICT/)
  await assert.rejects(assign('b', ['d.ts'], { resources: ['schema/orders'] }), /WRITE_CONFLICT/)
  const y = await assign('b', ['d.ts'], { blocked_by: [x.task_id] })
  await assert.rejects(
    mgr.next(x.task_id, 'assign', { action: 'update', team_id, blocked_by: [y.task_id], reason: 'cycle' }),
    /WAIT_CYCLE/
  )
  const gate = await b.request('gate', { task_id: y.task_id })
  assert.ok(gate.reasons.includes('BLOCKED_BY_TASK'))
  await a.next(x.task_id, 'claim', { action: 'release' })
  await b.next(y.task_id, 'claim', { action: 'acquire' })
  await b.next(y.task_id, 'claim', { action: 'extend', paths: ['src'] })
  await assert.rejects(a.next(x.task_id, 'claim', { action: 'acquire' }), /WRITE_CONFLICT/)
})
test('self and same-person alias rejected, two independent domains, reviewer verdict bound to snapshot', async (t) => {
  const { a, b, r, alias, assign, write } = await team(t)
  const { task_id } = await assign('a', ['a.ts'], {
    reviewers: ['a', 'alias', 'r', 'b'],
    domains: ['contract', 'recovery'],
  })
  await a.next(task_id, 'claim', { action: 'acquire' })
  const review = (reviewer, domain = 'contract') =>
    a.next(task_id, 'review', { action: 'request', reviewer, domain })
  await assert.rejects(review('a'), /SELF_REVIEW/)
  await assert.rejects(review('alias'), /SELF_REVIEW/)
  const c = await review('r'),
    d = await review('b', 'recovery')
  const verdict = (worker, rec, action = 'approve') =>
    worker.next(task_id, 'review', {
      action,
      review_id: rec.review_id,
      review_basis: rec.review_basis,
      detail: 'verified independently',
    })
  await assert.rejects(verdict(alias, c), /ACCESS_DENIED/)
  await verdict(r, c)
  const gate = () => a.request('gate', { task_id })
  assert.ok((await gate()).reasons.includes('REVIEW_REQUIRED'))
  await verdict(b, d)
  assert.equal((await gate()).status, 'pass')
  write('a.ts', 'export const a=3')
  assert.ok((await gate()).reasons.includes('REVIEW_REQUIRED'))
  await a.next(task_id, 'changes', { action: 'record', reason: 'new value' })
  await assert.rejects(verdict(b, d), /STALE_REVISION/)
  const items = (await b.request('review', { action: 'list', task_id })).items
  assert.equal(items.filter((x) => x.status === 'expired').length, 2)
})
test('assignment revision fences prior writer and revocation invalidates a pending handoff', async (t) => {
  const { a, b, assign, mgr, team_id } = await team(t)
  const { task_id } = await assign('a', ['a.ts'])
  await a.next(task_id, 'claim', { action: 'acquire' })
  const stale = await a.version(task_id)
  await mgr.next(task_id, 'assign', { action: 'update', team_id, assignee: 'b', reason: 'rotation' })
  await assert.rejects(a.act('task', { ...stale, action: 'note', text: 'late' }), /STALE_REVISION|NOT_OWNER/)
  await b.next(task_id, 'claim', { action: 'acquire' })
  const h = await b.next(task_id, 'handoff', { action: 'offer', to: 'a', next: 'next' })
  await mgr.act('team', { action: 'revoke', team_id, member: 'a', team_rev: 1, reason: 'access revoked' })
  await assert.rejects(
    a.next(task_id, 'handoff', { action: 'accept', handoff_id: h.handoff_id }),
    /ACCESS_DENIED|STALE_REVISION|NOT_READY/
  )
  await b.next(task_id, 'handoff', { action: 'withdraw', handoff_id: h.handoff_id })
})
test('return for changes and history preserved, denied review cannot be voted away', async (t) => {
  const { a, b, r, assign } = await team(t)
  const { task_id } = await assign('a', ['a.ts'], { reviewers: ['r', 'b'], domains: ['engineering'] })
  await a.next(task_id, 'claim', { action: 'acquire' })
  for (const [reviewer, actor, action] of [
    ['r', r, 'reject'],
    ['b', b, 'approve'],
  ]) {
    const { review_id, review_basis } = await a.next(task_id, 'review', {
      action: 'request',
      reviewer,
      domain: 'engineering',
    })
    await actor.next(task_id, 'review', { action, review_id, review_basis, detail: 'test result' })
  }
  assert.ok((await a.request('gate', { task_id })).reasons.includes('REVIEW_REQUIRED'))
})
