import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'
import { scan } from '../snapshot.mjs'
import { analyze } from '../analysis.mjs'

test('reuses clean bytes but catches same-length edits with preserved mtime, additions and removals', async (t) => {
  const { client, write, root } = sandbox(t)
  const a = client()
  const previous = await a.request('open')
  const f = path.join(root, 'b.ts')
  const old = fs.statSync(f)
  write('b.ts', "import './d'")
  fs.utimesSync(f, old.atime, old.mtime)
  const p = await a.request('impact', { paths: ['d.ts'] })
  assert.deepEqual(
    p.downstream.map((x) => x.path),
    ['b.ts', 'c.ts']
  )
  assert.notEqual(previous.snapshot_id, p.snapshot_id)
  const warm = await a.request('open')
  assert.ok(warm.inventory.reused >= 3)
  write('b.ts', null)
  write('bridge.ts', "import './a'")
  const q = await a.request('impact', { paths: ['a.ts'] })
  assert.deepEqual(
    q.downstream.map((x) => x.path),
    ['bridge.ts']
  )
  const basis = scan(root, a.api.env)
  assert.equal(q.snapshot_id, basis.snapshot_id)
  assert.ok(analyze(basis).gaps.some((g) => g.path === 'c.ts'))
})
test('gate and mutation always re-read current bytes, including outside the predicted scope', async (t) => {
  const { client, write } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create({ paths: ['a.ts'] })
  const hot = await a.request('resume', { task_id })
  const gate = await a.request('gate', { task_id })
  assert.equal(gate.verification_mode, 'full_content')
  assert.equal(hot.impact_state.convergence.full_comparison, 'pending')
  write('d.ts', 'export const d=6')
  const now = await a.request('gate', { task_id })
  assert.equal(now.status, 'block')
  await assert.rejects(
    a.act('task', { action: 'complete', basis: gate.basis_id, task_id, task_rev: 1, lease_epoch: 1 }),
    /STALE_REVISION/
  )
})
test('large impact and omissions pages preserve complete totals, cursor and visibility of hidden pending work', async (t) => {
  const files = { 'a.ts': 'export const a=1' }
  for (let i = 0; i < 650; i++) files[i + '.ts'] = "import './a'"
  const { client, write } = sandbox(t, files)
  const a = client()
  const one = await a.request('impact', { paths: ['a.ts'], limit: 10 })
  assert.equal(one.downstream.length, 10)
  assert.equal(one.page.total, 650)
  const two = await a.request('impact', { paths: ['a.ts'], limit: 10, offset: one.page.next, view: one.view })
  assert.ok(two.downstream.every((x) => !one.downstream.some((y) => x.path === y.path)))
  await a.enroll()
  const { task_id } = await a.create()
  write('a.ts', 'export const a=2')
  const gate = await a.request('gate', { task_id, limit: 5 })
  assert.equal(gate.required.length, 5)
  assert.equal(gate.counts.required, 651)
  assert.equal(gate.status, 'block')
  assert.ok(gate.pages.required.next)
  await assert.rejects(
    a.request('gate', { view: gate.view, task_id, offset: 5, limit: 5 }).then(async () => {
      write('a.ts', 'export const a=3')
      return a.request('gate', { view: gate.view, task_id, offset: 5, limit: 5 })
    }),
    /STALE_REVISION/
  )
})

test('identity is available before indexing, cold and enrolled state are explicit', async (t) => {
  const { client, state } = sandbox(t)
  const a = client()
  const first = await a.request('open', { mode: 'identity' })
  assert.equal(first.index.progress, 'not_started')
  assert.equal(first.registered, false)
  assert.ok(!fs.existsSync(state))
  const enrolled = await a.enroll()
  const again = await client('B').request('open', { mode: 'identity' })
  assert.equal(again.project_id, enrolled.project_id)
  assert.equal(again.index.progress, 'previous_snapshot')
  assert.equal(again.index.current_verified, false)
})
