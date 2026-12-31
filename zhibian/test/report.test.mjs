import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { sandbox } from './sandbox.mjs'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
const report = (root, state, out, ...extra) =>
  spawnSync(process.execPath, [cli, 'report', '--root', root, '--state', state, '--out', out, ...extra], {
    encoding: 'utf8',
    windowsHide: true,
  })
test('offline handover view is self-contained, escapes repository content and never embeds source bytes or credentials', (t) => {
  const { dir, root, state } = sandbox(t, {
    'README.md': '# App\n\n</script><script>window.tainted=1</script>',
    '.env': 'example_secret_value',
    'api.ts': 'export const willNotShow=1',
  })
  const file = path.join(dir, 'Report.html')
  const r = report(root, state, file)
  assert.equal(r.status, 0, r.stdout)
  assert.equal(fs.existsSync(state), false)
  const html = fs.readFileSync(file, 'utf8')
  assert.ok(html.includes('知变'))
  assert.ok(html.includes('Content-Security-Policy'))
  assert.ok(!html.includes('</script><script>window.tainted'))
  assert.ok(!html.includes('example_secret_value'))
  assert.ok(!html.includes('willNotShow'))
  assert.ok(!html.includes(root))
  assert.notEqual(report(root, state, file).status, 0)
  assert.notEqual(report(root, state, path.join(root, 'hidden.html')).status, 0)
})
test('task and project decisions, path counts, history and active obligations share a snapshot', async (t) => {
  const { dir, client, root, state, write } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create({ goal: 'reconcile totals', criteria: ['zero totals allowed'] })
  write('a.ts', 'export const a=5')
  await a.next(task_id, 'changes', { action: 'record', reason: 'check all linked customers' })
  const expected = await a.request('gate', { task_id })
  const file = path.join(dir, 'task.html')
  const r = report(root, state, file, '--task', task_id)
  assert.equal(r.status, 0, r.stdout)
  const result = JSON.parse(r.stdout)
  assert.equal(result.snapshot_id, expected.snapshot_id)
  assert.equal(result.pending, expected.counts.required)
  assert.ok(fs.readFileSync(file, 'utf8').includes('reconcile totals'))
  assert.ok(fs.readFileSync(file, 'utf8').includes('check all linked customers'))
})
test('offline report exports runtime blind spots safely without leaking source code or restricted files', (t) => {
  const { dir, root, state } = sandbox(t, {
    'src/socket.js': 'export function open(u){ const secretLine = 42; return new WebSocket(u) }\n',
    'src/secret_eval.js': 'const token = "example_secret_value"; eval("secret_payload_never_show")\n',
  })
  const file = path.join(dir, 'blindspots.html')
  const r = report(root, state, file)
  assert.equal(r.status, 0, r.stdout)
  const html = fs.readFileSync(file, 'utf8')
  const dataMatch = /<script id="data" type="application\/json"[^>]*>([\s\S]*?)<\/script>/.exec(html)
  assert.ok(dataMatch)
  const parsed = JSON.parse(dataMatch[1])
  assert.ok(html.includes('运行时盲区'))
  assert.ok(
    parsed.runtime_blind_spots.some(
      (x) => x.path === 'src/socket.js' && x.kind === 'async_messaging' && x.line === 1 && x.match === 'WebSocket'
    )
  )
  assert.equal(
    parsed.runtime_blind_spots.some((x) => x.path === 'src/secret_eval.js'),
    false
  )
  assert.equal(parsed.roi.runtime_blind_spot_files, 1)
  assert.ok(!html.includes('secretLine'))
  assert.ok(!html.includes('example_secret_value'))
  assert.ok(!html.includes('secret_payload_never_show'))
  assert.ok(Array.isArray(parsed.hubs))
  assert.ok(html.includes('高置信聚焦（Hub剪枝）'))
})
test('offline report exports high-degree hubs cleanly for interactive focus pruning', (t) => {
  const files = {}
  const imports = []
  for (let i = 0; i < 10; i++) {
    files[`src/p${i}.js`] = `export const p${i} = ${i}\n`
    imports.push(`import { p${i} } from "./p${i}.js"`)
    files[`src/c${i}.js`] = `import { hub } from "./hub.js"\nexport const c${i} = hub\n`
  }
  files['src/hub.js'] = imports.join('\n') + '\nexport const hub = p0\n'
  const { dir, root, state } = sandbox(t, files)
  const file = path.join(dir, 'hubs.html')
  const r = report(root, state, file)
  assert.equal(r.status, 0, r.stdout)
  const html = fs.readFileSync(file, 'utf8')
  const parsed = JSON.parse(/<script id="data" type="application\/json"[^>]*>([\s\S]*?)<\/script>/.exec(html)[1])
  assert.ok(parsed.hubs.includes('src/hub.js'))
})
