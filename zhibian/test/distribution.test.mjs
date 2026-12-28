import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { sandbox } from './sandbox.mjs'
const dist = fileURLToPath(new URL('../distribution/', import.meta.url))
test('Windows launcher uses its own runtime and resolves script relative to itself', () => {
  const batch = fs.readFileSync(path.join(dist, 'zhibian.cmd'), 'utf8')
  assert.ok(batch.includes('"%~dp0runtime\\node.exe" "%~dp0app\\cli.mjs" %*'))
  assert.ok(!batch.toLowerCase().includes('start '))
  assert.ok(batch.toLowerCase().includes('disabledelayedexpansion'))
})
test('guided read-only config is extractable from a clean working directory without an implicit enrollment', (t) => {
  const { root, dir } = sandbox(t)
  const output = path.join(dir, 'settings.json')
  const run = () =>
    spawnSync(
      process.execPath,
      [path.join(dist, 'setup.mjs'), '--config', root, output, 'inspect', 'agent-one'],
      { cwd: dir, encoding: 'utf8', windowsHide: true }
    )
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  const data = JSON.parse(fs.readFileSync(output, 'utf8'))
  assert.ok(data.mcpServers.zhibian.args.includes('agent-one'))
  assert.ok(data.mcpServers.zhibian.args.includes('inspect'))
  assert.notEqual(run().status, 0)
  assert.equal(fs.readdirSync(root).length, 4)
})
test('packaging rejects missing or mismatched runtime hashes before staging a distribution', (t) => {
  const { dir } = sandbox(t)
  const out = path.join(dir, 'dist')
  const script = path.join(dist, 'build.py')
  const r = spawnSync(
    process.platform === 'win32' ? 'python' : 'python3',
    ['-I', '-B', script, '--runtime', dir, '--out', out],
    { encoding: 'utf8', windowsHide: true }
  )
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /RUNTIME_MISMATCH/)
  assert.ok(!fs.existsSync(out))
})
