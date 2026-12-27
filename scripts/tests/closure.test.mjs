import assert from 'node:assert/strict'
import test from 'node:test'
import { invalidate, downstream, reverseEdges } from '../../lib/core/dependents.js'

// Independent fixed-point reference. No production adjacency list, queue or classifier.
function oracle(edges, starts, hard) {
  const found = new Set(starts)
  let before
  do {
    before = found.size
    for (const { from, to, provenance } of edges) {
      if (found.has(to) && (!hard || provenance === 'static')) found.add(from)
    }
  } while (before !== found.size)
  for (const start of starts) found.delete(start)
  return found
}

test('256 reproducible graphs agree with fixed point for reachability and evidence strength', () => {
  for (let seed = 1; seed <= 256; seed++) {
    let state = seed
    const draw = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32
    const names = Array.from({ length: 3 + seed % 30 }, (_, i) => 'n' + i)
    const choose = () => names[Math.floor(draw() * names.length)]
    const edges = Array.from({ length: Math.floor(draw() * names.length * 5) },
      () => ({ from: choose(), to: choose(), provenance: draw() < 0.6 ? 'static' : 'inferred' }))
    const roots = [...new Set([choose(), choose()])]
    const all = oracle(edges, roots, false)
    const hard = oracle(edges, roots, true)
    for (const order of [edges, [...edges].reverse()]) {
      const nodes = Object.fromEntries(names.map((n) => [n, { state: 'verified' }]))
      assert.deepEqual(new Set(downstream(reverseEdges(order), roots).keys()), all, 'seed ' + seed)
      invalidate(nodes, order, [], roots, [], [])
      for (const rel of names) {
        assert.equal(nodes[rel].state === 'stale', all.has(rel), 'state ' + seed + rel)
        assert.equal(nodes[rel].invalidatedByProvenance === 'static', hard.has(rel), 'strength ' + seed + rel)
      }
    }
  }
})
