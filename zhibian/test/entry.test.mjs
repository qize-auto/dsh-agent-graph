import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { sandbox } from './sandbox.mjs'

test('repository entry runs doctor, inspect, status and MCP config cleanly', (t) => {
  const { root, state } = sandbox(t)
  const repo = fileURLToPath(new URL('../../', import.meta.url))
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'))
  assert.equal(manifest.scripts.zhibian, 'node zhibian/cli.mjs')
  assert.equal(manifest.scripts['test:zhibian'], 'node --test zhibian/test/*.test.mjs')
  const run = (cmd, args = []) =>
    spawnSync(process.execPath, ['zhibian/cli.mjs', cmd, ...args], {
      cwd: repo,
      windowsHide: true,
      encoding: 'utf8',
    })
  const p = run('doctor')
  assert.equal(p.status, 0, p.stderr)
  assert.equal(JSON.parse(p.stdout).tools, 27)
  assert.equal(run('inspect', [root]).status, 0)
  const q = run('config', ['--root', root, '--state', state])
  assert.equal(q.status, 0, q.stderr)
  assert.ok(JSON.parse(q.stdout).mcpServers.zhibian.args.includes(state))
  assert.equal(fs.existsSync(state), false)
  const st = run('status', ['--root', root, '--state', state])
  assert.equal(st.status, 0, st.stderr)
  const stData = JSON.parse(st.stdout)
  assert.equal(stData.registered, false)
  assert.ok(typeof stData.files === 'number' && stData.roi)
  const initRes = run('init', ['--root', root, '--state', state, '--identity', 'universal-agent'])
  assert.equal(initRes.status, 0, initRes.stderr)
  const initData = JSON.parse(initRes.stdout)
  assert.equal(initData.doctor.ok, true)
  assert.ok(initData.client_configs.antigravity_or_cursor_json.mcpServers.zhibian.args.includes('mcp-auto'))
})
