import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { createService } from '../service.mjs'
import { randomUUID } from 'node:crypto'
test('Git HEAD, staged version, untracked and working bytes restored independently', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'z-git-'))
  const root = path.join(dir, 'repo'),
    state = path.join(dir, 'db')
  fs.mkdirSync(root)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@invalid.local',
        '-c',
        'core.hooksPath=',
        ...args,
      ],
      { cwd: root, windowsHide: true }
    )
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  git('init', '-q')
  const f = path.join(root, '文档 空格.md')
  fs.writeFileSync(f, 'first')
  git('add', '.')
  git('commit', '-qm', 'fixture')
  fs.writeFileSync(f, 'second')
  git('add', '.')
  fs.writeFileSync(f, 'third')
  fs.writeFileSync(path.join(root, 'user.txt'), 'my pending edit')
  const api = createService({ root, state })
  const { project_id } = await api.call('open', { mode: 'enroll', op_id: randomUUID() })
  const cp = await api.call('checkpoint', {
    project_id,
    op_id: randomUUID(),
    reason: 'three independent layers',
  })
  api.close()
  for (const [layer, value] of [
    ['head', 'first'],
    ['index', 'second'],
    ['working', 'third'],
  ]) {
    const restore = path.join(dir, 'out-' + layer)
    const reader = createService({ root, state, restore })
    const r = await reader.call('recover', {
      project_id,
      checkpoint_id: cp.checkpoint_id,
      action: 'restore',
      op_id: randomUUID(),
      manifest: cp.manifest,
      layer,
    })
    assert.ok(r.verified)
    assert.equal(fs.readFileSync(path.join(restore, path.basename(f)), 'utf8'), value)
    assert.equal(fs.existsSync(path.join(restore, 'user.txt')), layer === 'working')
    reader.close()
  }
})
