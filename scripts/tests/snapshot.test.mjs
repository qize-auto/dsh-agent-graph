import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { chain, fixture } from './fixture.mjs'

test('gate detects a same-size external write without a dirty notification', (t) => {
  const { store, write, root } = fixture(t, chain)
  const file = path.join(root, 'base.js')
  const { mtime } = fs.statSync(file)
  write('base.js', 'export const v = 2')
  fs.utimesSync(file, mtime, mtime)
  assert.equal(store.gate().status, 'block')
  assert.equal(store.graph.nodes['end.js'].state, 'stale')
  const at = store.lastIndexAt
  store.gate()
  assert.equal(store.lastIndexAt, at, 'unchanged gate does not create another snapshot')
})

test('a cap is exact and a real omission cannot pass as full coverage', (t) => {
  const { store, write } = fixture(t, { 'a.py': 'a', 'b.py': 'b' }, { maxFiles: 2 })
  assert.equal(store.truncated, false)
  write('c.py', 'c')
  assert.equal(store.reindex().truncated, true)
  assert.equal(store.gate().status, 'block')
  assert.match(store.gate().reasons.join(' '), /maxFiles/)
})

test('total byte budget counts UTF-8 bytes and never admits the overflowing file', (t) => {
  const { store, write } = fixture(t, { 'a.txt': '中文' }, { maxTotalBytes: 6 })
  assert.equal(store.truncated, false)
  write('b.txt', 'text')
  assert.equal(store.reindex().files, 1)
  assert.equal(store.gate().status, 'block')
  assert.equal(store.graph.nodes['a.txt'].size, 6)
})

test('an edge cap cannot silently discard the last import', (t) => {
  const { store } = fixture(t, chain)
  store.options.maxEdges = 1
  const result = store.reindex()
  assert.ok(result.edges <= 1)
  assert.equal(result.truncated, true)
  assert.match(store.gate().reasons.join(' '), /maxEdges/)
})

test('file beyond cap becomes deferred, stays unverified and recovers without a ghost', (t) => {
  const { store, write } = fixture(t, chain)
  write('base.js', 'z'.repeat(150))
  store.options.maxFileBytes = 96
  store.reindex()
  assert.equal(store.graph.nodes['base.js'].deferred, true)
  assert.equal(store.gate().status, 'block')
  assert.equal(store.verify(['base.js']).verified, 0)
  store.options.maxFileBytes = 200
  store.reindex()
  assert.equal(store.graph.nodes['end.js'].state, 'stale')
})

test('emptying a source is a real content change', (t) => {
  const { store, write } = fixture(t, chain)
  write('base.js', '')
  assert.equal(store.reindex().changed, 1)
  assert.equal(store.graph.nodes['end.js'].state, 'stale')
})

test('a missing project directory preserves its last usable index and blocks', (t) => {
  const { store, root } = fixture(t, chain)
  fs.renameSync(root, root + '-offline')
  store.dirty = true
  assert.equal(store.gate().status, 'block')
  assert.equal(store.counts().files, 4)
  assert.equal(store.dirty, true)
})

test('versioned snapshot accepts legacy format and preserves corrupt or newer bytes', (t) => {
  const { store, open } = fixture(t, chain)
  const p = path.join(store.dir, 'graph.json')
  const old = JSON.parse(fs.readFileSync(p))
  delete old.schemaVersion
  fs.writeFileSync(p, JSON.stringify(old))
  const migrated = open()
  migrated.reindex()
  assert.equal(JSON.parse(fs.readFileSync(p)).schemaVersion, 1)
  for (const bytes of ['{', '{}', JSON.stringify({ ...old, schemaVersion: 99 }),
    JSON.stringify({ ...old, nodes: { bad: { state: 'verified' } } })]) {
    fs.writeFileSync(p, bytes)
    assert.throws(() => open(), /graph\.json/)
    assert.equal(fs.readFileSync(p, 'utf8'), bytes)
  }
})

test('a duplicate that diverges regains identity and invalidates its own consumers', (t) => {
  const { store, write } = fixture(t, { 'x.md': 'twin', 'dup.md': 'twin', 'consumer.md': 'dup.md' })
  store.backfill(['manifest'])
  assert.equal(store.graph.duplicateAliases['dup.md'], 'x.md')
  assert.ok(store.graph.edges.every(edge => store.graph.nodes[edge.from] && store.graph.nodes[edge.to]))
  write('dup.md', 'different')
  store.reindex()
  assert.equal(store.graph.duplicateAliases['dup.md'], undefined)
  assert.equal(store.graph.nodes['dup.md'].state, 'stale')
  assert.equal(store.graph.nodes['consumer.md'].state, 'stale')
})

test('a failed rebuild cannot replace the in-memory baseline or clear a retry', (t) => {
  const { store, write } = fixture(t, chain)
  const old = store.graph.nodes['base.js'].hash
  write('base.js', 'changed')
  const original = store.buildEdges
  store.buildEdges = () => { throw Error('injected parse fault') }
  assert.throws(() => store.reindex(), /injected/)
  assert.equal(store.graph.nodes['base.js'].hash, old)
  assert.equal(store.dirty, true)
  store.buildEdges = original
  assert.equal(store.gate().status, 'block')
  assert.equal(store.graph.nodes['end.js'].state, 'stale')
})

test('a deleted provider under a temporary edge cap still invalidates consumers', (t) => {
  const { store, write } = fixture(t, chain)
  store.options.maxEdges = 1
  store.reindex()
  write('base.js', null)
  assert.equal(store.gate().status, 'block')
  store.options.maxEdges = 100
  store.reindex()
  assert.equal(store.graph.nodes['middle.js'].state, 'stale')
  assert.equal(store.graph.nodes['end.js'].state, 'stale')
})

test('a deferred intermediate carries a change through to its consumers', (t) => {
  const { store, write } = fixture(t, { ...chain, 'control.js': '// control' })
  write('base.js', 'changed')
  store.options.maxFileBytes = 21
  store.reindex()
  store.options.maxFileBytes = 200
  store.reindex()
  assert.equal(store.graph.nodes['end.js'].state, 'stale')
  assert.equal(store.graph.nodes['control.js'].state, 'verified')
})

test('generated test mappings share the edge budget', t => {
  const { store } = fixture(t, { 'u.py': 'x = 1', 'tests/test_u.py': 'from u import x' })
  store.options.maxEdges = 1
  const current = store.reindex()
  assert.equal(current.edges, 1)
  assert.equal(current.truncated, true)
  assert.equal(store.gate().status, 'block')
  store.options.maxEdges = 2
  assert.equal(store.gate().status, 'pass')
})
