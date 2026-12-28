import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { sandbox } from './sandbox.mjs'

test('repository entry runs doctor, inspect and MCP config; old plugin entry stays intact', (t) => {
  const { root, state } = sandbox(t)
  const repo = fileURLToPath(new URL('../../', import.meta.url))
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
  assert.equal(manifest.main, 'lib/index.js')
  assert.equal(manifest.scripts.zhibian, 'node zhibian/cli.mjs')
  const run = (cmd, args = []) =>
    spawnSync(process.execPath, ['zhibian/cli.mjs', cmd, ...args], {
      cwd: repo,
      windowsHide: true,
      encoding: 'utf8',
    })
  const p = run('doctor')
  assert.equal(p.status, 0, p.stderr)
  assert.equal(JSON.parse(p.stdout).tools, 24)
  assert.equal(run('inspect', [root]).status, 0)
  const q = run('config', ['--root', root, '--state', state])
  assert.equal(q.status, 0, q.stderr)
  assert.ok(JSON.parse(q.stdout).mcpServers.zhibian.args.includes(state))
  assert.equal(fs.existsSync(state), false)
})
