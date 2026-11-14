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

function gitCommits(repo, limit = 120) {
  const out = execFileSync(
    'git',
    ['-C', repo, 'log', '--name-only', '--pretty=format:__COMMIT__', '-n', String(limit)],
    { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  )
  const groups = []
  let current = null
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '__COMMIT__') {
      current = []
      groups.push(current)
    } else if (line && current) {
      current.push(line)
    }
  }
  return groups.map((files) => [...new Set(files)])
}

function impactWith(store, rel, filter, depth = 8) {
  const reverse = new Map()
  for (const edge of store.graph.edges) {
    if (!filter(edge)) continue
    if (!reverse.has(edge.to)) reverse.set(edge.to, [])
    reverse.get(edge.to).push(edge.from)
  }
  const direct = [...new Set(reverse.get(rel) || [])]
  const seen = new Set([rel, ...direct])
  let frontier = [...direct]
  const transitive = []
  for (let level = 1; level < Math.min(8, depth); level += 1) {
    const next = []
    for (const current of frontier) {
      for (const dependent of reverse.get(current) || []) {
        if (seen.has(dependent)) continue
        seen.add(dependent)
        next.push(dependent)
        transitive.push(dependent)
      }
    }
    frontier = next
    if (!frontier.length) break
  }
  return new Set([rel, ...direct, ...transitive])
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
  const isNode = (rel) => Boolean(store.graph.nodes[rel])
  const isDoc = (rel) => {
    const node = store.graph.nodes[rel]
    if (node && node.kind === 'doc') return true
    return /\.(md|rst)$/i.test(rel) || /(^|\/)(docs?|changelog|changes|history)(\.|\/|$)/i.test(rel)
  }
  const commits = gitCommits(repo, 150)
  const rows = []
  const allRows = []
  for (const files of commits) {
    const changed = files.filter(isNode)
    if (changed.length < 2 || changed.length > 12) continue
    const codeTriggers = changed.filter((rel) => store.graph.nodes[rel].kind === 'code')
    if (!codeTriggers.length) continue
    let best = null
    for (const trigger of codeTriggers) {
      const others = changed.filter((rel) => rel !== trigger)
      if (!others.length) continue
      const codeOthers = others.filter((rel) => !isDoc(rel))
      const all = impactWith(store, trigger, () => true)
      const inferred = impactWith(store, trigger, (edge) => (edge.provenance || 'inferred') === 'inferred')
      const nonInferred = impactWith(store, trigger, (edge) => (edge.provenance || 'inferred') !== 'inferred')
      const coveredAll = others.filter((rel) => all.has(rel)).length
      const coveredCode = codeOthers.filter((rel) => all.has(rel)).length
      const row = {
        trigger,
        changed: changed.length,
        others: others.length,
        codeOthers: codeOthers.length,
        recallAll: Number((coveredAll / others.length).toFixed(3)),
        recallCode: codeOthers.length ? Number((coveredCode / codeOthers.length).toFixed(3)) : 1,
        recallInferred: Number((others.filter((rel) => inferred.has(rel)).length / others.length).toFixed(3)),
        recallNonInferred: Number((others.filter((rel) => nonInferred.has(rel)).length / others.length).toFixed(3)),
      }
      if (!best || row.recallAll > best.recallAll || (row.recallAll === best.recallAll && row.recallCode > best.recallCode)) best = row
    }
    if (!best) continue
    allRows.push(best)
    if (best.recallAll > 0) rows.push(best)
  }
  const mean = (list, key) => (list.length ? list.reduce((sum, row) => sum + row[key], 0) / list.length : 0)
  report.push({
    repo: name,
    nodes: index.files,
    edges: index.edges,
    staticEdges,
    byProvenance,
    indexMs,
    commits: rows.length,
    coupledCommits: rows.length,
    allCommits: allRows.length,
    meanRecallAll: Number(mean(rows, 'recallAll').toFixed(3)),
    meanRecallCode: Number(mean(rows.filter((row) => row.codeOthers > 0), 'recallCode').toFixed(3)),
    meanRecallInferred: Number(mean(rows, 'recallInferred').toFixed(3)),
    meanRecallNonInferred: Number(mean(rows, 'recallNonInferred').toFixed(3)),
    meanRecallAllCommits: Number(mean(allRows, 'recallAll').toFixed(3)),
    fullCoverageCommits: rows.filter((row) => row.recallAll === 1).length,
    fullCoverageCode: rows.filter((row) => row.codeOthers > 0 && row.recallCode === 1).length,
    codeCommits: rows.filter((row) => row.codeOthers > 0).length,
    rows: rows.slice(0, 20),
  })
}

const lines = [
  '# Real-repository impact evaluation',
  '',
  `- generated: ${new Date().toISOString()}`,
  '- proxy: a commit\'s other changed files are "what a linear agent would miss"',
  '- linear baseline recall of those other files = 0 by definition',
  '- code-only recall excludes docs/changelog, which an import graph cannot see',
  '',
  '| repo | nodes | edges | static | coupled commits | all commits | recall (coupled) | recall (code only) | recall (inferred) | full coverage | code full coverage | index ms |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...report.map((r) => `| ${r.repo} | ${r.nodes} | ${r.edges} | ${r.staticEdges} | ${r.coupledCommits} | ${r.allCommits} | ${(r.meanRecallAll * 100).toFixed(1)}% | ${(r.meanRecallCode * 100).toFixed(1)}% | ${(r.meanRecallInferred * 100).toFixed(1)}% | ${r.fullCoverageCommits}/${r.coupledCommits} | ${r.fullCoverageCode}/${r.codeCommits} | ${r.indexMs} |`),
  '',
  '## Provenance',
  ...report.flatMap((r) => [`- ${r.repo}: ${JSON.stringify(r.byProvenance)}`]),
]
fs.writeFileSync(outPath, lines.join('\n'))
// Regression thresholds: a parser/graph change that drops real-repo recall must fail loudly.
const thresholds = { click: 0.45, koa: 0.75, pluggy: 0.80 }
const regressions = report.filter((r) => thresholds[r.repo] !== undefined && r.meanRecallAll < thresholds[r.repo])
if (regressions.length) {
  console.error('real-eval regression:', regressions.map((r) => `${r.repo}=${(r.meanRecallAll * 100).toFixed(1)}% < ${(thresholds[r.repo] * 100)}%`).join(', '))
  process.exitCode = 1
}
console.log(JSON.stringify({ outPath, report: report.map(({ rows, ...rest }) => rest) }, null, 2))
