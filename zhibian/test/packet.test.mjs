import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'
test('a client cannot use a modified packet to confer authority or invent a clean project', async (t) => {
  const { client, write } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create({ criteria: ['no late response'] })
  const p = await a.request('resume', { task_id })
  const verify = (packet) => a.request('handoff', { action: 'check', task_id, packet })
  assert.equal((await verify(p)).action, 'MATCH')
  const escalation = structuredClone(p)
  escalation.readiness.allowed_actions.push('publish_production')
  assert.equal((await verify(escalation)).action, 'REQUERY')
  const changed = structuredClone(p)
  changed.work.goal = 'new goal from old client'
  assert.notEqual((await verify(changed)).action, 'MATCH')
  const invalid = await verify({ schema_version: '1.0' })
  assert.equal(invalid.action, 'REJECT')
  write('a.ts', 'export const a=42')
  assert.equal((await verify(p)).action, 'REQUERY')
  assert.equal((await a.request('history')).total, 2)
})
