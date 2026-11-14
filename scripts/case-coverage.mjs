/**
 * Case-level coverage using pytest-cov contexts and comparison with tests edges.
 *
 * Usage: node scripts/case-coverage.mjs <python-repo> [report.md]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { ProjectStore, isTestFile } from '../lib/core/graph.js'
import { defaultReportPath } from './report-path.mjs'

const repo = process.argv[2]
if (!repo) {
  console.error('usage: node scripts/case-coverage.mjs <python-repo> [report.md]')
  process.exit(2)
}
const repoAbs = path.resolve(repo)
const outPath = process.argv[3] || defaultReportPath('28-case-coverage.md')
const sourceDir = fs.existsSync(path.join(repoAbs, 'src')) ? 'src' : ''
const store = new ProjectStore(repoAbs, path.join(os.tmpdir(), 'agent-graph-case', String(Date.now())), {
  maxFiles: 5000, maxFileBytes: 524288, maxTotalBytes: 128 * 1024 * 1024, maxEdges: 40000, autoIndex: true,
})
store.reindex()

const rc = path.join(os.tmpdir(), 'ag-case.rc')
fs.writeFileSync(rc, `[run]\nsource = ${sourceDir || '.'}\nbranch = false\n`)
// Run with contexts; a test failure must not prevent the coverage report.
spawnSync('python', ['-m', 'pytest', '--cov', sourceDir || '.', '--cov-config', rc, '--cov-context=test', '-q'], {
  cwd: repoAbs,
  env: { ...process.env, PYTHONPATH: path.join(repoAbs, sourceDir) },
  encoding: 'utf8', timeout: 180000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
})
const jsonFile = path.join(os.tmpdir(), `ag-case-${Date.now()}.json`)
execFileSync('python', ['-m', 'coverage', 'json', '--show-contexts', '-o', jsonFile], {
  cwd: repoAbs, encoding: 'utf8', timeout: 30000, windowsHide: true,
})
const report = JSON.parse(fs.readFileSync(jsonFile, 'utf8'))

const caseSources = new Map() // case id -> Set(source rel)
for (const [file, data] of Object.entries(report.files || {})) {
  if (!file) continue
  const sourceRel = file.replace(/\\/g, '/')
  for (const contexts of Object.values(data.contexts || {})) {
    for (const raw of contexts || []) {
      const caseId = String(raw).split('|')[0]
      if (!caseId.includes('::')) continue
      if (!caseSources.has(caseId)) caseSources.set(caseId, new Set())
      caseSources.get(caseId).add(sourceRel)
    }
  }
}
const adjacency = new Map()
for (const edge of store.graph.edges) {
  if (!(edge.provenance === 'static' || edge.type === 'imports')) continue
  if (!adjacency.has(edge.from)) adjacency.set(edge.from, [])
  adjacency.get(edge.from).push(edge.to)
}
const testFiles = Object.keys(store.graph.nodes).filter((rel) => isTestFile(rel) && rel.endsWith('.py')).sort()
const rows = []
let tp = 0
let fp = 0
let fn = 0
for (const testRel of testFiles) {
  const direct = new Set(store.graph.edges.filter((edge) => edge.from === testRel && (edge.type === 'verifies' || edge.provenance === 'static')).map((edge) => edge.to))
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
  const executed = new Set()
  const cases = new Set()
  for (const [caseId, files] of caseSources) {
    if (!caseId.startsWith(testRel + '::')) continue
    cases.add(caseId)
    for (const file of files) executed.add(file)
  }
  const inter = [...executed].filter((rel) => staticSrc.has(rel))
  tp += inter.length
  fp += [...staticSrc].filter((rel) => !executed.has(rel)).length
  fn += [...executed].filter((rel) => !staticSrc.has(rel)).length
  rows.push({
    test: testRel,
    cases: cases.size,
    executed: executed.size,
    static: staticSrc.size,
    matched: inter.length,
    precision: staticSrc.size ? Number((inter.length / staticSrc.size).toFixed(3)) : null,
    recall: executed.size ? Number((inter.length / executed.size).toFixed(3)) : null,
    missing: [...executed].filter((rel) => !staticSrc.has(rel)),
  })
}
const precision = tp + fp ? tp / (tp + fp) : 0
const recall = tp + fn ? tp / (tp + fn) : 0
const lines = [
  '# Case-level coverage vs tests edges',
  '',
  `- repo: ${repoAbs}`,
  `- cases collected: ${caseSources.size}`,
  `- test files: ${testFiles.length}`,
  `- aggregate precision: ${(precision * 100).toFixed(1)}%`,
  `- aggregate recall: ${(recall * 100).toFixed(1)}%`,
  '',
  '| test file | cases | executed src | static src | matched | precision | recall | missing |',
  '|---|---:|---:|---:|---:|---:|---:|---|',
  ...rows.map((r) => `| ${r.test} | ${r.cases} | ${r.executed} | ${r.static} | ${r.matched} | ${(r.precision * 100).toFixed(1)}% | ${(r.recall * 100).toFixed(1)}% | ${r.missing.join(', ')} |`),
]
fs.writeFileSync(outPath, lines.join('\n'))
console.log(JSON.stringify({ outPath, cases: caseSources.size, precision: Number(precision.toFixed(3)), recall: Number(recall.toFixed(3)), rows }, null, 2))
