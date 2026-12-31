import assert from 'node:assert/strict'
import test from 'node:test'
import { sandbox } from './sandbox.mjs'

async function setup(t, files, settings) {
  const { client, write } = sandbox(t, files)
  const a = client('owner', settings)
  await a.enroll()
  const { task_id } = await a.create()
  const step = (tool, args) => a.next(task_id, tool, args)
  const diff = () => step('changes', { action: 'record', reason: 'new input' })
  const pass = (path, args) => step('evidence', { action: 'pass', paths: [path], detail: 'checked', ...args })
  const gate = () => a.request('gate', { task_id })
  return { a, client, write, task_id, step, diff, pass, gate }
}

const docs = { 'a.ts': 'export const a=1', 'guide.md': 'See a.ts' }

test('an advisory must not mask invalidation of a mandatory check on the same object', async (t) => {
  const { write, diff, gate, pass } = await setup(t, docs)
  write('guide.md', 'Read a.ts')
  await diff()
  const proof = await pass('guide.md', { inputs: ['a.ts'] })
  write('a.ts', 'export const a=2')
  await diff()
  await pass('a.ts')
  const g = await gate()
  assert.equal(g.status, 'block')
  const guide = g.required.find((x) => x.object === 'guide.md')
  assert.ok(guide.remaining.some((x) => x.type === 'invalidated' && x.via === proof.evidence_id))
  assert.ok(guide.remaining.some((x) => x.hard === false))
  await pass('guide.md')
  assert.equal((await gate()).status, 'pass')
})

test('a later optional hint cannot detach a previous proof from revocation', async (t) => {
  const { write, diff, gate, pass, step } = await setup(t, docs)
  write('guide.md', 'Read a.ts')
  await diff()
  const proof = await pass('guide.md')
  write('a.ts', 'export const a=2')
  await diff()
  await pass('a.ts')
  assert.equal((await gate()).status, 'warn')
  await step('evidence', { action: 'revoke', evidence_id: proof.evidence_id, detail: 'wrong platform' })
  assert.ok((await gate()).required.some((x) => x.object === 'guide.md'))
})

test('exhausting only the deterministic causes leaves a visible hint, never a mandatory inferred check', async (t) => {
  const { write, diff, gate, pass } = await setup(t, docs)
  write('guide.md', 'Read a.ts')
  write('a.ts', 'export const a=2')
  await diff()
  await pass('a.ts')
  const guide = (await gate()).required.find((o) => o.object === 'guide.md')
  const mandatory = guide.remaining.filter((c) => c.hard).map((c) => c.id)
  assert.ok(mandatory.length && mandatory.length < guide.remaining.length)
  await pass('guide.md', { cause_ids: mandatory })
  const g = await gate()
  assert.equal(g.status, 'warn')
  assert.ok(g.hints.some((o) => o.object === 'guide.md'))
})

test('two consumers at identical line numbers cannot exchange their cause receipts', async (t) => {
  const { write, diff, pass, gate } = await setup(t, {
    'a.ts': 'export const a=1',
    'b.ts': "import './a'",
    'c.ts': "import './a'",
  })
  write('a.ts', 'export const a=2')
  await diff()
  const b = (await gate()).required.find((x) => x.object === 'b.ts')
  await assert.rejects(pass('c.ts', { cause_ids: b.remaining.map((x) => x.id) }), /UNKNOWN_CAUSE/)
})

test('replay slices retain progress and all roots across restart with no duplicate generations', async (t) => {
  const src = { 'out.ts': "import './join'" }
  const roots = Array.from({ length: 5 }, (_, i) => 'root' + i)
  src['join.ts'] = roots.map((r) => "import './" + r + "'").join('\n')
  for (const r of roots) src[r + '.ts'] = 'export const n=0'
  const { write, a, client, diff, task_id } = await setup(t, src, { budget: 1 })
  for (const r of roots) write(r + '.ts', 'export const n=3')
  const result = await diff()
  assert.equal(result.incomplete, true)
  a.close()
  for (let i = 1; i <= 3; i++) {
    const b = client('owner')
    const args = { action: 'replay', batch_size: 2, reason: 'bounded update' }
    const p = await b.next(task_id, 'changes', args)
    assert.equal(p.incomplete, i < 3)
    assert.equal(p.progress[0].processed, Math.min(i * 2, 5))
    assert.equal(p.progress[0].total, 5)
    const g = await b.request('gate', { task_id })
    assert.equal(g.reasons.includes('PENDING_REPLAY'), i < 3)
    for (const ob of g.required) {
      assert.equal(ob.generation, 1)
      assert.equal(new Set(ob.remaining.map((x) => x.id)).size, ob.remaining.length)
    }
    if (i === 3) {
      const out = g.required.find((x) => x.object === 'out.ts')
      assert.equal(out.remaining.length, 10)
      assert.deepEqual(
        [...new Set(out.remaining.map((x) => x.root))].sort(),
        roots.map((x) => x + '.ts')
      )
    }
    b.close()
  }
})
