import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { sandbox } from './sandbox.mjs'

function prepare(t) {
  const box = sandbox(t)
  const main = box.root,
    linked = path.join(box.dir, 'linked project')
  const git = (where, ...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.hooksPath=',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.invalid',
        ...args,
      ],
      { cwd: where, windowsHide: true }
    )
  git(main, 'init', '-q')
  git(main, 'add', '.')
  git(main, 'commit', '-qm', 'base')
  git(main, 'worktree', 'add', '-q', '-b', 'linked-project', linked)
  return { ...box, linked, git: (args) => git(linked, ...args), gitCommon: path.join(main, '.git') }
}
test('linked worktree requires separately authorized metadata; identity and staged files stay separate', async (t) => {
  const { linked, client, dir, gitCommon, git } = prepare(t)
  const state = path.join(dir, 'linked-state')
  const opts = { root: linked, state }
  const unsafe = await client('user', opts).request('open')
  assert.ok(unsafe.inventory.gaps.some((x) => x.kind === 'git_unavailable'))
  fs.writeFileSync(path.join(linked, 'a.ts'), 'export const a=6')
  git(['add', 'a.ts'])
  fs.writeFileSync(path.join(linked, 'a.ts'), 'export const a=7')
  const a = client('user', { ...opts, gitCommon })
  const x = await a.enroll()
  assert.equal(x.inventory.git.linked, true)
  assert.equal(x.inventory.git.branch, 'linked-project')
  assert.equal(x.inventory.git.staged, 1)
  assert.equal(x.inventory.git.unstaged, 1)
  assert.equal(x.inventory.gap_count, 0)
  const preview = await a.request('recover', { layer: 'index', action: 'preview' })
  assert.equal(preview.entries.total, 4)
  assert.ok(!preview.entries.items.some((x) => x.path === '.git'))
  await assert.rejects(client('user', { state }).request('open'), /WRONG_PROJECT/)
  const wrong = client('user', { ...opts, state: path.join(dir, 'wrong'), gitCommon: dir })
  await assert.rejects(wrong.request('open'), /WRONG_PROJECT|OUT_OF_SCOPE/)
})
test('a forged or changed git pointer does not redirect an existing project service', async (t) => {
  const { client, linked, gitCommon } = prepare(t)
  const a = client('actor', { root: linked, gitCommon })
  await a.enroll()
  const marker = fs.openSync(path.join(linked, '.git'), 'r+')
  try {
    fs.ftruncateSync(marker, 0)
    fs.writeFileSync(marker, 'gitdir: ' + gitCommon + '\n')
  } finally {
    fs.closeSync(marker)
  }
  await assert.rejects(a.request('open'), /WRONG_PROJECT|OUT_OF_SCOPE/)
})
