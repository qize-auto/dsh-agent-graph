import test from 'node:test'
import path from 'node:path'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { sandbox } from './sandbox.mjs'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', windowsHide: true })
test('offline doctor exercises parser and database, demo covers a complete local recovery and never binds a real project', (t) => {
  const { root, state } = sandbox(t)
  const check = JSON.parse(run('doctor').stdout)
  assert.equal(check.sqlite_write, true)
  assert.equal(check.python.available, true)
  assert.equal(check.javascript.available, true)
  assert.equal(check.git.available, true)
  const result = run('demo')
  assert.equal(result.status, 0, result.stdout)
  const demo = JSON.parse(result.stdout)
  assert.equal(demo.hops, 6)
  assert.equal(demo.first_gate, 'block')
  assert.equal(demo.final_gate, 'pass')
  assert.equal(demo.received_by, 'second-agent')
  assert.equal(demo.restored, true)
  assert.equal(demo.production_permitted, false)
  assert.notEqual(run('demo', '--root', root, '--state', state).status, 0)
  assert.ok(!fs.existsSync(state))
})
test('human config paths remain literal, no credential values in exported configuration', (t) => {
  const { root, state, dir } = sandbox(t)
  const p = path.join(dir, 'new-auth')
  const result = spawnSync(process.execPath, [cli, 'authority', '--out', p, '--stdin'], {
    encoding: 'utf8',
    input: '{"A":["coordinator","worker"]}',
    windowsHide: true,
  })
  const { access, credentials } = JSON.parse(result.stdout)
  const file = credentials[0].file
  const config = run('config', '--root', root, '--state', state, '--access', access, '--credential', file)
  assert.equal(config.status, 0, config.stdout)
  assert.ok(!config.stdout.includes(fs.readFileSync(file, 'utf8')))
  assert.equal(JSON.parse(config.stdout).mcpServers.zhibian.args.includes('A'), true)
})
