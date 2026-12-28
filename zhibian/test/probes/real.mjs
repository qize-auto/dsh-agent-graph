import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { ProjectStore } from '../../../lib/core/graph.js'
import { parseLog, scoreHistory } from '../../../scripts/history-score.mjs'
import { scan } from '../../snapshot.mjs'
import { analyze } from '../../analysis.mjs'
import { digest } from '../../common.mjs'

const heads = {
  click: 'fb0a8e1a6283e5267478120a6cc0a01909fff3b0',
  koa: '87a110705c2e108d30cc87bb8e4468eb34904e45',
  pluggy: '0484f3b0ac17c056a1ddcb0edf1cde924146b63f',
}
const metrics = (x) =>
  Object.fromEntries(
    [
      'firstRecall',
      'firstCodeRecall',
      'firstHits',
      'firstCandidates',
      'firstPrecision',
      'zeroHits',
      'allCommits',
    ].map((k) => [k, x[k]])
  )
for (const repo of process.argv.slice(2)) {
  const name = path.basename(repo),
    head = heads[name]
  const git = (...args) =>
    execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', repo, ...args], {
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    })
  assert.equal(git('rev-parse', 'HEAD').trim(), head)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'z-oldref-'))
  try {
    const before = scan(repo)
    const old = new ProjectStore(repo, tmp, {
      maxFiles: 5000,
      maxFileBytes: 524288,
      maxTotalBytes: 128 * 1024 * 1024,
      maxEdges: 40000,
      autoIndex: true,
    })
    assert.ok(!old.reindex().truncated)
    const g = analyze(before)
    const history = parseLog(git('log', '--name-only', '-z', '--pretty=format:%x00%H%x00', '-n', '150', head))
    const original = scoreHistory(old.graph, history)
    const candidate = scoreHistory({ nodes: old.graph.nodes, edges: g.edges }, history)
    const statics = scoreHistory(
      { nodes: old.graph.nodes, edges: g.edges.filter((x) => x.provenance === 'static') },
      history
    )
    assert.deepEqual(
      original.rows.map((x) => x.trigger),
      candidate.rows.map((x) => x.trigger)
    )
    const missed = []
    for (let i = 0; i < candidate.rows.length; i++) {
      const a = original.rows[i],
        b = candidate.rows[i]
      if (a.hit > b.hit) missed.push([a.trigger, a.hit, b.hit])
    }
    const missing_nodes = Object.keys(old.graph.nodes).filter((p) => !(p in g.nodes))
    const coverage = Object.fromEntries(
      [...new Set(g.gaps.map((x) => x.kind))].map((k) => [k, g.gaps.filter((x) => x.kind === k).length])
    )
    assert.equal(scan(repo).snapshot_id, before.snapshot_id)
    const result = {
      name,
      head,
      snapshot: before.snapshot_id,
      input: digest(history),
      evaluator: digest(fs.readFileSync(new URL(import.meta.url))),
      legacy: metrics(original),
      candidate: metrics(candidate),
      statics: metrics(statics),
      missed,
      coverage,
      missing_nodes,
      edges: g.edges.length,
      files: Object.keys(g.nodes).length,
      tests: Object.values(g.nodes).filter((x) => x.test).length,
    }
    console.log(JSON.stringify(result))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
