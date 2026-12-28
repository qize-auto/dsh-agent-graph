import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { ProjectStore } from '../../../lib/core/graph.js'
import { downstream, reverseEdges } from '../../../lib/core/dependents.js'
import { parseLog } from '../../../scripts/history-score.mjs'
import { scan } from '../../snapshot.mjs'
import { analyze } from '../../analysis.mjs'
for (const repo of process.argv.slice(2)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'z-diff-'))
  try {
    const legacy = new ProjectStore(repo, tmp, {
      maxFiles: 5000,
      maxFileBytes: 524288,
      maxTotalBytes: 128 * 1024 * 1024,
      maxEdges: 40000,
      autoIndex: true,
    })
    legacy.reindex()
    const history = parseLog(
      execFileSync(
        'git',
        [
          '--no-optional-locks',
          '-c',
          'core.fsmonitor=false',
          '-C',
          repo,
          'log',
          '--name-only',
          '-z',
          '--pretty=format:%x00%H%x00',
          '-n',
          '150',
          'HEAD',
        ],
        { windowsHide: true, encoding: 'utf8' }
      )
    )
    const g = analyze(scan(repo))
    const old = reverseEdges(legacy.graph.edges),
      fresh = reverseEdges(g.edges)
    const diffs = new Map(),
      n = legacy.graph.nodes
    for (const c of history) {
      const files = c.filter((p) => Object.hasOwn(n, p))
      if (files.length < 2 || files.length > 12) continue
      const root = files.find((p) => n[p].kind === 'code')
      if (!root) continue
      const all = downstream(old, [root], { depth: 8 })
      const found = downstream(fresh, [root], { depth: 8 })
      for (const p of files.filter((p) => all.has(p) && !found.has(p))) {
        const steps = []
        for (let dest = p; dest !== root;) {
          const here = all.get(dest)
          steps.push([dest, here.provenance])
          dest = here.via
        }
        console.log('lost', root, steps)
      }
      for (const k of found.keys()) if (!all.has(k)) diffs.set(k, (diffs.get(k) || 0) + 1)
    }
    console.log(
      path.basename(repo),
      'extra',
      Array.from(diffs.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
    )
    console.log('gaps', g.gaps.slice(0, 4))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
