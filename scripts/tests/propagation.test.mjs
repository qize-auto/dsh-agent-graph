import assert from 'node:assert/strict'
import test from 'node:test'
import { chain, fixture } from './fixture.mjs'

test('removing a dependency reopens live consumers across the old graph', (t) => {
  const { store, write, open } = fixture(t, chain)
  write('base.js', null)
  assert.equal(store.reindex().removed, 1)
  const persisted = open()
  assert.equal(persisted.graph.nodes['base.js'], undefined)
  assert.equal(persisted.graph.nodes['middle.js'].invalidatedBy, 'base.js')
  assert.equal(persisted.graph.nodes['end.js'].state, 'stale')
  assert.equal(persisted.graph.nodes['control.js'].state, 'verified')
  assert.equal(persisted.gate().status, 'block')
  assert.equal(persisted.verify(['middle.js', 'end.js']).verified, 2)
  assert.equal(persisted.gate().status, 'pass')
})

test('renaming a provider cannot hide an unchanged importer', (t) => {
  const { store, write } = fixture(t, chain)
  write('new.js', chain['base.js'])
  write('base.js', null)
  store.reindex()
  assert.equal(store.graph.nodes['middle.js'].state, 'stale')
  assert.equal(store.graph.nodes['new.js'].state, 'unverified')
  assert.equal(store.gate().status, 'block')
})

test('a second premise change crosses a still stale intermediate', (t) => {
  const { store, write } = fixture(t, chain)
  write('base.js', 'export const v = 2')
  store.reindex()
  store.verify(['base.js', 'end.js'])
  write('base.js', 'export const v = 3')
  store.reindex()
  assert.equal(store.graph.nodes['end.js'].state, 'stale')
})

test('a soft prefix stays advisory even when the final edge is an import', (t) => {
  const { store, write } = fixture(t, { ...chain, 'middle.js': '// see base.js' })
  store.gateStrictInferred = false
  write('base.js', 'export const v = 2')
  store.reindex()
  store.verify(['base.js'])
  assert.equal(store.gate().counts.softStale, 2)
  assert.equal(store.gate().status, 'warn')
  store.gateStrictInferred = true
  assert.equal(store.gate().status, 'block')
})

test('a longer static path wins over a direct hint independent of order', (t) => {
  const { store, write } = fixture(t, { ...chain, 'end.js': "// base.js\nimport './middle.js'" })
  store.gateStrictInferred = false
  write('base.js', 'changed')
  store.reindex()
  store.verify(['base.js', 'middle.js'])
  assert.equal(store.gate().status, 'block')
  assert.equal(store.graph.nodes['end.js'].invalidatedBy, 'middle.js')
})

test('new hard evidence upgrades a pending hint and never downgrades on a later hint', (t) => {
  const { store, write } = fixture(t, { ...chain, 'end.js': "// control.js\nimport './middle.js'" })
  store.gateStrictInferred = false
  write('control.js', 'changed')
  store.reindex()
  assert.equal(store.gate().counts.softStale, 1)
  write('base.js', 'changed')
  store.reindex()
  write('control.js', 'changed again')
  store.reindex()
  assert.equal(store.graph.nodes['end.js'].invalidatedByProvenance, 'static')
})

test('cycles exclude the trigger, no duplicate paths, and explicit depth remains bounded', (t) => {
  const { store } = fixture(t, { ...chain, 'base.js': "import './end.js'" })
  const impact = store.impact('base.js')
  assert.deepEqual(impact.transitive, ['end.js'])
  assert.equal(impact.total, 3)
  assert.equal(store.impact('base.js', 1).total, 2)
})

test('default impact and stale traversal cover paths longer than eight edges', (t) => {
  const files = { 'm0.js': 'export default 0' }
  for (let i = 1; i <= 15; i++) files['m' + i + '.js'] = "import './m" + (i - 1) + ".js'"
  const { store, write } = fixture(t, files)
  write('m0.js', 'changed')
  store.reindex()
  assert.equal(store.counts().stale, 16)
  assert.equal(store.impact('m0.js').total, 16)
  assert.equal(store.impact('m0.js', 8).total, 9)
})

test('manual reopening blocks even with advisory hints, name-only tests stay advisory', (t) => {
  const { store, write } = fixture(t, { ...chain, 'base.test.js': '// no imports' })
  store.gateStrictInferred = false
  store.reopen(['control.js'])
  assert.equal(store.gate().status, 'block')
  store.verify(['control.js'])
  write('base.js', 'changed')
  store.reindex()
  store.verify(['base.js', 'middle.js', 'end.js'])
  assert.equal(store.gate().status, 'warn')
})

test('independent co-change history alone does not block completion', (t) => {
  const { store, write } = fixture(t, chain)
  store.gateStrictInferred = false
  store.graph.edges.push({ from: 'control.js', to: 'base.js', type: 'co-change', provenance: 'git-cochange' })
  write('base.js', 'changed')
  store.reindex()
  store.verify(['base.js', 'middle.js', 'end.js'])
  assert.equal(store.gate().status, 'warn')
})
