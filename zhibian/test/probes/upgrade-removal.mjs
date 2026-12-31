// Run the previous shipped application to generate an actual legacy deletion sequence.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { digest } from '../../common.mjs'
import { createService } from '../../service.mjs'
import { saveBackup, useBackup } from '../../vault.mjs'

const old = await import(pathToFileURL(path.resolve(process.argv[2], 'service.mjs')).href)
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'z-version-retirement-'))
const src = path.join(temp, 'original')
const archive = path.join(temp, 'backup')
const root = path.join(temp, 'recovered')
const state = path.join(temp, 'db')
const original = { root: src, state, identity: 'worker' }
const later = { root, state: path.join(temp, 'upgrade'), identity: 'worker' }
const services = []
function register(api) {
  services.push(api)
  return api
}
function request(api, project_id, task_id) {
  return async (tool, args) => {
    const snapshot = await api.call('resume', { task_id })
    return api.call(tool, {
      op_id: randomUUID(),
      project_id,
      task_id,
      task_rev: snapshot.versions.task_rev,
      lease_epoch: snapshot.versions.lease_epoch,
      basis: snapshot.impact_state.basis_id,
      ...args,
    })
  }
}
try {
  fs.mkdirSync(src)
  fs.writeFileSync(path.join(src, 'permanent.txt'), 'preserved')
  const version = path.join(src, 'retired.ts')
  fs.writeFileSync(version, 'export const a=1')
  const v2 = register(old.createService(original))
  const { project_id } = await v2.call('open', { mode: 'enroll', op_id: 'register' })
  const { task_id } = await v2.call('task', {
    action: 'create',
    project_id,
    op_id: 'new',
    goal: 'two removals',
  })
  const act = request(v2, project_id, task_id)
  fs.unlinkSync(version)
  await act('changes', { action: 'record', reason: 'removed first version' })
  fs.writeFileSync(version, 'export const b=2')
  await act('changes', { action: 'record', reason: 'new version with the same name' })
  fs.unlinkSync(version)
  await act('changes', { action: 'record', reason: 'removed second version' })
  const previous = (await v2.call('read', { section: 'retirements' })).items
  const details = { reason: 'replacement', data: 'no data', consumer_check: 'former callers reviewed' }
  await act('evidence', {
    action: 'pass',
    paths: ['retired.ts'],
    detail: 'old rule',
    requirement: 'confirm_removal',
    retirement: { ...details, id: previous[1].id, last_good: previous[1].last_good },
  })
  assert.equal((await v2.call('gate', { task_id })).status, 'block')
  await act('evidence', {
    action: 'pass',
    paths: ['retired.ts'],
    detail: 'first removal confirmed separately',
    requirement: 'confirm_removal',
    retirement: { ...details, id: previous[0].id, last_good: previous[0].last_good },
  })
  assert.equal((await v2.call('gate', { task_id })).status, 'pass')
  v2.close()
  const file = path.join(state, 'zhibian.sqlite')
  const before = digest(fs.readFileSync(file))
  const preview = register(createService(original))
  assert.equal((await preview.call('open')).capabilities.state_write, true)
  preview.close()
  const { manifest } = await saveBackup({ state, out: archive })
  useBackup('extract', { archive, manifest, restore: root })
  const fork = useBackup('fork', { ...later, archive, manifest })
  const app = register(createService(later))
  const next = request(app, fork.project_id, task_id)
  await next('claim', { action: 'acquire' })
  const gate = () => app.call('gate', { task_id })
  const checks = (await gate()).required.filter((o) => o.claim === 'confirm_removal')
  assert.equal(checks.length, 2)
  assert.deepEqual(checks.map((o) => o.retirement_delta).sort(), previous.map((p) => p.delta).sort())
  for (const p of previous)
    await next('evidence', {
      action: 'pass',
      paths: ['retired.ts'],
      detail: 'specific version confirmed',
      requirement: 'confirm_removal',
      retirement: { ...details, id: p.id, last_good: p.last_good },
    })
  assert.equal((await gate()).required.length, 0)
  assert.ok((await app.call('audit', { action: 'verify' })).valid)
  app.close()
  assert.equal(before, digest(fs.readFileSync(file)))
  console.log(
    JSON.stringify({ old_sha256: before, unchanged: true, reconfirmed: checks.length, old_denied: false })
  )
} finally {
  services.forEach((api) => api.close())
  fs.rmSync(temp, { recursive: true, force: true })
}
