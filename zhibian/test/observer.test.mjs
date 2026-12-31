import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { observe } from '../observer.mjs'

test('explicit observation persists intermediate bytes and retains an honest coverage window', async (t) => {
  const { client, write } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create()
  const outputs = []
  const onEvent = (r) => {
    outputs.push(r)
    if (r.event === 'started') write('a.ts', 'export const a=200')
    if (r.event === 'changed' && r.round === 1) write('a.ts', 'export const a=1')
  }
  const report = await observe(
    a.api,
    { task_id, interval: 100, rounds: 2, reason: 'local editing session' },
    onEvent
  )
  assert.equal(report.recorded, 2)
  assert.ok(report.unobserved_intervals_possible)
  const saved = outputs.filter((x) => x.event === 'changed')
  const list = await a.request('read', { section: 'checkpoints' })
  const intermediate = list.items.find((c) => c.checkpoint_id === saved[0].after_checkpoint)
  const latest = list.items.find((c) => c.checkpoint_id === saved[1].after_checkpoint)
  assert.notEqual(intermediate.snapshot_id, latest.snapshot_id)
  assert.ok(
    (await a.request('gate', { task_id })).required.some((x) => x.generation === 2 && x.object === 'c.ts')
  )
  const trace = await a.request('audit', { action: 'trace', task_id })
  assert.equal(trace.records.length, 2)
})
test('observer stops before writing after handing off authority, preserves current source', async (t) => {
  const { client, write, root } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create()
  const b = client('A')
  const report = await observe(
    a.api,
    { task_id, rounds: 2, interval: 100, reason: 'ownership test' },
    async (r) => {
      if (r.event === 'started') {
        await b.next(task_id, 'claim', { action: 'release' })
        write('a.ts', 'export const a=6')
      }
    }
  )
  assert.equal(report.recorded, 0)
  assert.equal(report.reason, 'AUTHORITY_CHANGED')
  assert.equal(fs.readFileSync(path.join(root, 'a.ts'), 'utf8'), 'export const a=6')
})
