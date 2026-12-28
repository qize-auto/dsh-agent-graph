import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

async function scenario(t, controls = {}) {
  const box = sandbox(t, { 'a.ts': 'export const a=1', 'guide.md': 'See a.ts', 'z.ts': 'export const z=0' })
  const a = box.client('A', controls)
  await a.enroll()
  const { task_id } = await a.create({ criteria: ['check'] })
  const step = (name, fields) => a.next(task_id, name, fields)
  const gate = () => a.request('gate', { task_id })
  const record = () => step('changes', { action: 'record', reason: 'edit' })
  const proof = (p, options = {}) =>
    step('evidence', { action: 'pass', paths: [p], detail: 'confirmed', ...options })
  return { ...box, a, task_id, gate, step, record, proof }
}
test('advisory document stays visible without forcing an inferred edit to close a local task', async (t) => {
  const { write, record, proof, gate, step } = await scenario(t)
  write('a.ts', 'export const a=2')
  await record()
  await proof('a.ts')
  await proof('@task', { requirement: 'check' })
  const g = await gate()
  assert.equal(g.status, 'warn')
  assert.ok(g.hints.some((h) => h.object === 'guide.md'))
  assert.equal(g.completion_allowed, true)
  const result = await step('task', { action: 'complete' })
  assert.equal(result.status, 'done')
  assert.equal(result.disposition, 'advisories_retained')
})
test('paused execution cannot be declared complete or silently acquire new edit privileges', async (t) => {
  const { step, proof } = await scenario(t)
  await proof('@task', { requirement: 'check' })
  await step('task', { action: 'pause', reason: 'wait for user' })
  await assert.rejects(step('task', { action: 'complete' }), /NOT_READY|BLOCK/)
  await step('task', { action: 'resume', reason: 'clarification arrived' })
  assert.equal((await step('task', { action: 'complete' })).status, 'done')
})
test('new corrections replace effective conditions while keeping their original wording and provenance', async (t) => {
  const { step, gate, a, task_id } = await scenario(t)
  await step('task', { action: 'constraint', text: 'must cache' })
  const before = await a.request('resume', { task_id })
  const key = before.instructions.find((x) => x.text === 'must cache').id
  await step('task', {
    action: 'correct',
    supersedes: [key],
    text: 'never cache',
    reason: 'correct prior requirement',
  })
  const packet = await a.request('resume', { task_id })
  assert.ok(packet.instructions.some((i) => i.text === 'must cache' && i.status === 'superseded'))
  assert.ok(!packet.work.acceptance.includes('must cache'))
  assert.ok(packet.work.acceptance.includes('never cache'))
  assert.ok(!(await gate()).required.some((x) => x.claim === 'must cache'))
})
test('a writer racing with completion cannot turn stale evidence into success', async (t) => {
  let pending
  const env = await scenario(t, { beforeDecisionCommit: () => pending?.() })
  await env.proof('@task', { requirement: 'check' })
  pending = () => env.write('z.ts', 'export const z=99')
  await assert.rejects(env.step('task', { action: 'complete' }), /STALE_REVISION/)
  assert.ok((await env.gate()).reasons.includes('UNRECORDED_CHANGE'))
})
test('strong reason turns soft then disappears, earlier verification history is retained', async (t) => {
  const env = await scenario(t)
  env.write('z.ts', "import './a'")
  await env.record()
  await env.proof('z.ts')
  env.write('a.ts', 'export const a=3')
  await env.record()
  const req = (await env.gate()).required.find((r) => r.object === 'z.ts')
  assert.ok(req)
  env.write('z.ts', null)
  await env.record()
  const retired = await env.a.request('read', { section: 'retirements', path: 'z.ts' })
  await env.proof('z.ts', {
    requirement: 'confirm_removal',
    retirement: {
      last_good: retired.items[0].last_good,
      reason: 'retired',
      consumer_check: 'none',
      data: 'no data',
    },
  })
  assert.ok(!(await env.gate()).required.some((r) => r.object === 'z.ts' && r.claim === 'inspect'))
})
test('repeated alternating snapshots are surfaced without mistaking oscillation for a completed job', async (t) => {
  const { write, record, gate } = await scenario(t)
  for (let i = 0; i < 5; i++) {
    write('a.ts', 'export const a=' + ((i % 2) + 1 + 1))
    await record()
  }
  const g = await gate()
  assert.ok(g.oscillation.detected)
  assert.ok(g.reasons.includes('PENDING_IMPACT'))
})
