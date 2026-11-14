/**
 * Per-test-file execution coverage vs static tests mapping.
 *
 * For each Python test file:
 *  - run it alone under coverage.py
 *  - execution set = src files with covered lines
 *  - static set = tests-edge targets + static import closure
 *  - report precision/recall per test file and aggregate
 *
 * Usage: node scripts/per-test-coverage.mjs <repo> [report.md]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { ProjectStore, isTestFile } from '../lib/core/graph.js'
import { defaultReportPath } from './report-path.mjs'

const repo = process.argv[2]
if (!repo) {
  console.error('usage: node scripts/per-test-coverage.mjs <repo> [report.md]')
  process.exit(2)
}
const outPath = process.argv[3] || defaultReportPath('27-per-test-coverage.md')
const repoAbs = path.resolve(repo)
const sourceDir = fs.existsSync(path.join(repoAbs, 'src')) ? 'src' : ''

const store = new ProjectStore(repoAbs, path.join(os.tmpdir(), 'agent-graph-per-test', String(Date.now())), {
  maxFiles: 5000,
  maxFileBytes: 524288,
  maxTotalBytes: 128 * 1024 * 1024,
  maxEdges: 40000,
  autoIndex: true,
})
store.reindex()
const adjacency = new Map()
for (const edge of store.graph.edges) {
  if (!(edge.provenance === 'static' || edge.type === 'imports')) continue
  if (!adjacency.has(edge.from)) adjacency.set(edge.from, [])
  adjacency.get(edge.from).push(edge.to)
}
const testFiles = Object.keys(store.graph.nodes)
  .filter((rel) => isTestFile(rel) && rel.endsWith('.py'))
  .sort()

const rc = path.join(os.tmpdir(), 'ag-per-test.rc')
fs.writeFileSync(rc, '[run]\nparallel = false\nbranch = false\n')

const rows = []
let tp = 0
let fp = 0
let fn = 0
for (const testRel of testFiles) {
  const direct = new Set(
    store.graph.edges
      .filter((edge) => edge.from === testRel && (edge.type === 'verifies' || edge.provenance === 'static'))
      .map((edge) => edge.to),
  )
  const staticSet = new Set(direct)
  const queue = [...direct]
  while (queue.length) {
    const current = queue.shift()
    for (const dep of adjacency.get(current) || []) {
      if (staticSet.has(dep)) continue
      staticSet.add(dep)
      queue.push(dep)
    }
  }
  const staticSrc = new Set([...staticSet].filter((rel) => rel.startsWith(`${sourceDir}/`) && rel.endsWith('.py')))
  const dataFile = path.join(os.tmpdir(), `ag-per-test-${Date.now()}-${Math.random().toString(16).slice(2)}.data`)
  const jsonFile = dataFile + '.json'
  let executed = new Set()
  let error = null
  try {
    execFileSync('python', ['-m', 'coverage', 'run', '--rcfile', rc, '--data-file', dataFile, '--source', sourceDir || '.', '-m', 'pytest', testRel, '-q'], {
      cwd: repoAbs,
      env: { ...process.env, PYTHONPATH: path.join(repoAbs, sourceDir) },
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    })
  } catch (err) {
    error = `pytest exit ${err.status ?? 'unknown'}`
  }
  try {
    execFileSync('python', ['-m', 'coverage', 'json', '--rcfile', rc, '--data-file', dataFile, '-o', jsonFile], {
      cwd: repoAbs, encoding: 'utf8', timeout: 30000, windowsHide: true,
    })
    const report = JSON.parse(fs.readFileSync(jsonFile, 'utf8'))
    executed = new Set(
      Object.entries(report.files || {})
        .filter(([key, value]) => key && value.summary && value.summary.covered_lines > 0)
        .map(([key]) => key.replace(/\\/g, '/'))
        .filter((key) => key.startsWith(`${sourceDir}/`) && key.endsWith('.py')),
    )
  } catch (err) {
    if (!error) error = 'coverage json failed'
  }
  const inter = [...executed].filter((rel) => staticSrc.has(rel))
  const localTp = inter.length
  const localFp = [...staticSrc].filter((rel) => !executed.has(rel)).length
  const localFn = [...executed].filter((rel) => !staticSrc.has(rel)).length
  tp += localTp
  fp += localFp
  fn += localFn
  rows.push({
    test: testRel,
    executed: executed.size,
    static: staticSrc.size,
    matched: localTp,
    precision: staticSrc.size ? Number((localTp / staticSrc.size).toFixed(3)) : null,
    recall: executed.size ? Number((localTp / executed.size).toFixed(3)) : null,
    falsePositives: localFp,
    falseNegatives: localFn,
    falsePositivePaths: [...staticSrc].filter((rel) => !executed.has(rel)),
    falseNegativePaths: [...executed].filter((rel) => !staticSrc.has(rel)),
    error,
  })
}
const precision = tp + fp ? tp / (tp + fp) : 0
const recall = tp + fn ? tp / (tp + fn) : 0
const lines = [
  '# Per-test-file execution coverage vs static mapping',
  '',
  `- repo: ${repoAbs}`,
  `- generated: ${new Date().toISOString()}`,
  `- test files: ${testFiles.length}`,
  `- aggregate precision: ${(precision * 100).toFixed(1)}%`,
  `- aggregate recall: ${(recall * 100).toFixed(1)}%`,
  '',
  '| test file | executed src | static src | matched | precision | recall | FP | FN | note |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---|',
  ...rows.map((r) => `| ${r.test} | ${r.executed} | ${r.static} | ${r.matched} | ${r.precision === null ? '—' : (r.precision * 100).toFixed(1) + '%'} | ${r.recall === null ? '—' : (r.recall * 100).toFixed(1) + '%'} | ${r.falsePositives} | ${r.falseNegatives} | ${r.error || ''} |`),
  '',
  '## Missing executed modules (static mapping did not predict)',
  ...(() => {
    const all = new Set(rows.flatMap((row) => row.falseNegativePaths))
    return all.size ? [...all].map((rel) => `- ${rel}`) : ['- none']
  })(),
]
fs.writeFileSync(outPath, lines.join('\n'))
console.log(JSON.stringify({ outPath, testFiles: testFiles.length, precision: Number(precision.toFixed(3)), recall: Number(recall.toFixed(3)), rows }, null, 2))
