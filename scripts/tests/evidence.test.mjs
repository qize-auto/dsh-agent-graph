import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { chain, fixture } from './fixture.mjs'

test('stale review cannot approve a newer dependency with an unchanged consumer hash', (t) => {
  const { store, write } = fixture(t, chain)
  const revision = store.graph.revision
  write('base.js', 'changed')
  const result = store.verify(['end.js'], { revision })
  assert.equal(result.ok, false)
  assert.equal(result.verified, 0)
  assert.equal(store.graph.nodes['end.js'].state, 'stale')
  assert.equal(store.verify(['end.js'], { revision }).ok, false)
  assert.equal(store.verify(['end.js'], { revision: store.graph.revision }).verified, 1)
})

test('same-turn verification refreshes external edits before accepting evidence', (t) => {
  const { store, write } = fixture(t, chain)
  write('base.js', 'changed')
  store.dirty = true
  assert.equal(store.verify(['base.js']).verified, 0)
  assert.equal(store.gate().status, 'block')
})

test('verification is all or nothing on unknown paths and de-duplicates names', (t) => {
  const { store } = fixture(t, chain)
  store.reopen(['base.js'])
  assert.equal(store.verify(['base.js', 'gone.js']).verified, 0)
  assert.equal(store.graph.nodes['base.js'].state, 'stale')
  assert.equal(store.verify(['base.js', 'base.js']).verified, 1)
})

test('evidence write failure never clears stale nodes, including through confirmation', (t) => {
  const { store, open } = fixture(t, chain)
  store.reopen(['base.js', 'middle.js'])
  fs.renameSync(store.evidencePath(), store.evidencePath() + '.bak')
  fs.mkdirSync(store.evidencePath())
  assert.equal(store.verify(['base.js', 'middle.js']).ok, false)
  assert.equal(store.confirmNode('base.js').ok, false)
  assert.equal(store.gate().counts.stale, 2)
  assert.equal(open().gate().counts.stale, 2)
})

test('an unsuccessful graph commit leaves the prior states intact', (t) => {
  const { store, open } = fixture(t, chain)
  store.reopen(['middle.js'])
  store.save = () => { throw Error('simulated write failure') }
  assert.equal(store.verify(['middle.js']).ok, false)
  assert.equal(store.gate().status, 'block')
  assert.equal(open().gate().status, 'block')
})

test('passing evidence includes content, reviewed revision and human context', (t) => {
  const { store } = fixture(t, chain)
  store.reopen(['base.js'])
  const revision = store.graph.revision
  const result = store.verify(['base.js'], { revision, actor: 'reviewer', detail: 'checked unit 42' })
  const row = store.evidenceFor('base.js').at(-1)
  assert.equal(result.ok, true)
  assert.equal(row.hash, store.graph.nodes['base.js'].hash)
  assert.ok(row.revision && row.revision === revision)
  assert.equal(row.detail, 'checked unit 42')
  assert.equal(row.actor, 'reviewer')
  assert.notEqual(store.graph.revision, revision)
})

test('outdated store cannot pass or overwrite a newer review', (t) => {
  const { store, open } = fixture(t, chain)
  const other = open()
  store.reopen(['base.js'])
  assert.equal(other.gate().status, 'block')
  assert.equal(other.verify(['middle.js']).ok, false)
  assert.equal(open().gate().status, 'block')
})

test('version lock audit reads current bytes and includes provenance and state drift', (t) => {
  const { store, write } = fixture(t, chain)
  store.createVersionLock()
  store.reopen(['base.js'])
  assert.ok(store.auditVersionLock().summary.drift > 0)
  store.verify(['base.js'])
  store.graph.edges[0].provenance = 'inferred'
  store.save()
  assert.ok(store.auditVersionLock().summary.drift > 0)
  write('base.js', 'change without notification')
  assert.equal(store.auditVersionLock().summary.filesChanged, 1)
})

test('unknown lock formats and foreign-project locks are rejected', (t) => {
  const { store } = fixture(t, chain)
  const { lock } = store.createVersionLock()
  for (const extra of [{ version: 99 }, { project: 'some-other-project' }]) {
    fs.writeFileSync(path.join(store.dir, 'version-lock.json'), JSON.stringify({ ...lock, ...extra }))
    assert.equal(store.auditVersionLock().ok, false)
  }
})
