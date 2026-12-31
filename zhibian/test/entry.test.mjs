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
  assert.equal(initData.profile, 'lite')
  assert.equal(initData.tools_exposed, 11)
  assert.ok(initData.client_configs.antigravity_or_cursor_json.mcpServers.zhibian.args.includes('mcp-auto'))
  const liteTools = JSON.parse(run('tools', ['--profile', 'lite']).stdout)
  const fullTools = JSON.parse(run('tools', ['--profile', 'full']).stdout)
  assert.equal(liteTools.length, 11)
  assert.equal(fullTools.length, 27)
  const liteCfg = JSON.parse(run('config', ['--root', root, '--state', state, '--profile', 'lite']).stdout)
  assert.ok(liteCfg.mcpServers.zhibian.args.includes('--profile') && liteCfg.mcpServers.zhibian.args.includes('lite'))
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
test('diff-impact runs zero-write working-tree and PR base analysis cleanly; run-tests resolves package.json scripts', async (t) => {
  const os = await import('node:os')
  const { execFileSync } = await import('node:child_process')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-diff-imp-'))
  const root = path.join(dir, 'repo')
  const state = path.join(dir, 'state')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(path.join(root, 'test', 'probes'), { recursive: true })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'core.autocrlf=false', '-c', 'user.name=Test', '-c', 'user.email=test@local', '-c', 'core.hooksPath=', ...args],
      { cwd: root, windowsHide: true }
    )
  git('init', '-q')
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'demo', type: 'module', scripts: { 'test:unit': 'node --test test/*.test.js' } })
  )
  fs.writeFileSync(path.join(root, 'src', 'calc.js'), 'export const add = (a, b) => a + b\n')
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'import { add } from "./calc.js"\nexport const out = add(1, 2)\n')
  fs.writeFileSync(path.join(root, 'test', 'calc.test.js'), 'import { add } from "../src/calc.js"\nif (add(1, 2) !== 3) process.exit(1)\n')
  fs.writeFileSync(path.join(root, 'test', 'probes', 'extra.js'), 'import { add } from "../../src/calc.js"\nexport const p = add(2, 2)\n')
  git('add', '.')
  git('commit', '-qm', 'base')
  fs.writeFileSync(path.join(root, 'src', 'calc.js'), 'export const add = (a, b) => Number(a) + Number(b)\n')
  const repo = fileURLToPath(new URL('../../', import.meta.url))
  const run = (args) =>
    spawnSync(process.execPath, ['zhibian/cli.mjs', ...args], {
      cwd: repo,
      windowsHide: true,
      encoding: 'utf8',
    })
  const wtRes = run(['diff-impact', '--root', root, '--state', state])
  assert.equal(wtRes.status, 0, wtRes.stdout + wtRes.stderr)
  assert.equal(fs.existsSync(state), false)
  const wt = JSON.parse(wtRes.stdout)
  assert.deepEqual(wt.changed_files, ['src/calc.js'])
  assert.ok(wt.focused.some((x) => x.path === 'src/app.js'))
  assert.ok(wt.tests_to_run.includes('test/calc.test.js'))
  git('add', 'src/calc.js')
  git('commit', '-qm', 'feature')
  const prRes = run(['diff-impact', '--root', root, '--state', state, '--base', 'HEAD~1'])
  assert.equal(prRes.status, 0, prRes.stdout + prRes.stderr)
  const pr = JSON.parse(prRes.stdout)
  assert.deepEqual(pr.changed_files, ['src/calc.js'])
  assert.equal(fs.existsSync(state), false)
  // Verify npm script resolution in run-tests (parsed_from_script) excludes unexecuted probe
  const { createService } = await import('../service.mjs')
  const api = createService({ root, state, identity: 'dev' })
  const { project_id } = await api.call('open', { mode: 'enroll', op_id: 'op-npm-enr' })
  const created = await api.call('task', {
    action: 'create',
    op_id: 'op-npm-t',
    project_id,
    goal: 'test npm script resolution',
    paths: ['src/calc.js'],
    criteria: ['ok'],
  })
  fs.writeFileSync(path.join(root, 'src', 'calc.js'), 'export const add = (a, b) => (+a) + (+b)\n')
  await api.call('changes', {
    action: 'record',
    op_id: 'op-npm-chg',
    project_id,
    task_id: created.task_id,
    task_rev: created.task_rev,
    lease_epoch: created.lease_epoch,
    reason: 'tweak calc',
  })
  api.close()
  const npmCmd = process.platform === 'win32' ? 'npm.cmd run test:unit' : 'npm run test:unit'
  const rtRes = run([
    'run-tests',
    '--root',
    root,
    '--state',
    state,
    '--task',
    created.task_id,
    '--identity',
    'dev',
    '--cmd',
    npmCmd,
  ])
  assert.equal(rtRes.status, 0, rtRes.stdout + rtRes.stderr)
  const rt = JSON.parse(rtRes.stdout)
  assert.equal(rt.ok, true)
  assert.equal(rt.match_mode, 'parsed_from_script')
  assert.deepEqual(rt.passed_objects, ['test/calc.test.js'])
})
test('auto state dir avoids same-basename collision, nested standalone project resists parent .git, and diff-impact handles no-HEAD repo', async (t) => {
  const os = await import('node:os')
  const { execFileSync } = await import('node:child_process')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-oss-p0-'))
  const repo = fileURLToPath(new URL('../../', import.meta.url))
  const run = (args, cwd = repo) =>
    spawnSync(process.execPath, [path.join(repo, 'zhibian', 'cli.mjs'), ...args], {
      cwd,
      windowsHide: true,
      encoding: 'utf8',
    })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  // 1. Same-basename repos in different parent paths must resolve to distinct state directories
  const repoA = path.join(dir, 'work', 'shared-name')
  const repoB = path.join(dir, 'personal', 'shared-name')
  fs.mkdirSync(repoA, { recursive: true })
  fs.mkdirSync(repoB, { recursive: true })
  fs.writeFileSync(path.join(repoA, 'a.js'), 'export const a = 1\n')
  fs.writeFileSync(path.join(repoB, 'b.js'), 'export const b = 2\n')
  const stA = JSON.parse(run(['status', '--root', repoA]).stdout)
  const stB = JSON.parse(run(['status', '--root', repoB]).stdout)
  assert.notEqual(stA.state, stB.state)
  assert.ok(path.basename(stA.state).startsWith('shared-name-'))
  assert.ok(path.basename(stB.state).startsWith('shared-name-'))

  // 2. Standalone nested project inside a parent misc .git repo must NOT swallow sibling repos
  const miscParent = path.join(dir, 'misc-workspace')
  const nestedApp = path.join(miscParent, 'my_radar')
  const siblingVendor = path.join(miscParent, 'vendor-research', 'OtherRepo')
  fs.mkdirSync(nestedApp, { recursive: true })
  fs.mkdirSync(siblingVendor, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: miscParent, windowsHide: true })
  fs.writeFileSync(path.join(nestedApp, 'pyproject.toml'), '[project]\nname = "my-radar"\n')
  fs.writeFileSync(path.join(nestedApp, '.gitignore'), '__pycache__/\n')
  fs.writeFileSync(path.join(nestedApp, 'main.py'), 'def run(): return 1\n')
  fs.writeFileSync(path.join(siblingVendor, 'lib.py'), 'def other(): return 2\n')
  const nestedStatus = JSON.parse(run(['status'], nestedApp).stdout)
  assert.equal(fs.realpathSync.native(nestedStatus.root), fs.realpathSync.native(nestedApp))
  assert.equal(nestedStatus.files, 3)

  // 3. diff-impact handles a fresh git init repository with zero commits (no HEAD yet)
  const freshGit = path.join(dir, 'fresh-git')
  fs.mkdirSync(freshGit, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: freshGit, windowsHide: true })
  fs.writeFileSync(path.join(freshGit, 'index.js'), 'export const x = 1\n')
  const diRes = run(['diff-impact', '--root', freshGit])
  assert.equal(diRes.status, 0, diRes.stdout + diRes.stderr)
  const di = JSON.parse(diRes.stdout)
  assert.deepEqual(di.changed_files, ['index.js'])
})
