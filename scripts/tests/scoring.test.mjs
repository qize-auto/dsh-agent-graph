import assert from 'node:assert/strict'
import test from 'node:test'
import { scoreHistory, parseLog } from '../history-score.mjs'

test('primary score fixes the first trigger, includes misses and reports review burden', () => {
  const nodes = Object.fromEntries(['left','right','extra','miss'].map(k => [k, { kind: 'code' }]))
  nodes.config = { kind: 'config' }
  const edges = [
    { from: 'left', to: 'right', provenance: 'static' },
    { from: 'extra', to: 'right', provenance: 'inferred' },
  ]
  const commits = [['left','right'], ['right','left'], ['left','miss'], ['left','config']]
  const result = scoreHistory({ nodes, edges }, commits)
  assert.equal(result.allCommits, 4)
  assert.equal(result.zeroHits, 3)
  assert.equal(result.firstRecall, 0.25)
  assert.equal(result.firstCodeRecall, 0.333)
  assert.equal(result.firstPrecision, 0.5)
  assert.equal(result.firstCandidates, 2)
  assert.equal(result.meanRecallAll, 1)
  assert.equal(result.coupledCommits, 2)
  assert.equal(result.meanRecallAllCommits, 0.5)
})

test('empty denominators have no score', () => {
  const result = scoreHistory({ nodes: {}, edges: [] }, [['unindexed']])
  assert.equal(result.allCommits, 0)
  assert.equal(result.firstRecall, null)
  assert.equal(result.firstPrecision, null)
})

test('git path parser preserves spaces, Unicode and newlines', () => {
  const id = 'a'.repeat(40)
  const log = '\0' + id + '\0\n 空 白.js\0with\nnewline.py\0\0\0' + id + '\0\nmod.py\0'
  assert.deepEqual(parseLog(log), [[' 空 白.js', 'with\nnewline.py'], ['mod.py']])
})
