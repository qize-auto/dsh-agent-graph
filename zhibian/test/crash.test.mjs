import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { sandbox } from './sandbox.mjs'

const runner = fileURLToPath(new URL('./clients/fault-worker.mjs', import.meta.url))
function worker(box, settings) {
  const child = spawn(process.execPath, [runner], { windowsHide: true, timeout: 30000 })
  const { root, state } = box
  let out = '',
    err = '',
    wake
  const ready = new Promise((resolve) => (wake = resolve))
  const finished = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.stdout.on('data', (b) => {
      out += b
      if (out.startsWith('ready\n')) wake()
    })
    child.stderr.on('data', (b) => (err += b))
    child.on('close', (exit) => {
      wake()
      try {
        const last = out.trim().split('\n').at(-1)
        resolve({ exit, err, ...(last && last !== 'ready' ? JSON.parse(last) : {}) })
      } catch (e) {
        reject(e)
      }
    })
  })
  child.stdin.end(JSON.stringify({ root, state, identity: 'A', ...settings }))
  return { ready, finished }
}
test('kill SQLite owner before commit leaves no acknowledged event or orphaned content', async (t) => {
  const box = sandbox(t)
  const a = box.client()
  const { project_id } = await a.enroll()
  const verify = () => a.request('audit', { action: 'verify' })
  const first = await verify()
  const r = await worker(box, { crash: 'transaction', request: { project_id, op_id: 'orphan' } }).finished
  assert.equal(r.exit, 91, r.err)
  assert.deepEqual(await verify(), first)
  assert.equal((await a.request('history', { lookup_op: 'orphan' })).total, 0)
})
test('six competing processes get one claim, one fence and no partial resource allocation', async (t) => {
  const box = sandbox(t)
  const a = box.client()
  const { project_id } = await a.enroll()
  const { task_id } = await a.create({ paths: ['a.ts', 'd.ts'] })
  const h = await a.next(task_id, 'claim', { action: 'release' })
  const barrier = path.join(box.dir, 'go')
  const children = Array.from({ length: 6 }, (_, i) =>
    worker(box, {
      identity: 'actor-' + i,
      barrier,
      tool: 'claim',
      request: { project_id, task_id, action: 'acquire', op_id: 'compete-' + i, task_rev: h.task_rev },
    })
  )
  await Promise.all(children.map((c) => c.ready))
  fs.writeFileSync(barrier, 'go')
  const results = await Promise.all(children.map((c) => c.finished))
  assert.equal(results.filter((x) => x.ok).length, 1, JSON.stringify(results))
  assert.ok(
    results.filter((x) => !x.ok).every((x) => ['STALE_REVISION', 'WRITE_CONFLICT'].includes(x.code)),
    JSON.stringify(results)
  )
  assert.equal((await a.request('audit', { action: 'verify' })).events, 4)
})
for (const crash of ['before', 'after'])
  test(
    'crash ' + crash + ' writing isolated candidate requires readback, never retries the write',
    async (t) => {
      const box = sandbox(t)
      const dest = path.join(box.dir, 'isolated')
      fs.mkdirSync(dest)
      const a = box.client('A', { sandbox: dest })
      const { project_id } = await a.enroll()
      const { task_id } = await a.create({ paths: ['a.ts'] })
      const effect_key = 'one'
      const p = await a.next(task_id, 'change', {
        action: 'prepare',
        feature_id: 'first',
        effect_key,
        paths: ['a.ts'],
        reason: 'patch',
        expected: 'new response',
      })
      const change_id = p.change_id
      const x = await a.next(task_id, 'change', {
        action: 'stage',
        change_id,
        effect_key,
        files: [{ path: 'a.ts', content: 'export const a=21' }],
      })
      const request = {
        ...(await a.version(task_id)),
        action: 'apply',
        op_id: 'write-once',
        project_id,
        change_id,
        effect_key,
        candidate_id: x.candidate_id,
      }
      const gone = await worker(box, { sandbox: dest, tool: 'change', crash, request }).finished
      assert.equal(gone.exit, 91, gone.err)
      assert.ok((await a.request('gate', { task_id })).reasons.includes('EFFECT_UNKNOWN'))
      await assert.rejects(a.request('change', request), /EFFECT_UNKNOWN/)
      const status = await a.next(task_id, 'change', {
        action: 'reconcile',
        change_id,
        effect_key,
        candidate_id: x.candidate_id,
      })
      assert.equal(status.state, crash === 'after' ? 'committed' : 'unknown')
      assert.equal(fs.readdirSync(dest).length, crash === 'after' ? 1 : 0)
      assert.equal((await a.request('audit', { action: 'verify' })).valid, true)
    }
  )

for (const crash of ['before', 'after'])
  test(
    'recovery crash ' +
      crash +
      ' rename leaves a discoverable reserved receipt and no repeated materialization',
    async (t) => {
      const box = sandbox(t)
      const restore = path.join(box.dir, 'recovery')
      const a = box.client('A', { restore })
      const { project_id, checkpoint_id } = await a.enroll()
      const { manifest } = await a.request('recover', { action: 'preview', checkpoint_id })
      const request = { action: 'restore', project_id, op_id: 'recovery-1', checkpoint_id, manifest }
      const lost = await worker(box, { restore, crash, tool: 'recover', request }).finished
      assert.equal(lost.exit, 91, lost.err)
      const lookup = await a.request('history', { action: 'operation', lookup_op: request.op_id })
      assert.equal(lookup.pending.state, 'pending')
      await assert.rejects(
        a.act('task', { op_id: request.op_id, action: 'create', goal: 'wrong reuse' }),
        /IDEMPOTENCY_CONFLICT/
      )
      await assert.rejects(a.request('recover', request), /EFFECT_UNKNOWN/)
      const status = await a.act('recover', { action: 'reconcile', lookup_op: request.op_id })
      assert.equal(status.state, crash === 'after' ? 'committed' : 'unknown')
      assert.equal(fs.existsSync(restore), crash === 'after')
      if (crash === 'after') {
        assert.equal(
          (await a.request('history', { action: 'operation', lookup_op: request.op_id })).effect.state,
          'committed'
        )
        assert.equal(fs.readFileSync(path.join(restore, 'a.ts'), 'utf8'), 'export const a=1')
      }
    }
  )
