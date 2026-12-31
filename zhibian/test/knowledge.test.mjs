import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { saveBackup, useBackup } from '../vault.mjs'

async function setup(t, files = { 'a.ts': 'export const a=1', 'b.ts': 'export const b=2' }) {
  const box = sandbox(t, files)
  const a = box.client('knowledge-owner')
  await a.enroll()
  const task = await a.create({ goal: 'maintain project knowledge', criteria: ['knowledge checked'] })
  const next = (tool, input) => a.next(task.task_id, tool, input)
  return { ...box, a, task_id: task.task_id, next }
}

test('source registration and knowledge commit retain source traceability', async (t) => {
  const { a, task_id, next } = await setup(t)
  const source = await a.act('source', { action: 'register', path: 'a.ts', kind: 'code' })
  assert.equal(source.status, 'current')
  const proposed = await next('knowledge', {
    action: 'propose',
    topic: 'architecture',
    title: 'Architecture',
    text: 'The project has a source module.',
    source_ids: [source.source_id],
  })
  const committed = await next('knowledge', {
    action: 'commit',
    candidate_id: proposed.candidate_id,
  })
  assert.equal(committed.claim.status, 'current')
  assert.equal(committed.claim.source_refs[0], source.source_id)
  const read = await a.request('knowledge', { action: 'read', page_id: committed.page.page_id })
  assert.equal(read.claims[0].text, 'The project has a source module.')
  assert.equal(read.sources[0].content_hash, source.content_hash)
  assert.equal((await a.request('knowledge', { action: 'list' })).total, 1)
  assert.equal((await a.request('source', { action: 'read', source_id: source.source_id })).source_id, source.source_id)
  assert.equal(task_id.length > 0, true)
})

test('source invalidation propagates to claims and lint reports the stale chain', async (t) => {
  const { a, next, task_id } = await setup(t)
  const source = await a.act('source', { action: 'register', path: 'a.ts', kind: 'code' })
  const proposed = await next('knowledge', {
    action: 'propose',
    topic: 'purpose',
    title: 'Purpose',
    text: 'Purpose is registered.',
    source_ids: [source.source_id],
  })
  const committed = await next('knowledge', { action: 'commit', candidate_id: proposed.candidate_id })
  const invalidated = await a.act('source', {
    action: 'invalidate',
    source_id: source.source_id,
    reason: 'source changed outside the snapshot',
  })
  assert.deepEqual(invalidated.invalidated_claims, [committed.claim.claim_id])
  assert.ok((await a.request('gate', { task_id })).reasons.includes('KNOWLEDGE_STALE'))
  const lint = await a.act('knowledge_lint', { action: 'run' })
  assert.ok(lint.count >= 2)
  const rows = await a.request('knowledge_lint', { action: 'list' })
  assert.ok(rows.items.some((x) => x.kind === 'stale_claim'))
})

test('conflicting current claims are retained and block knowledge convergence', async (t) => {
  const { a, next, task_id } = await setup(t)
  const one = await a.act('source', { action: 'register', path: 'a.ts', kind: 'code' })
  const two = await a.act('source', { action: 'register', path: 'b.ts', kind: 'code' })
  const first = await next('knowledge', {
    action: 'propose', topic: 'boundary', title: 'Boundary', text: 'Only source A is used.', source_ids: [one.source_id],
  })
  const firstCommit = await next('knowledge', { action: 'commit', candidate_id: first.candidate_id })
  const second = await next('knowledge', {
    action: 'propose', topic: 'boundary', title: 'Boundary', text: 'Only source B is used.', source_ids: [two.source_id],
  })
  const secondCommit = await next('knowledge', { action: 'commit', candidate_id: second.candidate_id })
  assert.equal(secondCommit.conflicts.length, 1)
  assert.equal(firstCommit.claim.status, 'current')
  const claims = await a.request('knowledge', { action: 'claims' })
  assert.equal(claims.total, 2)
  const lint = await a.act('knowledge_lint', { action: 'run' })
  assert.ok(lint.findings.some((x) => x.kind === 'contradiction' && x.severity === 'block'))
  assert.ok((await a.request('gate', { task_id })).reasons.includes('KNOWLEDGE_CONFLICT'))
})

test('compile creates thirteen source-backed pages and resume exposes the knowledge index', async (t) => {
  const { a, next, task_id } = await setup(t)
  const compiled = await next('knowledge', { action: 'compile' })
  assert.equal(compiled.compiled, 13)
  const pages = await a.request('knowledge', { action: 'list' })
  assert.equal(pages.total, 13)
  assert.ok(pages.items.every((x) => x.generated && x.claim_ids.length))
  const packet = await a.request('resume', { task_id })
  assert.equal(packet.knowledge.counts.pages, 13)
  assert.equal(packet.knowledge.pages.length, 13)
  assert.equal(packet.versions.knowledge_rev, compiled.revision)
})

test('fork preserves knowledge lineage and marks inherited pages stale for recheck', async (t) => {
  const box = sandbox(t)
  const a = box.client('archive-owner')
  await a.enroll()
  const task = await a.create({ goal: 'archive knowledge', criteria: ['knowledge checked'] })
  await a.next(task.task_id, 'knowledge', { action: 'compile' })
  const archive = path.join(box.dir, 'knowledge-backup')
  const saved = await saveBackup({ state: box.state, out: archive })
  a.close()
  const root = path.join(box.dir, 'knowledge-restored')
  const state = path.join(box.dir, 'knowledge-restored-state')
  useBackup('extract', { archive, manifest: saved.manifest, restore: root })
  const fork = useBackup('fork', { archive, manifest: saved.manifest, root, state })
  const restored = box.client('replacement', { root, state })
  const packet = await restored.request('resume', { project_id: fork.project_id, task_id: task.task_id })
  assert.ok(packet.knowledge.lineage.checkpoint_id)
  assert.notEqual(packet.knowledge.lineage.origin_project_id, fork.project_id)
  assert.equal(packet.knowledge.lineage.backup, saved.manifest)
  assert.equal(packet.knowledge.pages.length, 13)
  assert.ok(packet.knowledge.stale.length >= 13)
  assert.equal(packet.knowledge.counts.stale, 13)
  assert.ok(packet.readiness.risks.includes('KNOWLEDGE_STALE'))
})
