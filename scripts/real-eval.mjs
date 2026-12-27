/**
 * Real-repository evaluation: does the artifact graph recover the files a real
 * commit actually touched, compared to a linear agent that only looks at the
 * first changed file?
 *
 * Method
 *  - index each cloned repo at HEAD
 *  - read the last N commits (file lists)
 *  - for each commit with 2..12 existing files: trigger = first code file
 *  - ground truth = the other files in that commit
 *  - compare impact from (a) all edges, (b) inferred-only edges
 *  - linear baseline only ever sees the trigger, so its recall of other files is 0
 *
 * This is a proxy for "missed downstream changes", not a proof of correctness.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseLog, scoreHistory } from './history-score.mjs'
import { ProjectStore } from '../lib/core/graph.js'
import { defaultReportPath } from './report-path.mjs'

const args = process.argv.slice(2)
const outPath = args.length && /\.md$/i.test(args[args.length - 1])
  ? args.pop()
  : defaultReportPath('22-real-repo-eval.md')
const repos = args
if (!repos.length) {
  console.error('usage: node scripts/real-eval.mjs <repo> [repo...] [report.md]')
  process.exit(2)
}

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  })
}

const report = []
for (const repo of repos) {
  const name = path.basename(repo)
  const dataDir = path.join(os.tmpdir(), 'agent-graph-real-eval', `${name}-${Date.now()}`)
  const store = new ProjectStore(repo, dataDir, {
    maxFiles: 5000,
    maxFileBytes: 524288,
    maxTotalBytes: 128 * 1024 * 1024,
    maxEdges: 40000,
    autoIndex: true,
  })
  const indexStarted = Date.now()
  const index = store.reindex()
  const indexMs = Date.now() - indexStarted
  const byProvenance = {}
  for (const edge of store.graph.edges) byProvenance[edge.provenance || 'unknown'] = (byProvenance[edge.provenance || 'unknown'] || 0) + 1
  const staticEdges = (byProvenance.static || 0) + (byProvenance.imports || 0)
  const head = git(repo, 'rev-parse', 'HEAD').trim()
  const commits = parseLog(git(repo, 'log', '--name-only', '-z', '--pretty=format:%x00%H%x00', '-n', '150', head))
  report.push({
    repo: name,
    nodes: index.files,
    edges: index.edges,
    staticEdges,
    byProvenance,
    indexMs,
    head, truncated: index.truncated, limits: index.limits,
    ...scoreHistory(store.graph, commits),
  })
}

const pct = value => value === null ? 'n/a' : (value * 100).toFixed(1) + '%'
const lines = [
  '# Real-repository impact evaluation',
  '',
  'Generated ' + new Date().toISOString(),
  '',
  'The first code path in Git order is fixed before scoring. All eligible commits count, including zero hits.',
  'We use 2–12 paths still indexed at HEAD and up to eight reverse hops. Only kind=code counts in the code subset.',
  'Recall is a mean across commits. Candidate overlap divides hits by all suggested paths across commits.',
  'HEAD can differ from historical trees. Co-change is a proxy and does not establish necessary edits or time saved.',
  '',
  '| repo | HEAD | scanned | eligible | zero hits | recall | code recall | code n | hints alone | hits / candidates | overlap | index ms |',
  '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...report.map(r => '| ' + [r.repo, r.head, r.scanned, r.allCommits, r.zeroHits, pct(r.firstRecall),
    pct(r.firstCodeRecall), r.firstCodeCommits, pct(r.firstInferred), r.firstHits + '/' + r.firstCandidates,
    pct(r.firstPrecision), r.indexMs].join(' | ') + ' |'),
  '',
  '## Historical comparison only',
  '',
  'The original metric picks the best code trigger after seeing the answer. Its positive subset also drops zero-hit commits.',
  '',
  '| repo | nodes | edges | static | positive n | best all | best positive | non-doc positive | hints positive |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...report.map(r => '| ' + [r.repo, r.nodes, r.edges, r.staticEdges, r.coupledCommits,
    pct(r.meanRecallAllCommits), pct(r.meanRecallAll), pct(r.meanRecallCode), pct(r.meanRecallInferred)].join(' | ') + ' |'),
  '',
  ...report.map(r => '- ' + r.repo + ' ' + JSON.stringify({ byProvenance: r.byProvenance, limits: r.limits })),
]
fs.writeFileSync(outPath, lines.join('\n'))
const thresholds = { click: 0.45, koa: 0.75, pluggy: 0.80 }
for (const r of report) {
  if (r.truncated || !r.allCommits || !r.firstHits ||
      (Object.hasOwn(thresholds, r.repo) && r.meanRecallAll < thresholds[r.repo])) {
    console.error('Incomplete data or regression for', r.repo, r.limits)
    process.exitCode = 1
  }
}
console.log(JSON.stringify({ outPath, report }, null, 2))
