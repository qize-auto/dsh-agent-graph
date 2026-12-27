// Small deterministic negative controls, scoped to the defects fixed here.
// Each mutation runs in a disposable copy and must fail a named assertion.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const root = path.resolve(import.meta.dirname, '..')
const cases = [
  ['dependents.js', 'removed.length ? previousEdges', 'false ? previousEdges',
    'propagation', 'removing a dependency'],
  ['dependents.js', 'if (!node || node.state', "if (!node || node.state === 'stale' || node.state",
    'propagation', 'new hard evidence'],
  ['dependents.js', 'reverseEdges(edges.concat(former))', "reverseEdges(edges.concat(former).filter(e => nodes[e.to]?.state !== 'stale' || roots.includes(e.to)))",
    'propagation', 'second premise change'],
  ['dependents.js', 'hardOnly && !isHard', 'false && !isHard',
    'propagation', 'soft prefix'],
  ['graph.js', "clean.slice(dots).replace(/\\./g, '/')", 'clean.slice(dots)',
    'imports', 'nested relative packages'],
  ['graph.js', 'expected !== this.graph.revision', 'false',
    'evidence', 'stale review'],
  ['graph.js', 'if (!evidence.ok) return fail', 'if (false) return fail',
    'evidence', 'evidence write failure'],
  ['test-run.js', 'store.graph.revision !== revision', 'false',
    'runner', 'cannot certify its own edits'],
  ['graph.js', 'if (this.truncated) reasons.push', 'if (false) reasons.push',
    'snapshot', 'a cap is exact'],
  ['graph.js', 'if (normalized.includes(\'/\') && nodes[normalized]', "if (normalized !== 'spec/core.md' && normalized.includes('/') && nodes[normalized]", 'stress', 'lost inferred edge'],
]

function run(dir, suite) {
  const args = suite === 'stress' ? ['scripts/stress.mjs']
    : ['--test', '--test-reporter=tap', 'scripts/tests/' + suite + '.test.mjs']
  const result = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', timeout: 60000,
    windowsHide: true, env: { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir } })
  if (result.error) throw result.error
  return result
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mutations-'))
try {
  for (const p of ['package.json', 'lib', 'scripts']) {
    await fs.promises.cp(path.join(root, p), path.join(dir, p), { recursive: true })
  }
  for (const suite of new Set(cases.map(row => row[3]))) {
    const control = run(dir, suite)
    assert.equal(control.status, 0, 'unmodified test failed: ' + suite + '\n' + control.stdout.slice(-1000))
  }
  for (const [file, before, after, suite, assertion] of cases) {
    const target = path.join(dir, 'lib/core', file)
    const source = fs.readFileSync(target, 'utf8')
    assert.equal(source.split(before).length, 2, 'refresh the mutation anchor: ' + before)
    fs.writeFileSync(target, source.replace(before, after))
    const result = run(dir, suite)
    fs.writeFileSync(target, source)
    const detected = suite === 'stress' ? JSON.parse(result.stdout).summary.rounds.some(r => r.impactMissed > 0)
      : result.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(assertion))
    assert.ok(result.status === 1 && detected, 'mutation escaped or crashed: ' + assertion + '\n' + result.stderr)
    console.log('DETECTED ' + assertion)
  }
  console.log(cases.length + ' targeted mutations detected')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
