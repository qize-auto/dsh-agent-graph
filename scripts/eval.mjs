/**
 * P3 self-evaluation harness: builds a synthetic A->B->C project with a decoy
 * node, applies an upstream change, and scores the graph's impact analysis
 * against a known ground truth.
 *
 * Run: node scripts/eval.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProjectStore } from '../lib/core/graph.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-graph-eval-'))
const project = path.join(root, 'project')
const dataDir = path.join(root, 'data')
fs.mkdirSync(project, { recursive: true })

const files = {
  'spec.md': '# spec v1\n\nnet revenue = paid - refunds\ncurrency CNY\n',
  'table.md': '# table\n\ncomputed from spec.md\n',
  'report.md': '# report\n\ncites table.md\n',
  'appendix.md': '# appendix\n\nmethodology from spec.md\n',
  'ops-dashboard.md': '# ops\n\nheadcount only, unrelated\n',
}
for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(project, name), content)

const options = { maxFiles: 100, maxFileBytes: 262144, maxTotalBytes: 1 << 24, maxEdges: 2000, autoIndex: true }
const store = new ProjectStore(project, dataDir, options)
store.reindex()
store.verify(Object.keys(store.graph.nodes))
const baselineGate = store.gate().status

// Ground truth for c1-like change: spec is the premise; table/report/appendix
// are downstream; ops-dashboard must NOT be reopened.
const truth = {
  direct: ['table.md', 'appendix.md'],
  transitive: ['report.md'],
  unaffected: ['ops-dashboard.md'],
}

// Change the premise.
fs.writeFileSync(path.join(project, 'spec.md'), '# spec v2\n\nnet revenue = booked - refunds\ncurrency CNY + USD\n')
const reindex = store.reindex()
const impact = store.impact('spec.md', 3)
const predicted = new Set([impact.path, ...impact.direct, ...impact.transitive])

const directHit = truth.direct.filter((p) => impact.direct.includes(p)).length / truth.direct.length
const transHit = truth.transitive.filter((p) => impact.transitive.includes(p)).length / truth.transitive.length
const icr = 0.3 * directHit + 0.7 * transHit
const reopened = [...predicted].filter((p) => p !== 'spec.md')
const falseReopen = reopened.filter((p) => !truth.direct.includes(p) && !truth.transitive.includes(p))
const ftr = reopened.length ? falseReopen.length / reopened.length : 0
const stale = Object.values(store.graph.nodes).filter((n) => n.state === 'stale').map((n) => n.rel)
const missedStale = [...truth.direct, ...truth.transitive].filter((p) => !stale.includes(p)).length
const rer = missedStale / (truth.direct.length + truth.transitive.length)
const decoyReopened = reopened.includes('ops-dashboard.md')

const blocked = store.gate().status === 'block'
store.verify([...truth.direct, ...truth.transitive, 'spec.md'])
const finalGate = store.gate().status

const result = {
  project: path.basename(project),
  change: { artifact: 'spec.md', changed: reindex.changed, stale: reindex.stale },
  truth,
  predicted: { direct: impact.direct, transitive: impact.transitive },
  metrics: {
    icr: Number(icr.toFixed(3)),
    ftr: Number(ftr.toFixed(3)),
    rer: Number(rer.toFixed(3)),
    decoyReopened,
    baselineGate,
    finalGate,
  },
  pass: baselineGate === 'pass' && blocked && icr === 1 && ftr <= 0.1 && rer === 0 && !decoyReopened && finalGate === 'pass',
}
console.log(JSON.stringify(result, null, 2))
if (!result.pass) process.exitCode = 1
