import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { sandbox } from './sandbox.mjs'
import { digest } from '../common.mjs'

function legacyCase(t) {
  const box = sandbox(t, {})
  const legacy = path.join(box.dir, 'legacy')
  fs.mkdirSync(legacy)
  const nodes = {},
    evidence = []
  for (let i = 0; i < 43; i++) {
    const p = 'item-' + i + '.ts',
      value = 'export const item=' + i
    box.write(p, value)
    const hash = createHash('sha1').update(value).digest('hex')
    nodes[p] = { hash, state: 'verified', verifiedHash: hash }
    const row = { path: p, ts: i + 1, hash, batch: 'b' + i, status: 'pass', detail: 'legacy proof ' + i }
    evidence.push(row)
    if (i < 12) evidence.push({ ...row, batch: 'other-' + i, ts: 100 + i })
  }
  for (let i = 0; i < 500; i++)
    evidence.push({
      path: 'item-' + (27 + (i % 16)) + '.ts',
      hash: 'historic',
      ts: 200 + i,
      status: 'info',
      detail: 'unrelated material',
    })
  const store = (name, content) =>
    fs.writeFileSync(path.join(legacy, name), typeof content === 'string' ? content : JSON.stringify(content))
  store('project.json', { root: box.root, project_id: 'prj_old', schema_version: '1.0' })
  store('graph.json', { nodes, edges: [], revision: 14 })
  store('evidence.jsonl', evidence.map((x) => JSON.stringify(x)).join('\n') + '\n')
  store('events.jsonl', '{"type":"old","ts":1}\n{"incomplete":')
  store('version-lock.json', { version: 1 })
  const checksum = () =>
    digest(fs.readdirSync(legacy).map((k) => [k, digest(fs.readFileSync(path.join(legacy, k)))]))
  return { ...box, legacy, store, checksum, a: box.client('A', { legacy }) }
}
test('read-only migration examines every evidence row, preserves ambiguities, torn input and historic bytes', async (t) => {
  const { state, a, client, legacy, checksum } = legacyCase(t)
  const before = checksum()
  const p = (await a.request('open')).legacy
  assert.equal(p.missing_batches, 43)
  assert.equal(p.ambiguous, 12)
  assert.equal(p.older_than_tail, 27)
  assert.equal(p.invalid_rows, 1)
  assert.equal(fs.existsSync(state), false)
  await a.enroll()
  const x = await a.act('audit', { action: 'import', manifest: p.manifest, reason: 'retain old knowledge' })
  assert.equal(x.imported, 555)
  assert.equal(checksum(), before)
  fs.renameSync(legacy, legacy + '.off')
  const b = client('B')
  const rows = await b.request('history', { action: 'legacy', section: 'evidence', path: 'item-1.ts' })
  assert.equal(rows.total, 2)
  assert.equal(rows.items[0].detail, 'legacy proof 1')
  const ob = await b.request('history', { action: 'legacy', section: 'nodes', path: 'item-1.ts' })
  assert.equal(ob.items[0].association, 'ambiguous')
  assert.equal(ob.items[0].accepted, false)
  const view = await b.request('resume')
  assert.ok(view.verification.historical.length >= 43)
  assert.equal((await b.request('gate')).status, 'warn')
  assert.ok((await b.request('audit', { action: 'verify' })).valid)
})
test('changed, duplicate and mismatched historical roots cannot supersede existing decisions', async (t) => {
  const { a, store } = legacyCase(t)
  const preview = (await a.request('open')).legacy
  await a.enroll()
  const run = (manifest) => a.act('audit', { action: 'import', manifest, reason: 'test' })
  store('version-lock.json', { version: 2 })
  await assert.rejects(run(preview.manifest), /STALE_REVISION/)
  const fresh = (await a.request('open')).legacy
  const first = await run(fresh.manifest)
  assert.equal((await run(fresh.manifest)).already_imported, true)
  assert.ok(first.import_id)
  store('project.json', { root: 'other', project_id: 'different' })
  await assert.rejects(run(fresh.manifest), /WRONG_PROJECT/)
})
