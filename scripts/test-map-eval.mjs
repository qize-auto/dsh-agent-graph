/**
 * Evaluate test-to-source mapping on real repositories.
 *
 * Metrics:
 *  - test files, verifies edges, unique source targets
 *  - import-backed vs name-based edges
 *  - code artifacts covered by at least one test edge
 *  - unmapped test files
 *  - named-edge plausibility (does the test text mention the target basename?)
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { ProjectStore, isTestFile } from '../lib/core/graph.js'
import { defaultReportPath } from './report-path.mjs'

const args = process.argv.slice(2)
const outPath = args.length && /\.md$/i.test(args[args.length - 1])
  ? args.pop()
  : defaultReportPath('24-test-mapping-eval.md')
const repos = args
if (!repos.length) {
  console.error('usage: node scripts/test-map-eval.mjs <repo> [repo...] [report.md]')
  process.exit(2)
}

const report = []
for (const repo of repos) {
  const name = path.basename(repo)
  const store = new ProjectStore(repo, path.join(os.tmpdir(), 'agent-graph-test-map', `${name}-${Date.now()}`), {
    maxFiles: 5000,
    maxFileBytes: 524288,
    maxTotalBytes: 128 * 1024 * 1024,
    maxEdges: 40000,
    autoIndex: true,
  })
  const result = store.reindex()
  const mapping = result.testMapping || { testFiles: 0, testEdges: 0, importBacked: 0, named: 0 }
  const testEdges = store.graph.edges.filter((edge) => edge.type === 'verifies' && edge.provenance === 'tests')
  const sources = new Set(testEdges.map((edge) => edge.to))
  const allCode = Object.values(store.graph.nodes).filter((node) => node.kind === 'code' && !isTestFile(node.rel))
  const codeSources = new Set(allCode.map((node) => node.rel))
  const coveredCode = [...sources].filter((rel) => codeSources.has(rel)).length
  // Effective coverage: a source module is exercised if a test maps to a package
  // that (transitively) imports it, not only by a direct test->source edge.
  const effective = new Set(sources)
  const adjacency = new Map()
  for (const edge of store.graph.edges) {
    if (!(edge.provenance === 'static' || edge.type === 'imports')) continue
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, [])
    adjacency.get(edge.from).push(edge.to)
  }
  const queue = [...sources]
  const seen = new Set(queue)
  while (queue.length) {
    const current = queue.shift()
    for (const dep of adjacency.get(current) || []) {
      if (seen.has(dep)) continue
      seen.add(dep)
      queue.push(dep)
    }
  }
  const effectiveCovered = [...effective, ...seen].filter((rel) => codeSources.has(rel)).length
  const effectiveSet = new Set([...effective, ...seen])
  const effectiveCoveredCount = [...codeSources].filter((rel) => effectiveSet.has(rel)).length
  let plausibleNamed = 0
  let namedTotal = 0
  for (const edge of testEdges) {
    if (edge.confidence >= 0.8) continue
    namedTotal += 1
    try {
      const text = fs.readFileSync(path.join(repo, edge.from), 'utf8')
      const base = path.basename(edge.to).replace(/\.[^.]+$/, '')
      if (text.includes(base) || text.includes(edge.to)) plausibleNamed += 1
    } catch {
      // ignore unreadable
    }
  }
  const testRels = Object.keys(store.graph.nodes).filter((rel) => isTestFile(rel))
  const unmapped = testRels.filter((test) => !testEdges.some((edge) => edge.from === test))
  let collected = null
  // Collection may execute repository hooks. Keep the default evaluation static.
  if (process.env.AG_COLLECT_PYTEST === '1') try {
    const out = execFileSync('python', ['-m', 'pytest', '--collect-only', '-q'], {
      cwd: repo, encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    })
    const lines = out.split(/\r?\n/).filter((line) => line.includes('::'))
    if (lines.length) collected = lines.length
  } catch {
    console.error('pytest collection failed for', name)
    process.exitCode = 1
  }
  if (result.truncated) {
    console.error('incomplete test map for', name, result.limits)
    process.exitCode = 1
  }
  report.push({
    repo: name,
    testFiles: testRels.length,
    mappedTestFiles: testRels.length - unmapped.length,
    testEdges: testEdges.length,
    importBacked: mapping.importBacked,
    named: mapping.named,
    sources: sources.size,
    codeSources: codeSources.size,
    coveredCode,
    effectiveCovered: effectiveCoveredCount,
    coverageRatio: codeSources.size ? Number((coveredCode / codeSources.size).toFixed(3)) : 0,
    effectiveCoverageRatio: codeSources.size ? Number((effectiveCoveredCount / codeSources.size).toFixed(3)) : 0,
    plausibleNamed,
    namedTotal,
    namedPrecision: namedTotal ? Number((plausibleNamed / namedTotal).toFixed(3)) : null,
    collected,
  })
}

const lines = [
  '# Test-to-source mapping evaluation',
  '',
  `- generated: ${new Date().toISOString()}`,
  '- File reachability estimates do not measure executed lines or individual test cases.',
  '- import-backed edges come from static imports in test files; name-based edges are fallback only',
  '',
  '| repo | test files | mapped | verifies edges | import-backed | name-based | code sources | direct covered | effective covered | effective coverage | name precision | pytest collected |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...report.map((r) => `| ${r.repo} | ${r.testFiles} | ${r.mappedTestFiles} | ${r.testEdges} | ${r.importBacked} | ${r.named} | ${r.codeSources} | ${r.coveredCode} | ${r.effectiveCovered} | ${(r.effectiveCoverageRatio * 100).toFixed(1)}% | ${r.namedPrecision === null ? '—' : (r.namedPrecision * 100).toFixed(1) + '%'} | ${r.collected ?? 'n/a'} |`),
]
fs.writeFileSync(outPath, lines.join('\n'))
console.log(JSON.stringify({ outPath, report }, null, 2))
