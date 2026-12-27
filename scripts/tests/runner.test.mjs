import assert from 'node:assert/strict'
import test from 'node:test'
import { chain, fixture } from './fixture.mjs'
import { runAutoVerify } from '../../lib/core/test-run.js'

function prepare(t) {
  const f = fixture(t, chain)
  f.store.detectTestCommand = () => ({ command: process.execPath,
    args: ['-e', 'process.exit(0)'], label: 'mock suite', source: 'fixture' })
  return f
}

test('a suite pass has its own evidence row and does not discharge stale nodes', async (t) => {
  const { store } = prepare(t)
  store.reopen(['base.js'])
  const result = await runAutoVerify(store)
  assert.equal(result.ok, true)
  assert.equal(result.verified, 0)
  assert.equal(result.remainingStale, 1)
  const row = store.readEvidence().at(-1)
  assert.equal(row.status, 'pass')
  assert.equal(row.kind, 'suite')
  assert.equal(row.revision, store.graph.revision)
  assert.equal(store.gate().status, 'block')
})

test('a command cannot certify its own edits', async (t) => {
  const { store, write } = prepare(t)
  const result = await runAutoVerify(store, 10, async () => {
    write('base.js', 'new')
    return { status: 0 }
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /changed/)
  assert.equal(store.readEvidence().at(-1).status, 'invalidated')
  assert.equal(store.gate().counts.stale, 3)
})

test('failure and timeout never become success, runs are serialized per project', async (t) => {
  const { store } = prepare(t)
  let finish
  const first = runAutoVerify(store, 10, () => new Promise(resolve => { finish = resolve }))
  const other = await runAutoVerify(store)
  assert.match(other.error, /running/)
  finish({ status: null, signal: 'SIGTERM' })
  assert.equal((await first).ok, false)
  const second = await runAutoVerify(store, 10, async () => ({ status: 2 }))
  assert.equal(second.exit, 2)
  assert.equal(store.readFailures().length, 2)
  assert.equal(store.readEvidence().at(-1).status, 'fail')
})
