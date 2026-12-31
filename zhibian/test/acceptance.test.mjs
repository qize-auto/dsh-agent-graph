import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { createService } from '../service.mjs'

function scenario(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhibian-case-'))
  const root = path.join(dir, 'legacy')
  const state = path.join(dir, 'review')
  const restore = path.join(dir, 'restored')
  const write = (rel, data) => {
    const p = path.join(root, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    if (data === null) fs.unlinkSync(p)
    else fs.writeFileSync(p, data)
  }
  write('README.md', '# Returns\n\nSales staff track their shipments.')
  write('tsconfig.json', JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }))
  for (let i = 0; i < 7; i++)
    write(
      'src/m' + i + '.ts',
      i ? "import '" + (i === 5 ? '@/' : './') + 'm' + (i - 1) + "'" : 'export const status = 1'
    )
  write('N.ts', 'export const unrelated = true')
  write('notes.txt', 'original user work')
  write('.env', 'DO_NOT_STORE_TEST_SENTINEL')
  const services = []
  const connect = (identity = 'alpha') => {
    const api = createService({ root, state, restore, identity, mode: 'local' })
    services.push(api)
    return (tool, input = {}) => api.call(tool, input)
  }
  t.after(() => {
    for (const s of services) s.close()
    fs.rmSync(dir, { force: true, recursive: true })
  })
  return { root, state, restore, write, connect }
}

test('read-only onboarding, six levels through a configured alias, no writes or secrets', async (t) => {
  const { connect, state } = scenario(t)
  const c = connect()
  const r = await c('open', { mode: 'inspect' })
  assert.equal(r.project.chapters.length, 13)
  assert.match(r.project.purpose, /shipments/)
  assert.ok(!JSON.stringify(r).includes('DO_NOT_STORE_TEST_SENTINEL'))
  assert.equal(fs.existsSync(state), false)
  const plan = await c('impact', { paths: ['src/m0.ts'] })
  assert.deepEqual(
    plan.downstream
      .filter((e) => e.hard)
      .map((e) => e.path)
      .sort(),
    [1, 2, 3, 4, 5, 6].map((i) => 'src/m' + i + '.ts')
  )
  assert.equal(fs.existsSync(state), false)
})

test('durable idempotency and handoff across separate clients, stale writers refused', async (t) => {
  const { connect } = scenario(t)
  const a = connect(),
    b = connect('beta')
  const { project_id } = await a('open', { mode: 'enroll', op_id: randomUUID() })
  const create = {
    project_id,
    op_id: randomUUID(),
    action: 'create',
    goal: 'Fix delayed refresh',
    constraints: ['Preserve user notes'],
    criteria: ['Empty clears old data'],
  }
  const task = await a('task', create)
  assert.equal((await a('task', create)).task_id, task.task_id)
  await assert.rejects(a('task', { ...create, goal: 'another goal' }), /IDEMPOTENCY_CONFLICT/)
  const previous = { project_id, task_id: task.task_id, task_rev: task.task_rev, lease_epoch: task.lease_epoch }
  const h = await a('handoff', {
    ...previous,
    action: 'offer',
    to: 'beta',
    op_id: randomUUID(),
    next: 'Test slow responses',
  })
  const packet = await b('resume', { project_id, task_id: task.task_id })
  assert.equal(packet.work.next_action, 'Test slow responses')
  assert.ok(packet.project.chapters.length === 13)
  const received = await b('handoff', {
    project_id,
    task_id: task.task_id,
    task_rev: h.task_rev,
    action: 'accept',
    handoff_id: h.handoff_id,
    op_id: randomUUID(),
    basis: packet.impact_state.basis_id,
    ack: packet.readiness.must_read,
  })
  assert.ok(received.lease_epoch > task.lease_epoch)
  await assert.rejects(
    a('task', { ...previous, action: 'note', op_id: randomUUID(), text: 'late' }),
    /NOT_OWNER|STALE_REVISION/
  )
})

test('checkpoint survives edits, preview and restore without overwriting the source', async (t) => {
  const { connect, root, restore, write } = scenario(t)
  const c = connect()
  const { project_id } = await c('open', { mode: 'enroll', op_id: randomUUID() })
  const cp = await c('checkpoint', { project_id, op_id: randomUUID(), reason: 'before editing' })
  write('notes.txt', 'user kept editing')
  write('src/m1.ts', null)
  const view = await c('recover', { project_id, checkpoint_id: cp.checkpoint_id, action: 'preview' })
  const res = await c('recover', {
    project_id,
    checkpoint_id: cp.checkpoint_id,
    action: 'restore',
    op_id: randomUUID(),
    manifest: view.manifest,
  })
  assert.ok(res.verified)
  assert.equal(fs.readFileSync(path.join(restore, 'notes.txt'), 'utf8'), 'original user work')
  assert.equal(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8'), 'user kept editing')
  assert.ok(fs.existsSync(path.join(restore, 'src/m1.ts')))
  assert.ok(!fs.existsSync(path.join(restore, '.env')))
  assert.equal((await c('audit', { project_id, action: 'verify' })).valid, true)
  await assert.rejects(
    c('recover', {
      project_id,
      checkpoint_id: cp.checkpoint_id,
      action: 'restore',
      op_id: randomUUID(),
      manifest: view.manifest,
    }),
    /EXISTS/
  )
})
