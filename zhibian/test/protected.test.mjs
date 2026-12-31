import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { sandbox } from './sandbox.mjs'
import { provision } from '../authority.mjs'
import { invoke } from '../protocol.mjs'
import { randomUUID } from 'node:crypto'

test('protected content may be used in an isolated draft only under a checkpoint-specific grant', async (t) => {
  const { root, dir, client } = sandbox(t)
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true })
  const { access, credentials } = provision(path.join(dir, 'auth'), {
    mgr: ['coordinator'],
    worker: ['worker'],
  })
  const [mgr, worker] = credentials.map((c) => client(c.name, { access, credential: c.file }))
  const { project_id, checkpoint_id } = await mgr.enroll()
  const { task_id } = await worker.create({ paths: ['a.ts'] })
  const prepare = (key) =>
    worker.next(task_id, 'change', {
      action: 'prepare',
      paths: ['a.ts'],
      effect_key: key,
      feature_id: 'feature',
      reason: 'preserve manual work',
      expected: 'adjusted copy',
    })
  await assert.rejects(prepare('first'), /PROTECTED_WRITE/)
  const grant = async (c, manifest) =>
    invoke(c.api, 'audit', {
      ...(await c.version(task_id)),
      action: 'adopt',
      paths: ['a.ts'],
      op_id: randomUUID(),
      project_id,
      checkpoint_id,
      manifest,
      reason: 'use original in a disposable copy',
    })
  const cp = await worker.request('recover', { checkpoint_id })
  await assert.rejects(grant(mgr, 'bad'), /STALE_REVISION/)
  await assert.rejects(grant(worker, cp.manifest), /ACCESS_DENIED/)
  const approved = await grant(mgr, cp.manifest)
  assert.equal(approved.scope, 'isolated_copy')
  await prepare('permitted')
  await worker.next(task_id, 'claim', { action: 'release' })
  await worker.next(task_id, 'claim', { action: 'acquire' })
  await assert.rejects(prepare('stale'), /PROTECTED_WRITE/)
  assert.equal(fs.readFileSync(path.join(root, 'a.ts'), 'utf8'), 'export const a=1')
})
