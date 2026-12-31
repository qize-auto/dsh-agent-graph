import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { sandbox } from './sandbox.mjs'

function rules(t) {
  const s = sandbox(t)
  const contracts = path.join(s.dir, 'rules.json')
  const set = (extra) =>
    fs.writeFileSync(
      contracts,
      JSON.stringify({ schemaVersion: 2, edges: [], excludeRootDirs: ['private-dir'], ...extra })
    )
  set({})
  return { ...s, set, contracts }
}
test('excluded directory deleted before registration stays excluded in both Git layers', async (t) => {
  const { root, write, client, contracts, state } = rules(t)
  const git = (...args) =>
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
        'user.email=f@example.invalid',
        ...args,
      ],
      { cwd: root, windowsHide: true }
    )
  git('init', '-q')
  const secret = 'SENSITIVE_OLD_MATERIAL_NOT_FOR_ARCHIVE'
  write('private-dir/old.txt', secret)
  git('add', '.')
  git('commit', '-qm', 'base')
  fs.rmSync(path.join(root, 'private-dir'), { recursive: true })
  const a = client('A', { contracts })
  const { checkpoint_id } = await a.enroll()
  for (const layer of ['head', 'index']) {
    const preview = await a.request('recover', { action: 'preview', checkpoint_id, layer })
    assert.ok(!preview.entries.items.some((x) => x.path.startsWith('private-dir/')))
    assert.ok(preview.excluded.some((x) => x.endsWith('private-dir/old.txt')))
  }
  a.close()
  assert.ok(!fs.readFileSync(path.join(state, 'zhibian.sqlite')).includes(secret))
})
test('live policy drift fences a connected actor and cached reads', async (t) => {
  const { client, contracts, set } = rules(t)
  const a = client('A', { contracts })
  await a.enroll()
  const { task_id } = await a.create()
  set({ excludeRootDirs: ['a.ts'] })
  await assert.rejects(a.request('read', { section: 'file', path: 'a.ts' }), /POLICY_DRIFT/)
  await assert.rejects(a.next(task_id, 'changes', { action: 'record', reason: 'drift' }), /POLICY_DRIFT/)
})
test('a missing excluded subtree cannot be staged back through the draft path', async (t) => {
  const { client, contracts } = rules(t)
  const a = client('A', { contracts })
  await a.enroll()
  const { task_id } = await a.create({ paths: ['*'] })
  await assert.rejects(
    a.next(task_id, 'change', {
      action: 'prepare',
      reason: 'new file',
      feature_id: 'internal',
      effect_key: 'change33',
      paths: ['private-dir/note.txt'],
      expected: 'new',
    }),
    /OUT_OF_SCOPE|PROTECTED_WRITE/
  )
})
test('linked files, credential material and unsupported bytes never enter the ordinary content store', async (t) => {
  const { dir, root, client, write, state } = rules(t)
  const secret = 'DO_NOT_COPY_LINKED_PRIVATE_MATERIAL'
  const src = path.join(dir, 'user.txt')
  fs.writeFileSync(src, secret)
  fs.linkSync(src, path.join(root, 'link.txt'))
  write('account.token', secret)
  write('private.p8', secret)
  const a = client()
  await a.enroll()
  const gaps = await a.request('read', { section: 'gaps' })
  assert.ok(gaps.items.some((g) => g.path === 'link.txt' && g.kind === 'hardlink'))
  for (const name of ['account.token', 'private.p8', 'link.txt']) {
    await assert.rejects(a.request('read', { section: 'file', path: name }), /OUT_OF_SCOPE/)
  }
  a.close()
  assert.ok(!fs.readFileSync(path.join(state, 'zhibian.sqlite')).includes(secret))
})
