import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

const caller = 'test/help.test.mjs'
const prelude = `import { execFileSync as run } from 'node:child_process'
import { fileURLToPath as fromURL } from 'node:url'
const cli = fromURL(new URL('../bin/cli.mjs', import.meta.url))
`
const project = {
  'bin/cli.mjs': "import './options.mjs'; throw new Error('indexing must never run the CLI')",
  'bin/options.mjs': 'export const verbose = false',
  'other/cli.mjs': '',
}

test('Node CLI launch is a line-numbered dependency in both full and compact impact', async t => {
  const { client } = sandbox(t, { ...project, [caller]: prelude + "run(process.execPath, [cli, '--help'])" })
  const api = client().api
  for (const compact of [false, true]) {
    const r = await api.call('impact', { paths: ['bin/options.mjs'], compact, focus: true, target: caller })
    assert.deepEqual(r.tests, [caller])
    assert.equal(r.trace.hard, true)
    assert.equal(r.trace.items.at(-1).type, 'subprocess')
    assert.equal(r.trace.items.at(-1).line, 4)
    assert.ok(r.focused.some(row => row.path === caller))
  }
  assert.deepEqual((await api.call('impact', { paths: ['other/cli.mjs'] })).tests, [])
})

test('namespace, CommonJS, fork, argument flags, explicit cwd and path helpers', async t => {
  const { client } = sandbox(t, {
    ...project,
    'test/a.test.cjs': `const { fork: start } = require('child_process')
      const path = require('node:path')
      start(path.join(__dirname, '..', 'bin', 'cli.mjs'))`,
    'test/b.test.ts': `import * as child from 'node:child_process'
      import path from 'node:path'
      const cwd = path.resolve(import.meta.dirname, '../bin')
      child.spawn('node', ['--no-warnings', 'cli.mjs'], { cwd })`,
    'test/c.test.mjs': `import { spawnSync } from 'child_process'
      import { fileURLToPath } from 'url'
      const entry = new URL('../bin/cli.mjs', import.meta.url)
      spawnSync(process.execPath, [fileURLToPath(entry), '--help'])`,
    'test/d.test.cjs': `const cp = require('node:child_process')
      const path = require('path')
      cp.execFile(process.execPath, [path.resolve(__dirname, '../bin/cli.mjs')], () => {})`,
  })
  const r = await client().api.call('impact', { paths: ['bin/cli.mjs'] })
  assert.deepEqual(r.tests.sort(), ['test/a.test.cjs', 'test/b.test.ts', 'test/c.test.mjs', 'test/d.test.cjs'])
})

test('mentions, shadowed bindings, non-Node commands and data arguments are not launch edges', async t => {
  const { client } = sandbox(t, {
    ...project,
    [caller]: prelude + `
      // run(process.execPath, [cli])
      function shadow(run) { run(process.execPath, [cli]) }
      function fake(process) { run(process.execPath, [cli]) }
      function arg(cli) { run(process.execPath, [cli]) }
      function alias(fromURL) { run(process.execPath, [fromURL(new URL('../bin/cli.mjs', import.meta.url))]) }
      run('echo', [cli])
      run(process.execPath, ['-e', cli])
      run(process.execPath, ['--require', cli])
      run(process.execPath, [cli], { shell: true })
      run(process.execPath, ['other/cli.mjs', cli], { cwd: fromURL(new URL('../', import.meta.url)) })
    `,
    'test/fake.test.mjs': "import { spawn } from './fake.mjs'; spawn('node', ['bin/cli.mjs'])",
    'test/fake.mjs': 'export function spawn() {}',
  })
  const api = client().api
  assert.deepEqual((await api.call('impact', { paths: ['bin/cli.mjs'] })).tests, [])
  assert.deepEqual((await api.call('impact', { paths: ['other/cli.mjs'] })).tests, [caller])
})

test('restricted launchers expose only known dependencies, never body, arguments or missing targets', async t => {
  const marker = 'synthetic-private-marker'
  const { client, state } = sandbox(t, {
    ...project,
    [caller]: prelude + `
      const password = '${marker}'
      run(process.execPath, [cli, password])
      run(process.execPath, [fromURL(new URL('../hidden-script.mjs', import.meta.url))])
    `,
  })
  const a = client()
  await a.enroll()
  const r = await a.request('impact', { paths: ['bin/cli.mjs'] })
  assert.deepEqual(r.tests, [caller])
  assert.ok(r.coverage.some(g => g.kind === 'restricted_source' && g.path === caller))
  await assert.rejects(a.request('read', { section: 'file', path: caller }), /OUT_OF_SCOPE/)
  a.close()
  const raw = fs.readFileSync(path.join(state, 'zhibian.sqlite'))
  for (const value of [marker, 'hidden-script.mjs']) {
    assert.ok(!raw.includes(value))
    assert.ok(!JSON.stringify(r).includes(value))
  }
})

test('unresolved scripts remain gaps and cached callers rebind when the script appears', async t => {
  const { client, write } = sandbox(t, {
    'bin/options.mjs': '',
    [caller]: prelude + `
      run(process.execPath, [cli])
      run(process.execPath, [process.env.SCRIPT])
      run(process.execPath, [fromURL(new URL('../../bin/cli.mjs', import.meta.url))])
    `,
  })
  const api = client().api
  const first = await api.call('impact', { paths: ['bin/options.mjs'] })
  assert.ok(first.coverage.some(g => g.path === caller && g.kind === 'unresolved'))
  assert.ok(first.coverage.some(g => g.path === caller && g.kind === 'dynamic'))
  write('bin/cli.mjs', '')
  const after = await api.call('impact', { paths: ['bin/cli.mjs'] })
  assert.deepEqual(after.tests, [caller])
  assert.equal(after.downstream[0].causes.length, 1)
  assert.ok(!after.coverage.some(g => g.path === caller && g.kind === 'unresolved'))
})
