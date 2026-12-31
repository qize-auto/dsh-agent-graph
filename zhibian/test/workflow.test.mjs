import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Ajv from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import { createService } from '../service.mjs'

const ajv = new Ajv({ strict: false, allErrors: true })
formats(ajv)
const packet = ajv.compile(
  JSON.parse(fs.readFileSync(new URL('../contracts/handoff-v2.json', import.meta.url)))
)
export function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'z-work-'))
  const root = path.join(dir, 'project'),
    state = path.join(dir, 'outside')
  fs.mkdirSync(root)
  const write = (p, v) =>
    v === null ? fs.unlinkSync(path.join(root, p)) : fs.writeFileSync(path.join(root, p), v)
  write('a.ts', 'export const a=1')
  write('b.ts', "import {a} from './a'; export const b=a")
  write('c.ts', "import './b'")
  write('x.ts', 'export const x=1')
  const api = createService({ root, state, identity: 'alpha', ...options })
  t.after(() => {
    api.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, state, write, root, api }
}
async function client(t) {
  const env = setup(t)
  const { project_id } = await env.api.call('open', { mode: 'enroll', op_id: randomUUID() })
  const act = (name, input) => env.api.call(name, { project_id, op_id: randomUUID(), ...input })
  const task = await act('task', {
    action: 'create',
    goal: 'change price',
    criteria: ['verify units'],
    constraints: ['do not publish'],
  })
  const task_id = task.task_id
  const next = async (name, fields = {}) => {
    const p = await env.api.call('resume', { project_id, task_id })
    assert.ok(packet(p), JSON.stringify(packet.errors))
    return act(name, {
      task_id,
      task_rev: p.versions.task_rev,
      lease_epoch: p.versions.lease_epoch,
      basis: p.impact_state.basis_id,
      ...fields,
    })
  }
  const gate = () => env.api.call('gate', { project_id, task_id })
  return { ...env, project_id, task_id, next, gate }
}
test('revision-bound plans, persistent reopening, failure and scope of a gate', async (t) => {
  const { write, next, gate } = await client(t)
  await next('plan', { action: 'save', paths: ['a.ts'], reason: 'value change' })
  write('a.ts', 'export const a=2')
  const c = await next('changes', { action: 'record', reason: 'first delta' })
  assert.ok(c.affected_count >= 3)
  assert.equal((await gate()).status, 'block')
  await next('evidence', {
    action: 'pass',
    paths: ['c.ts'],
    detail: 'read downstream call and verified import',
  })
  assert.ok(!(await gate()).required.some((r) => r.object === 'c.ts'))
  write('b.ts', "import {a} from './a'; export const b=a+1")
  assert.ok((await gate()).required.some((r) => r.object === 'c.ts'))
  await next('changes', { action: 'record', reason: 'adapted consumer' })
  await next('evidence', {
    action: 'fail',
    paths: ['b.ts'],
    detail: 'failing test',
    requirement: 'verify units',
  })
  assert.equal((await gate()).status, 'block')
  await assert.rejects(next('task', { action: 'complete' }), /BLOCK|NOT_READY|MISSING/)
})
test('a stale basis, unscoped deletion and unsupported seal cannot silently pass', async (t) => {
  const { write, next, gate } = await client(t)
  const old = await gate()
  write('x.ts', null)
  await assert.rejects(
    next('evidence', { action: 'pass', basis: old.basis_id, paths: ['x.ts'], detail: 'old version' }),
    /STALE/
  )
  const missing = await gate()
  assert.ok(missing.required.some((r) => r.object === 'x.ts'))
  await assert.rejects(next('seal', { action: 'request' }), /UNAVAILABLE|NOT_CONFIGURED|NOT_READY/)
})
test('corrections and failed strategies survive a fresh view', async (t) => {
  const { next, api, project_id, task_id } = await client(t)
  await next('task', { action: 'decision', text: 'use utc time' })
  await next('task', { action: 'failure', text: 'never clear all' })
  await next('task', { action: 'correct', text: 'only use local time', reason: 'new requirement' })
  const view = await api.call('resume', { project_id, task_id })
  assert.ok(view.instructions.some((r) => r.text === 'only use local time'))
  assert.deepEqual(view.work.failed_attempts, ['never clear all'])
  assert.equal(view.decision.production_permitted, false)
})
test('plan and evidence return refreshed basis_id so sequential passes do not need extra gate calls', async (t) => {
  const { write, api, project_id, task_id } = await client(t)
  let rev = 1
  const lease_epoch = 1
  const plan = await api.call('plan', {
    project_id,
    task_id,
    task_rev: rev,
    lease_epoch,
    op_id: 'op-basis-plan',
    action: 'save',
    paths: ['a.ts'],
    reason: 'chain basis test',
  })
  assert.ok(plan.basis_id)
  rev = plan.task_rev
  write('a.ts', 'export const a=3')
  const rec = await api.call('changes', {
    project_id,
    task_id,
    task_rev: rev,
    lease_epoch,
    op_id: 'op-basis-changes',
    action: 'record',
    reason: 'update a',
  })
  assert.ok(rec.basis_id)
  rev = rec.task_rev
  const ev1 = await api.call('evidence', {
    project_id,
    task_id,
    task_rev: rev,
    lease_epoch,
    op_id: 'op-basis-ev1',
    action: 'pass',
    basis: rec.basis_id,
    paths: ['a.ts'],
    detail: 'verified a.ts directly',
  })
  assert.ok(ev1.basis_id)
  assert.notEqual(ev1.basis_id, rec.basis_id)
  const ev2 = await api.call('evidence', {
    project_id,
    task_id,
    task_rev: rev,
    lease_epoch,
    op_id: 'op-basis-ev2',
    action: 'pass',
    basis: ev1.basis_id,
    paths: ['b.ts'],
    detail: 'verified b.ts using basis_id returned by ev1 without extra gate call',
  })
  assert.ok(ev2.basis_id)
  assert.notEqual(ev2.basis_id, ev1.basis_id)
})
test('gate/omissions compact mode shrinks payload without losing actionable causes and task list exposes expired/active_only', async (t) => {
  const { write, next, api, project_id, task_id } = await client(t)
  await next('plan', { action: 'save', paths: ['a.ts'], reason: 'compact test' })
  write('a.ts', 'export const a=9')
  await next('changes', { action: 'record', reason: 'delta for compact' })
  const fullGate = await api.call('gate', { project_id, task_id })
  const compactGate = await api.call('gate', { project_id, task_id, compact: true })
  assert.equal(compactGate.compact, true)
  assert.equal(compactGate.basis_id, fullGate.basis_id)
  assert.equal(compactGate.required.length, fullGate.required.length)
  assert.ok(compactGate.required.every((r) => r.id && r.object && typeof r.remaining_count === 'number' && Array.isArray(r.remaining_causes)))
  assert.ok(JSON.stringify(compactGate).length < JSON.stringify(fullGate).length)
  const listed = await api.call('task', { project_id, action: 'list', active_only: true })
  assert.ok(listed.tasks.length >= 1)
  assert.ok(listed.tasks.every((x) => x.status === 'active' && x.expired === false))
})
test('shared append docs avoid WRITE_CONFLICT, auto TS-Python contract connects types.ts, and report exposes ROI', async (t) => {
  const { sandbox } = await import('./sandbox.mjs')
  const { client: makeClient } = sandbox(t, {
    'backend/models.py': 'class ThemeLadderItem(BaseModel):\n    name: str\n',
    'backend/routes.py': 'from backend.models import ThemeLadderItem\n@app.get("/api/themes/ladder")\ndef ladder(): pass\n',
    'frontend/types.ts': 'export interface ThemeLadderItem { name: string }\n',
    'frontend/api.ts': 'import { ThemeLadderItem } from "./types"\nexport function getLadder(){ return fetch("/api/themes/ladder") }\n',
    'WORK_LOG.md': '# log\n',
    'code_a.js': 'export const a = 1\n',
    'code_b.js': 'export const b = 2\n',
  })
  const a = makeClient('agent-a')
  const b = makeClient('agent-b')
  const opened = await a.enroll()
  const imp = await a.request('impact', { paths: ['backend/models.py'], focus: true })
  assert.ok(imp.downstream.some((d) => d.path === 'frontend/types.ts'))
  assert.ok(imp.focused.some((d) => d.path === 'frontend/types.ts'))
  const tA = await a.request('task', {
    action: 'create',
    op_id: 'op-shared-a',
    goal: 'task A',
    paths: ['code_a.js', 'WORK_LOG.md'],
    criteria: ['ok'],
  })
  const tB = await b.request('task', {
    action: 'create',
    op_id: 'op-shared-b',
    goal: 'task B',
    paths: ['code_b.js', 'WORK_LOG.md'],
    criteria: ['ok'],
  })
  assert.ok(tA.task_id && tB.task_id)
  const rep = a.api.report(tA.task_id)
  assert.ok(rep.roi && typeof rep.roi.cross_lang_contracts === 'number' && rep.roi.cross_lang_contracts >= 1)
  a.close()
  b.close()
})
test('impact compact mode shrinks payload and policy supports custom sharedAppendDocs and focusStopwords', async (t) => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { sandbox } = await import('./sandbox.mjs')
  const { dir, client: makeClient } = sandbox(t, {
    'patrol_daily.md': '# patrol\n',
    'docs/notes.md': '# notes\n',
    'a.js': 'export const a = 1\n',
    'b.js': 'import { a } from "./a.js"\nexport const b = a\n',
    'c.js': 'import { b } from "./b.js"\nexport const c = b\n',
  })
  const contractsPath = path.join(dir, 'zhibian.json')
  fs.writeFileSync(
    contractsPath,
    JSON.stringify({
      schemaVersion: 2,
      edges: [],
      sharedAppendDocs: ['patrol_*.md', 'docs/notes.md'],
      focusStopwords: ['customnoise'],
    })
  )
  const a = makeClient('agent-a', { contracts: contractsPath })
  const b = makeClient('agent-b', { contracts: contractsPath })
  await a.enroll()
  const fullImp = await a.request('impact', { paths: ['a.js'], focus: true, priority: true })
  const compactImp = await a.request('impact', { paths: ['a.js'], compact: true })
  assert.equal(compactImp.compact, true)
  assert.equal(compactImp.downstream, undefined)
  assert.ok(Array.isArray(compactImp.focused) && compactImp.focused.some((x) => x.path === 'b.js'))
  assert.equal(compactImp.counts.downstream, fullImp.downstream.length)
  assert.ok(compactImp.basis_id)
  assert.ok(JSON.stringify(compactImp).length < JSON.stringify(fullImp).length)
  const tA = await a.request('task', {
    action: 'create',
    op_id: 'op-pol-a',
    goal: 'task A custom shared doc',
    paths: ['a.js', 'patrol_daily.md', 'docs/notes.md'],
    criteria: ['ok'],
  })
  const tB = await b.request('task', {
    action: 'create',
    op_id: 'op-pol-b',
    goal: 'task B custom shared doc',
    paths: ['c.js', 'patrol_daily.md', 'docs/notes.md'],
    criteria: ['ok'],
  })
  assert.ok(tA.task_id && tB.task_id)
  await assert.rejects(
    b.request('task', {
      action: 'create',
      op_id: 'op-pol-conflict',
      goal: 'conflict on code',
      paths: ['a.js'],
      criteria: ['ok'],
    }),
    /WRITE_CONFLICT/
  )
  a.close()
  b.close()
})
test('sync_git_commit preserves verified obligations on same-content commit while failing closed on index divergence', async (t) => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const { createService } = await import('../service.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-sync-commit-'))
  const root = path.join(dir, 'repo')
  const state = path.join(dir, 'state')
  fs.mkdirSync(root)
  let api = null
  t.after(() => {
    api?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'core.autocrlf=false', '-c', 'user.name=Test', '-c', 'user.email=test@local', '-c', 'core.hooksPath=', ...args],
      { cwd: root, windowsHide: true }
    )
  git('init', '-q')
  fs.writeFileSync(path.join(root, 'a.js'), 'export const a = 1\n')
  fs.writeFileSync(path.join(root, 'b.js'), 'import { a } from "./a.js"\nexport const b = a\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  api = createService({ root, state, identity: 'dev' })
  const { project_id } = await api.call('open', { mode: 'enroll', op_id: 'op-sc-enroll' })
  const created = await api.call('task', {
    action: 'create',
    op_id: 'op-sc-task',
    project_id,
    goal: 'update a and commit',
    paths: ['a.js'],
    criteria: ['verified'],
  })
  let rev = created.task_rev
  const lease = created.lease_epoch
  fs.writeFileSync(path.join(root, 'a.js'), 'export const a = 2\n')
  const rec1 = await api.call('changes', {
    action: 'record',
    op_id: 'op-sc-chg1',
    project_id,
    task_id: created.task_id,
    task_rev: rev,
    lease_epoch: lease,
    reason: 'update a to 2',
  })
  rev = rec1.task_rev
  let basis = rec1.basis_id
  for (const [idx, item] of [
    ['a.js', 'inspect', 'checked a.js'],
    ['b.js', 'inspect', 'checked b.js'],
    ['@task', 'verified', 'criteria verified'],
  ].entries()) {
    const ev = await api.call('evidence', {
      action: 'pass',
      op_id: 'op-sc-ev-' + idx,
      project_id,
      task_id: created.task_id,
      task_rev: rev,
      lease_epoch: lease,
      basis,
      paths: [item[0]],
      requirement: item[1],
      detail: item[2],
    })
    basis = ev.basis_id
    rev = ev.task_rev
  }
  const beforeCommitGate = await api.call('gate', { project_id, task_id: created.task_id })
  assert.equal(beforeCommitGate.status, 'pass')
  // Commit the exact already-recorded working bytes to HEAD & index
  git('add', 'a.js')
  git('commit', '-qm', 'commit verified a=2')
  const recSync = await api.call('changes', {
    action: 'record',
    op_id: 'op-sc-sync',
    project_id,
    task_id: created.task_id,
    task_rev: rev,
    lease_epoch: lease,
    sync_git_commit: true,
    reason: 'sync committed HEAD/index matching verified working tree',
  })
  rev = recSync.task_rev
  assert.equal(recSync.changes.length, 0)
  assert.ok(recSync.synced_git_commit.length >= 2)
  const afterSyncGate = await api.call('gate', { project_id, task_id: created.task_id })
  assert.equal(afterSyncGate.status, 'pass')
  assert.equal(afterSyncGate.counts.required, 0)
  // Security fail-closed: stage tampered bytes in index then restore working tree -> must NOT suppress!
  fs.writeFileSync(path.join(root, 'a.js'), 'export const a = 999\n')
  git('add', 'a.js')
  fs.writeFileSync(path.join(root, 'a.js'), 'export const a = 2\n')
  const recTamper = await api.call('changes', {
    action: 'record',
    op_id: 'op-sc-tamper',
    project_id,
    task_id: created.task_id,
    task_rev: rev,
    lease_epoch: lease,
    sync_git_commit: true,
    reason: 'attempt sync on diverged index',
  })
  assert.ok(recTamper.changes.some((x) => x.path === 'a.js' && x.layer === 'index'))
  const afterTamperGate = await api.call('gate', { project_id, task_id: created.task_id })
  assert.equal(afterTamperGate.status, 'block')
  assert.ok(afterTamperGate.required.some((r) => r.object === 'a.js' && r.claim === 'inspect_index'))
})
