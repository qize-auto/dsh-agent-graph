import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { sandbox } from './sandbox.mjs'

async function setup(t, fields = {}) {
  const env = sandbox(t)
  const a = env.client()
  await a.enroll()
  const { task_id } = await a.create(fields)
  const step = (tool, data) => a.next(task_id, tool, data)
  const record = () => step('changes', { action: 'record', reason: 'actual diff' })
  const proof = (path, options = {}) =>
    step('evidence', { action: 'pass', paths: [path], detail: 'line by line check', ...options })
  const gate = () => a.request('gate', { task_id })
  return { ...env, a, task_id, proof, record, step, gate }
}
test('reverse invalidation walks a proof chain across files without reverse import edges', async (t) => {
  const { write, record, proof, gate, step } = await setup(t, { criteria: ['total is stable'] })
  write('a.ts', 'export const a=2')
  await record()
  const a = await proof('a.ts')
  const b = await proof('b.ts', { depends_on: [a.evidence_id] })
  const c = await proof('c.ts', { depends_on: [b.evidence_id] })
  await proof('@task', { requirement: 'total is stable', depends_on: [c.evidence_id] })
  assert.equal((await gate()).status, 'pass')
  await step('evidence', { action: 'revoke', evidence_id: a.evidence_id, detail: 'benchmark was invalid' })
  assert.deepEqual((await gate()).required.map((x) => x.object).sort(), ['@task', 'a.ts', 'b.ts', 'c.ts'])
  await assert.rejects(proof('c.ts', { depends_on: [b.evidence_id] }), /STALE_EVIDENCE/)
})
test('failure reopens an earlier promise and cannot be hidden by an unrelated pass or changed environment', async (t) => {
  const { gate, proof } = await setup(t, { criteria: ['empty page clears'] })
  await proof('@task', { requirement: 'empty page clears' })
  const failed = await proof('c.ts', {
    action: 'fail',
    method: 'browser',
    environment: 'edge',
    violates: ['empty page clears'],
    detail: 'old result visible',
  })
  const result = await gate()
  assert.ok(result.required.some((r) => r.object === '@task' && r.state === 'reopened'))
  await assert.rejects(
    proof('c.ts', { retests: [failed.evidence_id], method: 'browser', environment: 'chrome' }),
    /RETEST_SCOPE/
  )
  await assert.rejects(proof('c.ts'), /RETEST_REQUIRED/)
  await proof('c.ts', { retests: [failed.evidence_id], method: 'browser', environment: 'edge' })
  await proof('@task', { requirement: 'empty page clears' })
  assert.equal((await gate()).status, 'pass')
})
test('a partial proof is invalidated together with all covered roots on an input change', async (t) => {
  const { gate, write, record, proof } = await setup(t)
  write('b.ts', "import './a';import './d'")
  write('d.ts', 'export const d=2')
  write('a.ts', 'export const a=2')
  await record()
  const req = async () => {
    const entry = (await gate()).required.find((x) => x.object === 'c.ts')
    assert.ok(entry, 'the converging consumer must stay pending while any independent cause remains')
    assert.ok(
      entry.remaining.some((c) => c.root === 'd.ts'),
      'independent cause d.ts must remain'
    )
    return entry
  }
  const old = (await req()).remaining.filter((x) => x.root === 'a.ts').map((c) => c.id)
  assert.ok(old.length)
  await proof('c.ts', { cause_ids: old })
  assert.ok(!(await req()).remaining.some((c) => old.includes(c.id)))
  write('b.ts', "import './a';import './d';export const value=1")
  await record()
  assert.ok((await req()).remaining.some((c) => old.includes(c.id)))
})
test('independent changes are not silently attributed to the task, no scope widening by omission', async (t) => {
  const { gate, write, record, proof } = await setup(t, { paths: ['a.ts'] })
  write('d.ts', 'export const d=0')
  await record()
  const view = await gate()
  assert.ok(view.outside_scope.includes('d.ts'))
  await proof('d.ts')
  assert.equal((await gate()).status, 'block')
})
test('an index-only change opens a specific obligation even after restoring working bytes', async (t) => {
  const { root, write, client } = sandbox(t)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.hooksPath=',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=f@example.invalid',
        ...args,
      ],
      { cwd: root, windowsHide: true }
    )
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'base')
  const a = client()
  await a.enroll()
  const { task_id } = await a.create()
  write('a.ts', 'export const a=0')
  git('add', 'a.ts')
  write('a.ts', 'export const a=1')
  const c = await a.next(task_id, 'changes', { action: 'record', reason: 'staged elsewhere' })
  assert.ok(c.changes.some((o) => o.path === 'a.ts' && o.layer === 'index'))
  assert.ok(
    (await a.request('gate', { task_id })).required.some(
      (o) => o.object === 'a.ts' && o.claim === 'inspect_index'
    )
  )
})
test('multiple tasks: independent completion is scoped and the project remains blocked', async (t) => {
  const { a, step, gate, proof } = await setup(t, { criteria: ['one'] })
  await a.create({ criteria: ['two'] })
  await proof('@task', { requirement: 'one' })
  const result = await gate()
  assert.equal(result.status, 'pass')
  assert.equal(result.global_status, 'block')
  assert.equal((await step('task', { action: 'complete' })).status, 'done')
  assert.equal((await a.request('gate')).status, 'block')
})

test('a single atomic proof batch has independent per-path lifetimes and whole-batch revocation', async (t) => {
  const { write, record, step, gate, a, task_id } = await setup(t)
  write('a.ts', 'export const a=8')
  await record()
  const paths = ['a.ts', 'b.ts', 'c.ts']
  const result = await step('evidence', {
    action: 'pass',
    paths,
    detail: 'verified each case',
    details: Object.fromEntries(paths.map((p) => [p, p + ' tested'])),
  })
  assert.equal(result.evidence_ids.length, 3)
  write('b.ts', "import './a';export const b=3")
  await record()
  assert.deepEqual((await gate()).required.map((x) => x.object).sort(), ['b.ts', 'c.ts'])
  const rows = await a.request('evidence', { action: 'list', task_id })
  assert.equal(rows.items.filter((x) => x.batch_id === result.evidence_id && !x.invalidated).length, 1)
  await step('evidence', { action: 'revoke', evidence_id: result.evidence_id, detail: 'whole run untrusted' })
  assert.deepEqual((await gate()).required.map((x) => x.object).sort(), paths)
})
