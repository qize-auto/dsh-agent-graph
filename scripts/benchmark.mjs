// A reproducible edit workload. Run on a quiet machine, compare equal inputs.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { performance } from 'node:perf_hooks'
import { ProjectStore } from '../lib/core/graph.js'

const size = 900
const runs = 7
const limit = Number(process.env.AG_INDEX_BUDGET_MS || 2000)
if (!(limit > 0 && Number.isFinite(limit))) throw Error('AG_INDEX_BUDGET_MS must be positive')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-perf-'))
const root = path.join(tmp, 'tree')
fs.mkdirSync(root)
try {
  // Standard-library misses exercise module resolution; the chain has a known closure.
  const write = (i, revision) => fs.writeFileSync(path.join(root, 'm' + i + '.py'),
    'import os\nimport sys\nfrom pathlib import Path\n' +
    (i ? 'from m' + (i - 1) + ' import value as prev\n' : '') +
    'value = ' + revision + '\n' + '# filler text\n'.repeat(50))
  for (let i = 0; i < size; i++) write(i, 0)
  const store = new ProjectStore(root, path.join(tmp, 'index'), {
    maxFiles: size + 1, maxEdges: 20000, maxFileBytes: 262144, maxTotalBytes: 32 * 1024 * 1024,
  })
  const cold = store.reindex()
  assert.equal(cold.files, size)
  assert.equal(cold.edges, size - 1)
  const times = []
  for (let rev = 1; rev <= runs; rev++) {
    const verified = store.verify(Object.keys(store.graph.nodes))
    assert.equal(verified.verified, size)
    write(0, rev)
    const start = performance.now()
    const index = store.reindex()
    times.push(Math.round(performance.now() - start))
    assert.equal(index.changed, 1)
    assert.equal(index.stale, size)
    assert.equal(index.edges, size - 1)
    assert.equal(index.truncated, false)
  }
  const sorted = times.slice().sort((a, b) => a - b)
  const median = sorted[Math.floor(runs / 2)]
  const p95 = sorted[Math.ceil(runs * 0.95) - 1]
  console.log(JSON.stringify({ node: process.version, platform: process.platform,
    size, runs, coldMs: cold.ms, times, median, p95, limit, pass: p95 < limit }, null, 2))
  if (p95 >= limit) process.exitCode = 1
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
