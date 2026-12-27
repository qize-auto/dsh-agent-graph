/**
 * One-command regression gate for the plugin.
 *
 *   npm run check
 *
 * Set AG_REAL_REPOS="D:/repos/a;D:/repos/b" to also run the real-repository
 * impact evaluation with its recall thresholds.
 */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = path.resolve(import.meta.dirname, '..')
const node = process.execPath
const failures = []

function run(label, script, args = []) {
  const started = Date.now()
  const result = spawnSync(node, [script, ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15 * 60 * 1000,
    maxBuffer: 16 * 1024 * 1024,
  })
  const ms = Date.now() - started
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim()
  if (result.status === 0) {
    console.log(`PASS ${label} (${ms}ms)`)
  } else {
    failures.push(label)
    console.error(`FAIL ${label} (exit ${result.status}, ${ms}ms)`)
    if (output) console.error(output.slice(-4000))
  }
}

run('core tests', 'lib/core/test.mjs')
const tests = fs.readdirSync(path.join(root, 'scripts/tests')).filter(p => p.endsWith('.test.mjs')).sort()
if (!tests.length) throw Error('Missing consistency tests')
run('consistency tests', '--test', tests.map(file => 'scripts/tests/' + file))
run('synthetic eval', 'scripts/eval.mjs')
run('stress', 'scripts/stress.mjs', [path.join(os.tmpdir(), 'agent-graph-stress.md')])

if (process.argv.includes('--full')) {
  run('targeted mutations', 'scripts/mutation-check.mjs')
  run('900-file edit budget', 'scripts/benchmark.mjs')
}

const realRepos = (process.env.AG_REAL_REPOS || '')
  .split(';')
  .map((item) => item.trim())
  .filter(Boolean)
if (realRepos.length) {
  run('real-repo impact', 'scripts/real-eval.mjs', [...realRepos, path.join(os.tmpdir(), 'agent-graph-real-eval.md')])
  run('test mapping', 'scripts/test-map-eval.mjs', [...realRepos, path.join(os.tmpdir(), 'agent-graph-test-map.md')])
} else {
  console.log('SKIP real-repo impact (set AG_REAL_REPOS)')
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`)
  process.exitCode = 1
} else {
  console.log('\nall checks passed')
}
