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
