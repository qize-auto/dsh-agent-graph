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
test('init --register and projects CLI manage multi-project registry cleanly and safely', (t) => {
  const { dir, root, state } = sandbox(t)
  const repo = fileURLToPath(new URL('../../', import.meta.url))
  const otherRoot = path.join(dir, 'second-repo')
  const otherState = path.join(dir, 'second-state')
  const regFile = path.join(dir, 'projects.json')
  fs.mkdirSync(otherRoot)
  fs.writeFileSync(path.join(otherRoot, 'index.js'), 'export const v = 1\n')
  const run = (cmd, args = []) =>
    spawnSync(process.execPath, ['zhibian/cli.mjs', cmd, ...args], {
      cwd: repo,
      windowsHide: true,
      encoding: 'utf8',
    })
  const r1 = run('init', ['--root', root, '--state', state, '--register', '--key', 'alpha', '--projects', regFile])
  assert.equal(r1.status, 0, r1.stdout + r1.stderr)
  const d1 = JSON.parse(r1.stdout)
  assert.equal(d1.registry.key, 'alpha')
  assert.ok(d1.client_configs.multi_project_json.mcpServers.zhibian.args.includes(regFile))
  const r2 = run('init', [
    '--root',
    otherRoot,
    '--state',
    otherState,
    '--register',
    '--key',
    'beta',
    '--projects',
    regFile,
  ])
  assert.equal(r2.status, 0, r2.stdout + r2.stderr)
  const listRes = run('projects', ['--projects', regFile])
  assert.equal(listRes.status, 0, listRes.stdout + listRes.stderr)
  const listed = JSON.parse(listRes.stdout)
  assert.equal(listed.count, 2)
  assert.deepEqual(listed.projects.map((x) => x.key).sort(), ['alpha', 'beta'])
  const openMulti = run('call', ['open', '--projects', regFile])
  assert.equal(openMulti.status, 0, openMulti.stdout + openMulti.stderr)
  assert.equal(JSON.parse(openMulti.stdout).selection_required, true)
  const rmRes = run('projects', ['--projects', regFile, '--remove', 'beta'])
  assert.equal(rmRes.status, 0, rmRes.stdout + rmRes.stderr)
  assert.deepEqual(JSON.parse(rmRes.stdout).remaining, ['alpha'])
})
test('run-tests CLI fails closed on failing command and only closes executed test files without touching unexecuted probes', async (t) => {
  const { root, state, client, write } = sandbox(t, {
    'src/calc.js': 'export const add = (a, b) => a + b\n',
    'test/calc.test.js': 'import { add } from "../src/calc.js"\nif (add(1, 2) !== 3) process.exit(1)\n',
    'test/probes/unrun_probe.js': 'import { add } from "../../src/calc.js"\nexport const p = add(2, 3)\n',
  })
  const repo = fileURLToPath(new URL('../../', import.meta.url))
  const a = client('tester')
  await a.enroll()
  const { task_id } = await a.create({ goal: 'update calc', paths: ['src/calc.js'], criteria: ['calc passes'] })
  write('src/calc.js', 'export const add = (a, b) => Number(a) + Number(b)\n')
  await a.next(task_id, 'changes', { action: 'record', reason: 'harden add' })
  a.close()
  const run = (args) =>
    spawnSync(process.execPath, ['zhibian/cli.mjs', 'run-tests', ...args], {
      cwd: repo,
      windowsHide: true,
      encoding: 'utf8',
    })
  const failRes = run([
    '--root',
    root,
    '--state',
    state,
    '--task',
    task_id,
    '--identity',
    'tester',
    '--cmd',
    `"${process.execPath}" -e "process.exit(1)"`,
  ])
  assert.notEqual(failRes.status, 0)
  const failData = JSON.parse(failRes.stdout)
  assert.equal(failData.ok, false)
  assert.equal(failData.closed_count, 0)
  const passRes = run([
    '--root',
    root,
    '--state',
    state,
    '--task',
    task_id,
    '--identity',
    'tester',
    '--cmd',
    `"${process.execPath}" test/calc.test.js`,
  ])
  assert.equal(passRes.status, 0, passRes.stdout + passRes.stderr)
  const passData = JSON.parse(passRes.stdout)
  assert.equal(passData.ok, true)
  assert.equal(passData.match_mode, 'parsed_from_cmd')
  assert.equal(passData.closed_count, 1)
  assert.deepEqual(passData.passed_objects, ['test/calc.test.js'])
  assert.ok(!passData.passed_objects.includes('test/probes/unrun_probe.js'))
  assert.ok(passData.output_sha256 && passData.basis_id)
  assert.equal(passData.remaining_required, 3)
})
