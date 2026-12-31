import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { createKey, replicate, receive } from '../replica.mjs'
import { saveBackup, useBackup } from '../vault.mjs'

test('partitioned copies refuse divergent dual-master replication and recover one verified line', async (t) => {
  const box = sandbox(t)
  const primary = box.client('primary')
  await primary.enroll()
  const task = await primary.create({ goal: 'cross host recovery', criteria: ['recovered'] })
  const firstDir = path.join(box.dir, 'first-backup')
  const first = { ...(await saveBackup({ state: box.state, out: firstDir })), archive: firstDir }
  const replica = path.join(box.dir, 'replica')
  const key = path.join(box.dir, 'replica.key')
  createKey(key)
  const settings = { replica, key }
  replicate({ ...first, ...settings })
  await primary.next(task.task_id, 'task', { action: 'decision', text: 'primary branch' })
  const primaryArchive = path.join(box.dir, 'primary-backup')
  const primaryBackup = { ...(await saveBackup({ state: box.state, out: primaryArchive })), archive: primaryArchive }

  const branchRoot = path.join(box.dir, 'branch-root')
  const branchState = path.join(box.dir, 'branch-state')
  useBackup('extract', { archive: firstDir, manifest: first.manifest, restore: branchRoot })
  const fork = useBackup('fork', {
    archive: firstDir,
    manifest: first.manifest,
    root: branchRoot,
    state: branchState,
  })
  const branch = box.client('branch', { root: branchRoot, state: branchState })
  const branchView = await branch.request('resume', { project_id: fork.project_id, task_id: task.task_id })
  const claim = await branch.api.call('claim', {
    project_id: fork.project_id,
    task_id: task.task_id,
    task_rev: branchView.versions.task_rev,
    lease_epoch: branchView.versions.lease_epoch,
    action: 'acquire',
    op_id: 'partitioned-claim',
  })
  await branch.api.call('task', {
    project_id: fork.project_id,
    task_id: task.task_id,
    task_rev: claim.task_rev,
    lease_epoch: claim.lease_epoch,
    basis: (await branch.request('resume', { project_id: fork.project_id, task_id: task.task_id })).impact_state.basis_id,
    action: 'decision',
    text: 'partitioned branch',
    op_id: 'partitioned-branch-decision',
  })
  const branchArchive = path.join(box.dir, 'branch-backup')
  const branchBackup = { ...(await saveBackup({ state: branchState, out: branchArchive })), archive: branchArchive }

  const firstReplicated = replicate({ ...primaryBackup, ...settings })
  assert.equal(firstReplicated.remaining, 0)
  assert.throws(
    () => replicate({ ...branchBackup, ...settings }),
    /DIVERGENT_HISTORY|WRONG_PROJECT/
  )
  const recovered = path.join(box.dir, 'recovered-from-primary')
  const received = receive({ ...settings, manifest: primaryBackup.manifest, out: recovered })
  assert.equal(received.valid, true)
  assert.equal(received.events, primaryBackup.events)
})
