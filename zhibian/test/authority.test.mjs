import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { digest } from '../common.mjs'
import { sandbox } from './sandbox.mjs'

function auth(t) {
  const box = sandbox(t)
  const access = path.join(box.dir, 'authority.json')
  const manifest = { version: 1, realm: 'test-lab', revision: 1, principals: {} }
  const save = () => fs.writeFileSync(access, JSON.stringify(manifest))
  const credentials = {}
  for (const [id, roles] of [
    ['A', ['coordinator', 'worker']],
    ['B', ['worker']],
    ['R', ['reviewer']],
    ['O', ['reader']],
  ]) {
    const secret = randomBytes(32).toString('hex')
    manifest.principals[id] = { person: id, sha256: digest(secret), roles }
    const credential = path.join(box.dir, id + '.token')
    fs.writeFileSync(credential, secret)
    credentials[id] = credential
  }
  save()
  const login = (id, label = id) => box.client(label, { access, credential: credentials[id] })
  return { ...box, access, credentials, manifest, login, save }
}
test('configured identity derives from credential, reader cannot write or reuse another receipt', async (t) => {
  const { client, login, access, credentials } = auth(t)
  const a = login('A')
  await a.enroll()
  await assert.rejects(client('A').request('open'), /POLICY_DRIFT|ACCESS_DENIED/)
  await assert.rejects(async () => login('O', 'A').request('open'), /ACCESS_DENIED/)
  await assert.rejects(async () => client('A', { access }).request('open'), /ACCESS_DENIED/)
  const task = await a.create({ op_id: 'known' })
  assert.equal(task.owner, 'A')
  const o = login('O')
  await assert.rejects(o.create({ op_id: 'known' }), /ACCESS_DENIED/)
  await assert.rejects(login('R').create(), /ACCESS_DENIED/)
  assert.equal((await o.request('history', { lookup_op: 'known' })).total, 1)
  assert.ok(!JSON.stringify(await a.request('history')).includes(fs.readFileSync(credentials.A, 'utf8')))
})
test('revocation interrupts an existing session, expiry survives a policy revision', async (t) => {
  const { manifest, login, save } = auth(t)
  const a = login('A')
  await a.enroll()
  const b = login('B')
  await b.create()
  manifest.principals.B.disabled = true
  manifest.revision++
  save()
  await assert.rejects(b.request('open'), /ACCESS_DENIED/)
  await assert.rejects(b.create(), /ACCESS_DENIED/)
  await a.create()
  manifest.revision--
  manifest.principals.B.disabled = false
  save()
  await assert.rejects(b.create(), /POLICY_ROLLBACK|ACCESS_DENIED/)
})
test('same key with changed actor can only retrieve a receipt, never renew a lease', async (t) => {
  const { login } = auth(t)
  const a = login('A'),
    b = login('B')
  await a.enroll()
  const q = { op_id: 'taskA', goal: 'same' }
  const task = await a.create(q)
  const old = await b.create(q)
  assert.equal(old.replayed, true)
  assert.equal(old.owner, 'A')
  await assert.rejects(b.next(task.task_id, 'claim', { action: 'renew' }), /NOT_OWNER/)
})
test('clock rollback fails closed for changes, preserves read-only diagnostics', async (t) => {
  const { client } = sandbox(t)
  const a = client('A')
  await a.enroll()
  const task = await a.create()
  const real = Date.now
  try {
    const now = real()
    Date.now = () => now - 60_000
    const v = await a.request('resume', { task_id: task.task_id })
    assert.equal(v.readiness.continuation, 'inspect')
    await assert.rejects(a.next(task.task_id, 'claim', { action: 'renew' }), /CLOCK_ROLLBACK/)
  } finally {
    Date.now = real
  }
})

test('a worker reduced to read-only sees no actionable write hint after an approved local check', async (t) => {
  const { login, manifest, save } = auth(t)
  const a = login('A')
  await a.enroll()
  const b = login('B')
  const { task_id } = await b.create({ criteria: ['done'] })
  await b.next(task_id, 'evidence', {
    action: 'pass',
    paths: ['@task'],
    requirement: 'done',
    detail: 'checked',
  })
  assert.ok((await b.request('gate', { task_id })).completion_allowed)
  manifest.principals.B.roles = ['reader']
  manifest.revision++
  save()
  assert.equal((await b.request('gate', { task_id })).completion_allowed, false)
  assert.equal((await b.request('resume', { task_id })).readiness.continuation, 'inspect')
  await assert.rejects(b.next(task_id, 'task', { action: 'complete' }), /ACCESS_DENIED/)
})
