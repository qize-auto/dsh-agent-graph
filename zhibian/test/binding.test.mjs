import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'
import { provision } from '../authority.mjs'
import { digest } from '../common.mjs'
test('the same principal on a different agent cannot obtain the live write lease from the readable handoff packet', async (t) => {
  const { dir, client } = sandbox(t)
  const left = path.join(dir, 'left.token'),
    right = path.join(dir, 'right.token')
  for (const p of [left, right]) fs.writeFileSync(p, randomBytes(32).toString('hex'))
  const a = client('owner', { runKey: left }),
    b = client('owner', { runKey: right })
  await a.enroll()
  const { task_id } = await a.create()
  const view = await b.request('resume', { task_id })
  assert.equal(view.readiness.continuation, 'inspect')
  for (const c of [b, client('owner')]) {
    await assert.rejects(
      c.next(task_id, 'task', { action: 'note', text: 'cannot borrow incumbent lease' }),
      /NOT_OWNER/
    )
    await assert.rejects(c.next(task_id, 'claim', { action: 'renew' }), /NOT_OWNER/)
  }
  const restarted = client('owner', { runKey: left })
  await restarted.next(task_id, 'claim', { action: 'release' })
  await b.next(task_id, 'claim', { action: 'acquire' })
  await assert.rejects(a.next(task_id, 'task', { action: 'note', text: 'former agent' }), /NOT_OWNER/)
  await b.next(task_id, 'task', { action: 'note', text: 'current agent' })
  assert.ok(!JSON.stringify(await a.request('history')).includes(fs.readFileSync(left, 'utf8')))
})
test('re-issued credential for the same display name cannot act under an old credential lease', async (t) => {
  const { dir, client } = sandbox(t)
  const { access, credentials } = provision(path.join(dir, 'keys'), { owner: ['worker', 'coordinator'] })
  const credential = credentials[0].file
  const a = client('owner', { access, credential })
  await a.enroll()
  const { task_id } = await a.create()
  const authority = JSON.parse(fs.readFileSync(access))
  const token = randomBytes(32).toString('hex')
  fs.writeFileSync(credential, token)
  authority.principals.owner.sha256 = digest(token)
  authority.revision++
  fs.writeFileSync(access, JSON.stringify(authority))
  const b = client('owner', { access, credential })
  await assert.rejects(b.next(task_id, 'claim', { action: 'renew' }), /NOT_OWNER/)
  await assert.rejects(
    a.next(task_id, 'task', { action: 'note', text: 'old session' }),
    /ACCESS_DENIED|NOT_OWNER/
  )
})
