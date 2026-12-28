import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Ledger } from '../store.mjs'
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'z-ledger-'))
  const state = path.join(dir, 'db'),
    l = new Ledger(state, true)
  t.after(() => {
    l.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, state, l }
}
test('rollback covers state, content, operation and event chain', (t) => {
  const { l } = fixture(t)
  assert.throws(
    () =>
      l.commit('A', 'op1', { a: 1 }, (s) => {
        s.tasks.test = { value: 1 }
        l.put(Buffer.from('original content'))
        throw Error('simulated failure')
      }),
    /simulated/
  )
  assert.equal(l.data().tasks.test, undefined)
  assert.equal(l.audit().events, 0)
  assert.equal(l.audit().objects, 0)
  l.commit('A', 'op1', { a: 1 }, (s) => {
    s.tasks.test = { value: 2 }
    return { value: 2 }
  })
  const replay = l.commit('B', 'op1', { a: 1 }, () => assert.fail('must not replay the effect'))
  assert.equal(replay.value, 2)
  assert.equal(l.audit().events, 1)
})
test('detects damaged saved bytes and invalid projection', (t) => {
  const { l, state } = fixture(t)
  l.commit('A', 'op', { x: 1 }, () => ({ key: l.put(Buffer.from('hello')) }))
  assert.equal(l.audit().valid, true)
  const db = new DatabaseSync(path.join(state, 'zhibian.sqlite'))
  db.exec("UPDATE objects SET bytes=x'00'")
  assert.equal(l.audit().valid, false)
  db.exec("UPDATE head SET value='{}'")
  assert.throws(() => l.data(), /INTEGRITY/)
  db.close()
})
test('additive ledger and idempotency cannot replace the original action', (t) => {
  const { l, state } = fixture(t)
  l.commit('A', 'key', { a: 1 }, () => ({ ok: true }))
  assert.throws(() => l.commit('A', 'key', { a: 2 }, () => ({ ok: true })), /IDEMPOTENCY_CONFLICT/)
  const db = new DatabaseSync(path.join(state, 'zhibian.sqlite'))
  assert.throws(() => db.exec('DELETE FROM events'), /immutable/)
  db.close()
  assert.equal(l.audit().events, 1)
})

test('large object sets keep event receipts bounded, referenced content remains fully checked', (t) => {
  const { l } = fixture(t)
  const size = 12000
  l.commit('reviewer', 'many', { tool: 'checkpoint' }, () => {
    for (let i = 0; i < size; i++) l.put(Buffer.from('blob-' + i))
    return { count: size }
  })
  const entry = l.history({ op_id: 'many' }).items[0]
  assert.ok(JSON.stringify(entry).length < 26000)
  assert.equal(entry.object_count, size)
  assert.ok(l.audit().valid)
  l.db.prepare('DELETE FROM objects WHERE hash=?').run(entry.object_index)
  assert.equal(l.audit().valid, false)
})
