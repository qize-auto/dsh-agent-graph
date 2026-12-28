import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Ajv from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import { createService } from '../service.mjs'

const ajv = new Ajv({ strict: false, allErrors: true })
formats(ajv)
const packet = ajv.compile(
  JSON.parse(fs.readFileSync(new URL('../contracts/handoff-v2.json', import.meta.url)))
)
export function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'z-work-'))
  const root = path.join(dir, 'project'),
    state = path.join(dir, 'outside')
  fs.mkdirSync(root)
  const write = (p, v) =>
    v === null ? fs.unlinkSync(path.join(root, p)) : fs.writeFileSync(path.join(root, p), v)
  write('a.ts', 'export const a=1')
  write('b.ts', "import {a} from './a'; export const b=a")
  write('c.ts', "import './b'")
  write('x.ts', 'export const x=1')
  const api = createService({ root, state, identity: 'alpha', ...options })
  t.after(() => {
    api.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, state, write, root, api }
}
async function client(t) {
  const env = setup(t)
  const { project_id } = await env.api.call('open', { mode: 'enroll', op_id: randomUUID() })
  const act = (name, input) => env.api.call(name, { project_id, op_id: randomUUID(), ...input })
  const task = await act('task', {
    action: 'create',
    goal: 'change price',
    criteria: ['verify units'],
    constraints: ['do not publish'],
  })
  const task_id = task.task_id
  const next = async (name, fields = {}) => {
    const p = await env.api.call('resume', { project_id, task_id })
    assert.ok(packet(p), JSON.stringify(packet.errors))
    return act(name, {
      task_id,
      task_rev: p.versions.task_rev,
      lease_epoch: p.versions.lease_epoch,
      basis: p.impact_state.basis_id,
      ...fields,
    })
  }
  const gate = () => env.api.call('gate', { project_id, task_id })
  return { ...env, project_id, task_id, next, gate }
}
test('revision-bound plans, persistent reopening, failure and scope of a gate', async (t) => {
  const { write, next, gate } = await client(t)
  await next('plan', { action: 'save', paths: ['a.ts'], reason: 'value change' })
  write('a.ts', 'export const a=2')
  const c = await next('changes', { action: 'record', reason: 'first delta' })
  assert.ok(c.affected_count >= 3)
  assert.equal((await gate()).status, 'block')
  await next('evidence', {
    action: 'pass',
    paths: ['c.ts'],
    detail: 'read downstream call and verified import',
  })
  assert.ok(!(await gate()).required.some((r) => r.object === 'c.ts'))
  write('b.ts', "import {a} from './a'; export const b=a+1")
  assert.ok((await gate()).required.some((r) => r.object === 'c.ts'))
  await next('changes', { action: 'record', reason: 'adapted consumer' })
  await next('evidence', {
    action: 'fail',
    paths: ['b.ts'],
    detail: 'failing test',
    requirement: 'verify units',
  })
  assert.equal((await gate()).status, 'block')
  await assert.rejects(next('task', { action: 'complete' }), /BLOCK|NOT_READY|MISSING/)
})
test('a stale basis, unscoped deletion and unsupported seal cannot silently pass', async (t) => {
  const { write, next, gate } = await client(t)
  const old = await gate()
  write('x.ts', null)
  await assert.rejects(
    next('evidence', { action: 'pass', basis: old.basis_id, paths: ['x.ts'], detail: 'old version' }),
    /STALE/
  )
  const missing = await gate()
  assert.ok(missing.required.some((r) => r.object === 'x.ts'))
  await assert.rejects(next('seal', { action: 'request' }), /UNAVAILABLE|NOT_CONFIGURED|NOT_READY/)
})
test('corrections and failed strategies survive a fresh view', async (t) => {
  const { next, api, project_id, task_id } = await client(t)
  await next('task', { action: 'decision', text: 'use utc time' })
  await next('task', { action: 'failure', text: 'never clear all' })
  await next('task', { action: 'correct', text: 'only use local time', reason: 'new requirement' })
  const view = await api.call('resume', { project_id, task_id })
  assert.ok(view.instructions.some((r) => r.text === 'only use local time'))
  assert.deepEqual(view.work.failed_attempts, ['never clear all'])
  assert.equal(view.decision.production_permitted, false)
})
