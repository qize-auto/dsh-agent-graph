import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'
import { digest } from '../common.mjs'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
function run(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', windowsHide: true })
  assert.ok(result.stdout, result.stderr)
  return JSON.parse(result.stdout)
}
test('live backup verifies without source or original DB, offline extraction and safe continuation', async (t) => {
  const { dir, client, root, state } = sandbox(t)
  const out = path.join(dir, 'archive'),
    restore = path.join(dir, 'copy'),
    next = path.join(dir, 'next')
  const a = client()
  const { project_id } = await a.enroll()
  const { task_id } = await a.create({ criteria: ['new test'], paths: ['a.ts'] })
  await a.next(task_id, 'task', { action: 'failure', text: 'failed attempted migration' })
  const saved = run('backup', '--state', state, '--out', out)
  assert.ok(saved.valid, JSON.stringify(saved))
  assert.equal(saved.events, 3)
  const args = ['--archive', out, '--manifest', saved.manifest]
  await a.next(task_id, 'task', { action: 'note', text: 'outside prior backup' })
  a.close()
  fs.renameSync(root, path.join(dir, 'unavailable-source'))
  fs.renameSync(state, path.join(dir, 'unavailable-state'))
  assert.equal(run('verify', ...args).events, 3)
  const p = run('extract', ...args, '--restore', restore)
  assert.ok(p.verified)
  assert.equal(fs.readFileSync(path.join(restore, 'a.ts'), 'utf8'), 'export const a=1')
  assert.equal(run('extract', ...args, '--restore', restore).error.code, 'EXISTS')
  const fork = run('fork', ...args, '--root', restore, '--state', next, '--identity', 'new')
  assert.ok(fork.committed, JSON.stringify(fork))
  assert.notEqual(fork.project_id, project_id)
  const b = client('new', { root: restore, state: next })
  const view = await b.api.call('resume', { task_id })
  assert.deepEqual(view.work.failed_attempts, ['failed attempted migration'])
  assert.equal(view.readiness.holder, null)
  assert.ok(view.verification.required.length)
  assert.equal(view.audit.event_head, 4)
  assert.equal(run('verify', ...args).manifest, saved.manifest)
})
test('digest mismatch, wrong directory, damaged archive, no overwrite', async (t) => {
  const { dir, client, root, state } = sandbox(t)
  const a = client()
  await a.enroll()
  const out = path.join(dir, 'archives')
  assert.equal(run('backup', '--state', state, '--out', root).error.code, 'OUT_OF_SCOPE')
  const saved = run('backup', '--state', state, '--out', out)
  assert.equal(run('backup', '--state', state, '--out', out).error.code, 'EXISTS')
  assert.equal(run('verify', '--archive', out, '--manifest', digest('wrong')).error.code, 'INTEGRITY')
  const archive = path.join(out, 'zhibian.sqlite')
  fs.appendFileSync(archive, 'x')
  const target = path.join(dir, 'never')
  assert.equal(
    run('extract', '--archive', out, '--manifest', saved.manifest, '--restore', target).error.code,
    'INTEGRITY'
  )
  assert.equal(fs.existsSync(target), false)
})
test('fork cannot import previous grants to a modified root or overwrite an existing DB', async (t) => {
  const { dir, client, root, state, write } = sandbox(t)
  const a = client()
  await a.enroll()
  const out = path.join(dir, 'archive')
  const saved = run('backup', '--state', state, '--out', out)
  const args = [
    'fork',
    '--archive',
    out,
    '--manifest',
    saved.manifest,
    '--root',
    root,
    '--state',
    path.join(dir, 'new'),
  ]
  assert.equal(run(...args).error.code, 'OUT_OF_SCOPE')
  write('a.ts', 'changed')
  const other = path.join(dir, 'other')
  fs.cpSync(root, other, { recursive: true })
  args[6] = other
  assert.equal(run(...args).error.code, 'RESTORE_MISMATCH')
})

test('projection can be reconstructed from checked event frames without writing damaged state', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { dir, client, state, write } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create({ criteria: ['approval'], paths: ['a.ts'] })
  for (let i = 0; i < 3; i++) {
    await a.next(task_id, 'task', { action: 'decision', text: 'choice ' + i })
    write('a.ts', 'export const a=' + (i + 2))
    await a.next(task_id, 'changes', { action: 'record', reason: 'change ' + i })
    await a.next(task_id, 'evidence', { action: 'pass', paths: ['a.ts'], detail: 'checked ' + i })
  }
  const original = await a.request('audit', { action: 'verify' })
  a.close()
  const dbFile = path.join(state, 'zhibian.sqlite')
  const old = new DatabaseSync(dbFile)
  old.exec("UPDATE head SET value='damaged' WHERE id=1")
  old.close()
  const damaged = digest(fs.readFileSync(dbFile))
  const out = path.join(dir, 'salvage')
  const restored = run('salvage', '--state', state, '--out', out)
  assert.ok(restored.valid, JSON.stringify(restored))
  assert.equal(restored.head, original.head)
  assert.equal(restored.events, original.events)
  assert.equal(restored.projection_rebuilt, true)
  assert.equal(digest(fs.readFileSync(dbFile)), damaged)
  const checked = run('verify', '--archive', out, '--manifest', restored.manifest)
  assert.equal(checked.valid, true)
  const copy = path.join(dir, 'source-copy'),
    next = path.join(dir, 'new-state')
  const opts = ['--archive', out, '--manifest', restored.manifest]
  assert.ok(run('extract', ...opts, '--restore', copy).verified)
  assert.ok(run('fork', ...opts, '--root', copy, '--state', next).committed)
  const fork = client('new', { root: copy, state: next })
  const packet = await fork.api.call('resume', { task_id })
  assert.deepEqual(packet.work.decisions, ['choice 0', 'choice 1', 'choice 2'])
  assert.equal(fs.readFileSync(path.join(copy, 'a.ts'), 'utf8'), 'export const a=4')
})
test('a missing recovery frame refuses a complete salvage', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { dir, client, state } = sandbox(t)
  const a = client()
  await a.enroll()
  await a.create()
  a.close()
  const db = new DatabaseSync(path.join(state, 'zhibian.sqlite'))
  const e = JSON.parse(db.prepare('SELECT body FROM events ORDER BY seq DESC LIMIT 1').get().body)
  try {
    assert.ok(e.projection_ref)
    db.prepare('DELETE FROM objects WHERE hash=?').run(e.projection_ref)
    db.exec("UPDATE head SET value='invalid' WHERE id=1")
  } finally {
    db.close()
  }
  const dest = path.join(dir, 'fail')
  assert.ok(
    ['OBJECT_MISSING', 'INTEGRITY'].includes(run('salvage', '--state', state, '--out', dest).error.code)
  )
  assert.equal(fs.existsSync(dest), false)
})
