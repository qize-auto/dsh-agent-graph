import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

test('knowledge invalidation replays a multi-level causal chain without losing the root', async (t) => {
  const box = sandbox(t, { 'a.ts': 'export const a=1' })
  const a = box.client('s6-owner')
  await a.enroll()
  const task = await a.create({ goal: 'replay knowledge', criteria: ['knowledge checked'] })
  const source = await a.act('source', { action: 'register', path: 'a.ts', kind: 'code' })
  const first = await a.next(task.task_id, 'knowledge', {
    action: 'propose', topic: 'flow', title: 'Flow', text: 'The flow is active.', source_ids: [source.source_id],
  })
  const firstCommit = await a.next(task.task_id, 'knowledge', { action: 'commit', candidate_id: first.candidate_id })
  const second = await a.next(task.task_id, 'knowledge', {
    action: 'propose', topic: 'consumer', title: 'Consumer', text: 'The consumer follows the flow.',
    source_ids: [source.source_id], depends_on_claims: [firstCommit.claim.claim_id],
  })
  const secondCommit = await a.next(task.task_id, 'knowledge', { action: 'commit', candidate_id: second.candidate_id })
  const invalidated = await a.act('source', {
    action: 'invalidate', source_id: source.source_id, batch_size: 1, reason: 'source window expired',
  })
  assert.equal(invalidated.status_detail, 'partial')
  const firstReplay = await a.next(task.task_id, 'knowledge', {
    action: 'replay', invalidation_id: invalidated.invalidation_id, batch_size: 1,
  })
  assert.equal(firstReplay.status, 'complete')
  const rows = await a.request('knowledge', { action: 'claims' })
  assert.ok(rows.items.some((x) => x.claim_id === firstCommit.claim.claim_id && x.status === 'stale'))
  assert.ok(rows.items.some((x) => x.claim_id === secondCommit.claim.claim_id && x.status === 'stale'))
  const trace = await a.request('knowledge', { action: 'causality' })
  assert.ok(trace.items.some((x) => x.invalidation_id === invalidated.invalidation_id && x.status === 'complete'))
})

test('global lint reports semantic conflicts and graph gaps together', async (t) => {
  const box = sandbox(t, { 'a.ts': 'export const a=1', 'broken.ts': "import {missing} from './a'" })
  const a = box.client('s6-lint', { maxFiles: 1 })
  await a.enroll()
  const task = await a.create({ goal: 'global lint', criteria: ['knowledge checked'] })
  const source = await a.act('source', { action: 'register', path: 'a.ts', kind: 'code' })
  const one = await a.next(task.task_id, 'knowledge', {
    action: 'propose', topic: 'runtime', title: 'Runtime', text: 'The runtime is enabled.', source_ids: [source.source_id],
  })
  await a.next(task.task_id, 'knowledge', { action: 'commit', candidate_id: one.candidate_id })
  const two = await a.next(task.task_id, 'knowledge', {
    action: 'propose', topic: 'runtime', title: 'Runtime', text: 'The runtime is disabled.', source_ids: [source.source_id],
  })
  await a.next(task.task_id, 'knowledge', { action: 'commit', candidate_id: two.candidate_id })
  const lint = await a.act('knowledge_lint', { action: 'run' })
  assert.ok(lint.findings.some((x) => x.kind === 'semantic_conflict'))
  assert.ok(lint.findings.some((x) => x.kind === 'graph_gap'))
  assert.ok((await a.request('gate', { task_id: task.task_id })).reasons.includes('KNOWLEDGE_CONFLICT'))
})
