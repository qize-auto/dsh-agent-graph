import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fixture } from './fixture.mjs'

const script = path.resolve(import.meta.dirname, '../review.mjs')

function setup(t) {
  const { root, data, write } = fixture(t, {
    'server.py': 'from pricing import quote',
    'pricing.py': 'def quote(): pass',
    'ui/api.ts': 'export const api = 1',
    'ui/app.ts': "import { api } from './api'",
    'tests/test_server.py': 'import server',
    'guide.md': 'pricing.py',
    'unrelated.js': 'const v = 42',
  })
  const file = path.join(data, 'contracts.json')
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, edges: [
    { from: 'ui/api.ts', to: 'server.py', reason: 'GET /quote' },
  ] }))
  const state = path.join(data, 'review')
  function run(action, ...args) {
    const result = spawnSync(process.execPath, [script, action, '--json', '--root', root,
      '--state', state, ...args], { encoding: 'utf8', windowsHide: true })
    assert.ok(result.stdout, result.stderr)
    return { ...JSON.parse(result.stdout), exit: result.status }
  }
  return { root, file, state, write, run }
}

test('offline planning crosses explicit contracts, keeps tests visible and separates hints', t => {
  const { file, root, run } = setup(t)
  const names = fs.readdirSync(root)
  const init = run('init', '--contracts', file)
  assert.equal(init.exit, 0)
  assert.equal(init.gate, 'warn', 'establishing a baseline never certifies existing work')
  const plan = run('plan', '--path', 'pricing.py')
  assert.equal(plan.exit, 0)
  assert.deepEqual(plan.tests, ['tests/test_server.py'])
  assert.deepEqual(plan.required.map(row => row.path).sort(), ['server.py', 'tests/test_server.py', 'ui/api.ts', 'ui/app.ts'])
  assert.equal(plan.required.find(row => row.path === 'ui/api.ts').reason, 'GET /quote')
  assert.deepEqual(plan.hints.map(row => row.path), ['guide.md'])
  assert.equal(plan.revision, init.revision)
  assert.deepEqual(fs.readdirSync(root), names)
  assert.equal(run('plan', '--path', 'ghost.py').exit, 2)
  assert.equal(run('init').exit, 2)
})

test('revision-bound decisions survive separate CLI calls without approving hints', t => {
  const { run, write, file } = setup(t)
  const baseline = run('init', '--contracts', file)
  write('pricing.py', 'def quote(): return 42')
  const pending = run('check')
  assert.equal(pending.exit, 1)
  assert.deepEqual(pending.changed, ['pricing.py'])
  assert.equal(pending.required.length, 5)
  assert.equal(pending.required.find(row => row.path === 'ui/app.ts').distance, 3)
  assert.equal(pending.required.find(row => row.path === 'pricing.py').distance, 0)
  const review = ['--actor', 'tester', '--note', 'fixture only', ...pending.required.flatMap(row => ['--path', row.path])]
  assert.equal(run('accept', '--revision', baseline.revision, ...review).exit, 2)
  assert.equal(run('accept', '--revision', pending.revision, '--path', 'pricing.py').exit, 2)
  const result = run('accept', '--revision', pending.revision, ...review)
  assert.equal(result.exit, 0)
  assert.equal(result.accepted, 5)
  const after = run('check')
  assert.equal(after.required.length, 0)
  assert.equal(after.gate, 'warn')
  assert.equal(after.hints.length, 1)
  assert.equal(run('accept', '--revision', pending.revision, ...review).exit, 2)
})

test('contract drift, endpoint deletion and invalid state fail closed', t => {
  const { run, write, file } = setup(t)
  assert.equal(run('check').exit, 2)
  assert.equal(run('init', '--contracts', file).exit, 0)
  write('server.py', null)
  const check = run('check')
  assert.equal(check.exit, 2)
  assert.match(check.error, /server.py/)
  write('server.py', 'from pricing import quote')
  assert.equal(run('check').exit, 1)
  fs.writeFileSync(file, '{"schemaVersion":1,"edges":[]}')
  assert.equal(run('check').exit, 2)
})

test('new files require review, out-of-tree state and valid endpoints are enforced', t => {
  const { root, run, file, write } = setup(t)
  fs.writeFileSync(file, '{"schemaVersion":1,"edges":[{"from":"x","to":"server.py","reason":"bad"}]}')
  assert.equal(run('init', '--contracts', file).exit, 2)
  const temp = path.join(root, 'state')
  const attempt = spawnSync(process.execPath, [script, 'init', '--root', root, '--state', temp])
  assert.equal(attempt.status, 2)
  assert.ok(!fs.existsSync(temp))
  assert.equal(run('init').exit, 0)
  write('new.py', 'x = 1')
  const check = run('check')
  assert.equal(check.exit, 1)
  assert.equal(check.gate, 'block')
  assert.ok(check.reasons.some(s => s.includes('first review')))
  assert.equal(run('plan', '--path', 'pricing.py').gate, 'block')
  assert.deepEqual(check.added, ['new.py'])
  assert.deepEqual(check.required.map(r => r.path), ['new.py'])
})

test('a later hint cannot downgrade a new file before its first review', t => {
  const { run, write } = setup(t)
  run('init')
  write('new-guide.md', 'See pricing.py')
  assert.equal(run('check').exit, 1)
  write('pricing.py', 'def quote(): return 2')
  const pending = run('check')
  assert.ok(pending.required.some(r => r.path === 'new-guide.md'))
  assert.ok(!pending.hints.some(r => r.path === 'new-guide.md'))
  const result = run('accept', '--revision', pending.revision, '--path', 'new-guide.md',
    '--actor', 'fixture', '--note', 'Checked a single new file')
  assert.equal(result.accepted, 1)
  assert.equal(result.exit, 1)
  assert.ok(!result.required.some(r => r.path === 'new-guide.md'))
  write('pricing.py', 'def quote(): return 3')
  assert.ok(run('check').hints.some(r => r.path === 'new-guide.md'))
})

test('v2 excludes only named root data directories before reading and locks the scope', t => {
  const { file, write, run } = setup(t)
  const policy = { schemaVersion: 2, edges: [], excludeRootDirs: ['data'] }
  fs.writeFileSync(file, JSON.stringify(policy))
  write('data/ignored.json', 'x'.repeat(300000))
  write('src/data/keep.py', 'a = 1')
  const base = run('init', '--contracts', file)
  assert.equal(base.exit, 0)
  assert.deepEqual(base.excludeRootDirs, ['data'])
  write('data/ignored.json', 'new')
  assert.equal(run('check').revision, base.revision)
  assert.equal(run('plan', '--path', 'data/ignored.json').exit, 2)
  write('src/data/keep.py', 'a = 2')
  const pending = run('check')
  assert.equal(pending.exit, 1)
  assert.deepEqual(pending.changed, ['src/data/keep.py'])
  fs.writeFileSync(file, JSON.stringify({ ...policy, excludeRootDirs: [] }))
  assert.equal(run('check').exit, 2)
})

test('ambiguous or invalid exclusions cannot silently change review coverage', t => {
  const { file, state, run } = setup(t)
  for (const [schemaVersion, excludeRootDirs] of [[1, ['data']], [2, ['../docs']], [2, ['.']],
    [2, ['']], [2, ['a\\b']], [2, 'data'], [2, ['*']], [2, null], [3, []]]) {
    fs.writeFileSync(file, JSON.stringify({ schemaVersion, edges: [], excludeRootDirs }))
    assert.equal(run('init', '--contracts', file).exit, 2)
    assert.equal(fs.existsSync(state), false)
  }
})
