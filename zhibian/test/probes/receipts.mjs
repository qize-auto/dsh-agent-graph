import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { createService } from '../../service.mjs'
import { invoke } from '../../protocol.mjs'
import { digest } from '../../common.mjs'
const count = 1205
let checked = 0,
  committed = 0,
  duplicates = 0,
  misreported = 0,
  failedLookups = 0,
  unexpected = 0
const started = performance.now()
const emit = (x) => console.log(JSON.stringify(x))
emit({
  count,
  unit: 'one valid per-object confirmation, blocked project, replay, separate-process-compatible API lookup',
  evaluator: digest(fs.readFileSync(new URL(import.meta.url))),
})
for (let start = 0; start < count; start += 50) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'z-receipt-'))
  const root = path.join(dir, 'source'),
    state = path.join(dir, 'state')
  const n = Math.min(50, count - start)
  fs.mkdirSync(root)
  const paths = Array.from({ length: n }, (_, i) => 'row-' + (start + i) + '.ts')
  const replace = (v) =>
    paths.forEach((p, i) => fs.writeFileSync(path.join(root, p), 'export const value=' + (v + i)))
  replace(0)
  const a = createService({ root, state, identity: 'worker' }),
    b = createService({ root, state, identity: 'review', mode: 'inspect' })
  try {
    const { project_id } = await invoke(a, 'open', { mode: 'enroll', op_id: 'baseline' })
    const task = await invoke(a, 'task', {
      project_id,
      op_id: 'work',
      goal: 'check rows',
      criteria: ['hold-until-global-review'],
      action: 'create',
    })
    const task_id = task.task_id
    replace(count)
    const delta = await invoke(a, 'changes', {
      project_id,
      task_id,
      op_id: 'change',
      action: 'record',
      task_rev: task.task_rev,
      lease_epoch: task.lease_epoch,
      reason: 'test',
    })
    assert.equal(delta.affected_count, n)
    for (const [i, p] of paths.entries()) {
      const g = await invoke(b, 'gate', { task_id })
      const op_id = 'check-' + checked
      const input = {
        project_id,
        task_id,
        action: 'pass',
        op_id,
        task_rev: delta.task_rev,
        lease_epoch: delta.lease_epoch,
        basis: g.basis_id,
        paths: [p],
        detail: 'receipt ' + checked,
      }
      const single = await invoke(a, 'evidence', input)
      committed += Number(single.committed)
      const replay = await invoke(a, 'evidence', input)
      duplicates += Number(!replay.replayed || replay.evidence_id !== single.evidence_id)
      const h = await invoke(b, 'history', { action: 'operation', lookup_op: op_id })
      failedLookups += Number(h.total !== 1 || h.items[0].result.evidence_id !== single.evidence_id)
      const q = await invoke(b, 'gate', { task_id })
      misreported += Number(q.status !== 'block' || q.global_status !== 'block' || q.completion_allowed)
      unexpected += Number(q.counts.required !== n - i)
      checked++
    }
    const result = await invoke(b, 'audit', { action: 'verify' })
    assert.equal(result.events, n + 3)
    assert.equal(result.valid, true)
    emit({
      checked,
      event_count: result.events,
      head: result.head,
      duplicates,
      misreported,
      failedLookups,
      unexpected,
    })
  } finally {
    a.close()
    b.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
emit({
  checked,
  committed,
  duplicates,
  misreported,
  failedLookups,
  unexpected,
  elapsedMs: Math.round(performance.now() - started),
})
assert.deepEqual(
  [checked, committed, duplicates, misreported, failedLookups, unexpected],
  [count, count, 0, 0, 0, 0]
)
