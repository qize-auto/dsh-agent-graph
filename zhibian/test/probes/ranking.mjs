import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { ProjectStore } from '../../../lib/core/graph.js'
import { affectedPaths, reverseEdges, isHard } from '../../../lib/core/dependents.js'
import { parseLog } from '../../../scripts/history-score.mjs'
import { scan } from '../../snapshot.mjs'
import { analyze, impact } from '../../analysis.mjs'
import { digest } from '../../common.mjs'

const heads = {
  click: 'fb0a8e1a6283e5267478120a6cc0a01909fff3b0',
  koa: '87a110705c2e108d30cc87bb8e4468eb34904e45',
  pluggy: '0484f3b0ac17c056a1ddcb0edf1cde924146b63f',
}
const compare = (a, b) =>
  Number(b.hard) - Number(a.hard) || a.distance - b.distance || a.path.localeCompare(b.path)
const sums = (rows, get) => rows.reduce((sum, row) => sum + get(row), 0)
const round = (x) => Math.round(x * 10000) / 10000
const score = (rows, key, k) => {
  const hits = (row) => row[key].slice(0, k).filter((p) => row.targets.includes(p)).length
  const hit = sums(rows, hits),
    read = sums(rows, (r) => Math.min(k, r[key].length))
  return {
    hit,
    read,
    precision: read ? round(hit / read) : null,
    recall: round(sums(rows, (r) => hits(r) / r.targets.length) / rows.length),
    zero_hits: rows.filter((r) => !hits(r)).length,
    regressions: rows
      .filter((r) => hits(r) < r.legacy.slice(0, k).filter((p) => r.targets.includes(p)).length)
      .map((x) => x.n),
  }
}
for (const repo of process.argv.slice(2)) {
  const name = path.basename(repo)
  const git = (...args) =>
    execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', repo, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    })
  const head = git('rev-parse', 'HEAD').trim()
  assert.equal(head, heads[name])
  const history = parseLog(git('log', '--name-only', '-z', '--pretty=format:%x00%H%x00', '-n', '150', head))
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'z-rank-'))
  try {
    const pilot = scan(repo),
      g = analyze(pilot)
    const baseline = new ProjectStore(repo, tmp, {
      maxFiles: 5000,
      maxFileBytes: 524288,
      maxTotalBytes: 128 * 1024 * 1024,
      maxEdges: 40000,
      autoIndex: true,
    })
    assert.ok(!baseline.reindex().truncated)
    const index = reverseEdges(baseline.graph.edges)
    const rows = []
    for (const [n, commit] of history.entries()) {
      const selected = commit.filter((p) => Object.hasOwn(baseline.graph.nodes, p))
      if (selected.length < 2 || selected.length > 12) continue
      const root = selected.find((p) => baseline.graph.nodes[p].kind === 'code')
      if (!root) continue
      const legacy = [...affectedPaths(index, [root])]
        .map(([p, x]) => ({ path: p, hard: isHard(x.provenance), distance: x.distance }))
        .sort(compare)
        .map((x) => x.path)
      const report = impact(g, [root], { priority: true })
      const structural = report.downstream.map((x) => x.path)
      const ranked = report.reading_order?.map((x) => x.path) || structural
      assert.equal(ranked.length, new Set(ranked).size)
      assert.deepEqual(new Set(ranked), new Set(structural))
      rows.push({ n, root, targets: selected.filter((p) => p !== root), legacy, structural, ranked })
    }
    assert.equal(rows.length, { click: 48, koa: 43, pluggy: 36 }[name])
    const data = {
      name,
      head,
      engine: g.graph_version,
      fixture: digest(history),
      snapshot: pilot.snapshot_id,
      evaluator: digest(fs.readFileSync(new URL(import.meta.url))),
      tasks: rows.length,
      targets: sums(rows, (r) => r.targets.length),
      scores: Object.fromEntries(
        ['legacy', 'structural', 'ranked'].map((k) => [
          k,
          Object.fromEntries([5, 10, 20].map((n) => [n, score(rows, k, n)])),
        ])
      ),
      zero_candidates: rows.filter((x) => x.structural.length === 0).length,
    }
    console.log(JSON.stringify(data))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
