import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { sandbox } from './sandbox.mjs'
import { createEndpoint } from '../registry.mjs'
import { invoke } from '../protocol.mjs'

function registry(t) {
  const { dir, root, state } = sandbox(t)
  const other = path.join(dir, 'other'),
    state2 = path.join(dir, 'other-state'),
    projects = path.join(dir, 'catalog.json')
  fs.mkdirSync(other)
  fs.writeFileSync(path.join(other, 'index.ts'), 'export const x=23')
  const list = {
    version: 1,
    projects: { shop: { root, state }, library: { root: other, state: state2, mode: 'inspect' } },
  }
  const save = () => fs.writeFileSync(projects, JSON.stringify(list))
  save()
  return { dir, root, state, other, state2, projects, list, save }
}
test('explicit authorized project selection only. Prior client state cannot select or change another project', async (t) => {
  const { projects, state2, save, list, state } = registry(t)
  const api = createEndpoint({ projects, identity: 'a' })
  t.after(() => api.close())
  const call = (name, input = {}) => invoke(api, name, input)
  const available = await call('open')
  assert.equal(available.selection_required, true)
  assert.deepEqual(
    available.projects.map((x) => x.key),
    ['shop', 'library']
  )
  const a = await call('open', { project_key: 'shop', mode: 'enroll', op_id: 'first' })
  await assert.rejects(
    call('task', { action: 'create', goal: 'wrong', project_id: a.project_id, op_id: 'wrong' }),
    /SELECT_PROJECT/
  )
  await assert.rejects(
    call('open', { project_key: 'library', mode: 'enroll', op_id: 'write' }),
    /ACCESS_DENIED/
  )
  await assert.rejects(call('open', { project_key: 'wrong' }), (error) => {
    assert.equal(error.code, 'UNKNOWN_PROJECT')
    assert.deepEqual(error.detail, { available_projects: ['shop', 'library'] })
    assert.match(error.message, /project_key/)
    assert.doesNotMatch(error.message, /wrong/)
    return true
  })
  await assert.rejects(
    call('impact', { project_key: 'library', project_id: a.project_id, paths: ['index.ts'] }),
    /WRONG_PROJECT/
  )
  assert.equal(fs.existsSync(state2), false)
  assert.equal((await call('read', { project_key: 'library', section: 'inventory' })).total, 1)
  delete list.projects.library
  save()
  await assert.rejects(call('read', { project_key: 'library' }), /POLICY_DRIFT/)
  api.close()
  fs.renameSync(state, state + '-closed')
})
test('registry rejects overlapping boundaries, CLI config never copies directory contents or token values', (t) => {
  const { projects, list, save, root, other } = registry(t)
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
  const r = spawnSync(process.execPath, [cli, 'config', '--projects', projects, '--identity', 'alice'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(r.status, 0, r.stdout)
  const row = JSON.parse(r.stdout).mcpServers.zhibian
  assert.ok(row.args.includes(projects) && !row.args.includes(root) && !row.args.includes(other))
  list.projects.library.state = path.join(root, 'somewhere')
  save()
  assert.throws(() => createEndpoint({ projects }), /OUT_OF_SCOPE/)
})
