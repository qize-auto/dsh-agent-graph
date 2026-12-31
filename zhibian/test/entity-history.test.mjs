import assert from 'node:assert/strict'
import test from 'node:test'
import { sandbox } from './sandbox.mjs'

async function scenario(t, src, options) {
  const { client, write } = sandbox(t, src)
  const a = client('maintainer', options)
  await a.enroll()
  const { task_id } = await a.create()
  const record = (reason) => a.next(task_id, 'changes', { action: 'record', reason })
  const retired = async () => (await a.request('read', { section: 'retirements' })).items
  const verify = (r, task = task_id, explicit = true) =>
    a.next(task, 'evidence', {
      action: 'pass',
      paths: [r.path],
      requirement: 'confirm_removal',
      detail: 'retirement inspected',
      retirement: {
        ...(explicit ? { id: r.id } : {}),
        last_good: r.last_good,
        reason: 'replaced',
        consumer_check: 'consumers checked',
        data: 'no persisted data',
      },
    })
  return { a, task_id, write, record, retired, verify, gate: () => a.request('gate', { task_id }) }
}

test('repeated deletion of the same name needs a distinct review for each historical entity', async (t) => {
  const { write, record, gate, retired, verify } = await scenario(t)
  write('d.ts', null)
  await record('old entity removed')
  write('d.ts', 'export const replacement = 9')
  await record('old name reused')
  write('d.ts', null)
  await record('replacement removed')
  const [first, second] = await retired()
  assert.notEqual(first.last_good, second.last_good)
  await assert.rejects(verify(second, undefined, false), /AMBIGUOUS_RETIREMENT/)
  await assert.rejects(verify({ ...second, id: first.id }), /WRONG_BASELINE/)
  await verify(second)
  assert.equal((await gate()).status, 'block')
  assert.deepEqual(
    (await retired()).map((x) => x.status),
    ['pending', 'reviewed']
  )
  await verify(first)
  assert.equal((await gate()).status, 'pass')
})

test('deletion seen by another task has its own review against the same original', async (t) => {
  const { a, write, record, retired, verify } = await scenario(t)
  const other = await a.create({ goal: 'earlier owner' })
  write('d.ts', 'export const d = 9')
  await a.next(other.task_id, 'changes', { action: 'record', reason: 'earlier work' })
  write('d.ts', null)
  await record('remove known object')
  const [row] = await retired()
  await verify(row)
  assert.equal((await a.request('gate')).status, 'block')
  await verify(row, other.task_id)
  assert.equal((await a.request('gate')).status, 'pass')
  assert.equal((await retired())[0].history.filter((x) => x.evidence_id).length, 2)
})

test('a late replay reaching an already removed consumer attaches to the removal review', async (t) => {
  const { a, write, record, task_id, gate, retired, verify } = await scenario(t, undefined, { budget: 1 })
  write('a.ts', 'export const a=2')
  assert.ok((await record('first input')).incomplete)
  write('c.ts', null)
  await record('remove last consumer')
  await a.next(task_id, 'changes', { action: 'replay', reason: 'complete all roots' })
  const rows = (await gate()).required.filter((x) => x.object === 'c.ts')
  assert.deepEqual(
    rows.map((x) => x.claim),
    ['confirm_removal']
  )
  assert.ok(rows[0].remaining.some((x) => x.root === 'a.ts'))
  await verify((await retired())[0])
})

test('a move and concurrent reuse of the old name separate bindings, including after a restart', async (t) => {
  const { a, record, write, gate } = await scenario(t, {
    'old.ts': 'export const name=1',
    'first.ts': "import {name} from './old'",
    'second.ts': 'export const n=2',
  })
  write('new.ts', 'export const name=1')
  write('old.ts', 'export const name=3')
  write('second.ts', "import {name} from './new'")
  const preview = await a.request('changes')
  assert.equal(preview.transitions[0].kind, 'old_name_reused')
  const saved = await record('same content in new location')
  a.close()
  const { items } = await a.request('read', { section: 'transitions', path: 'old.ts' })
  assert.equal(items[0].delta, saved.delta)
  assert.deepEqual(items[0].destinations, ['new.ts'])
  assert.deepEqual(items[0].former_consumers, ['first.ts'])
  assert.deepEqual(items[0].new_consumers, ['second.ts'])
  assert.notEqual(items[0].old_version, items[0].current_version)
  assert.equal(items[0].identity_confirmed, false)
  const required = (await gate()).required.map((o) => o.object).sort()
  assert.deepEqual(required, ['first.ts', 'new.ts', 'old.ts', 'second.ts'])
})

test('duplicates and identical boilerplate never imply a confirmed rename', async (t) => {
  const { a, write } = await scenario(t, { 'old.ts': 'export const n=1', 'keep.ts': 'export const n=1' })
  write('old.ts', null)
  write('x.ts', 'export const n=1')
  write('y.ts', 'export const n=1')
  const diff = await a.request('changes')
  assert.equal(diff.transitions[0].kind, 'ambiguous')
  assert.deepEqual(diff.transitions[0].destinations, ['x.ts', 'y.ts'])
  assert.equal(diff.transitions[0].identity_confirmed, false)
})
