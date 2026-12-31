import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { provision } from '../authority.mjs'
import { invoke } from '../protocol.mjs'
import { randomUUID } from 'node:crypto'

async function setup(t, extra = {}, custom = {}) {
  const box = sandbox(t, {
    'billing/main.ts': 'export const price=5',
    'experiments/loader.ts': 'const x=import(variable)',
    ...extra,
  })
  const { access, credentials } = provision(path.join(box.dir, 'keys'), {
    author: ['worker', 'coordinator', 'reviewer'],
    reviewer: ['reviewer'],
  })
  const contracts = path.join(box.dir, 'contracts.json')
  const config = {
    schemaVersion: 2,
    edges: [],
    boundaries: [
      {
        id: 'billing-only',
        scope: ['billing'],
        unrelated: ['experiments'],
        kinds: ['dynamic'],
        authority: 'owner/approval/3',
      },
    ],
    ...custom,
  }
  fs.writeFileSync(contracts, JSON.stringify(config))
  const [a, b] = credentials.map((x) => box.client(x.name, { access, contracts, credential: x.file }))
  const { project_id } = await a.enroll()
  const { task_id } = await a.create({ paths: ['billing'], criteria: ['price'] })
  const pass = await a.next(task_id, 'evidence', {
    action: 'pass',
    paths: ['@task'],
    requirement: 'price',
    detail: 'tested price',
  })
  const gate = () => a.request('gate', { task_id })
  const approve = async (person = b, extra = {}) =>
    invoke(person.api, 'review', {
      ...(await person.version(task_id)),
      project_id,
      action: 'boundary',
      op_id: randomUUID(),
      rule_id: 'billing-only',
      gap_ids: (await gate()).gaps.map((g) => g.gap_id),
      owner: 'reviewer',
      evidence_ids: [pass.evidence_id],
      detail: 'independent source boundary confirmed',
      expires: new Date(Date.now() + 60000).toISOString(),
      trigger: 'module changes',
      ...extra,
    })
  return { ...box, gate, a, b, task_id, approve }
}
test('only an independently approved unrelated gap can permit local closure, the project view remains unknown', async (t) => {
  const { a, b, task_id, gate, approve } = await setup(t)
  assert.equal((await gate()).status, 'unknown')
  await assert.rejects(approve(a), /SELF_REVIEW/)
  await assert.rejects(approve(b, { evidence_ids: [] }), /MISSING_EVIDENCE/)
  const approval = await approve()
  const g = await gate()
  assert.equal(g.status, 'warn')
  assert.equal(g.global_status, 'unknown')
  assert.equal(g.gaps.length, 1)
  assert.equal(g.waivers.length, 1)
  assert.ok(g.completion_allowed)
  const p = await a.request('resume', { task_id })
  assert.ok(p.verification.waivers.includes(approval.review_id))
  assert.equal((await a.next(task_id, 'task', { action: 'complete' })).disposition, 'advisories_retained')
})
test('connected paths, critical unknowns, missing rules and expired authority cannot be dismissed', async (t) => {
  for (const [files, config] of [
    [{ 'experiments/loader.ts': "import '../billing/main';import(variable)" }, {}],
    [{ 'billing/main.ts': "import '../missing'" }, {}],
    [{}, { boundaries: [] }],
  ]) {
    const { approve, gate } = await setup(t, files, config)
    await assert.rejects(approve(), /CONNECTED_SCOPE|PROTECTED_GAP|ACCESS_DENIED/)
    assert.ok(!(await gate()).completion_allowed)
  }
  const { approve, gate } = await setup(t)
  await approve()
  const original = Date.now
  try {
    const after = original() + 120000
    Date.now = () => after
    assert.equal((await gate()).status, 'unknown')
  } finally {
    Date.now = original
  }
})
test('new code invalidates the scoped disposition and cannot inherit it from the previous version', async (t) => {
  const { approve, write, a, task_id, gate } = await setup(t)
  await approve()
  write('billing/main.ts', 'export const price=8')
  await a.next(task_id, 'changes', { action: 'record', reason: 'new version' })
  assert.equal((await gate()).waivers.length, 0)
})

test('reviewer withdrawal immediately removes permission, logged exceptions remain inspectable', async (t) => {
  const { approve, b, a, gate, task_id } = await setup(t)
  const row = await approve()
  const old = await gate()
  assert.ok(old.completion_allowed)
  await b.next(task_id, 'review', {
    action: 'boundary',
    verdict: 'revoke',
    review_id: row.review_id,
    detail: 'new information',
  })
  assert.equal((await gate()).status, 'unknown')
  const history = await a.request('read', { section: 'waivers', task_id })
  assert.equal(history.items[0].revoked_by, 'reviewer')
  await assert.rejects(
    a.next(task_id, 'task', { action: 'complete', basis: old.basis_id }),
    /STALE_REVISION|BLOCK/
  )
})
