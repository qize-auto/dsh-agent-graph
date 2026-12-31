import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import Ajv from 'ajv/dist/2020.js'
import formats from 'ajv-formats'
import { sandbox } from './sandbox.mjs'
const ajv = new Ajv({ strict: false, allErrors: true })
formats(ajv)
const check = ajv.compile(JSON.parse(fs.readFileSync(new URL('../contracts/handoff-v2.json', import.meta.url))))
test('first resume is read-only, includes all knowledge chapters without an empty-ledger registration', async (t) => {
  const { client, state } = sandbox(t)
  const p = await client('read', { mode: 'inspect' }).request('resume')
  assert.equal(fs.existsSync(state), false)
  assert.equal(p.identity.origin, 'first_open')
  assert.equal(p.readiness.continuation, 'inspect')
  assert.equal(p.readiness.gate, 'unknown')
  assert.equal(p.project.chapters.length, 13)
  assert.ok(check(p), JSON.stringify(check.errors))
})
test('preview only offers paged verified views, no hidden tail or crossed revisions', async (t) => {
  const files = { 'v.ts': 'export const v=1' }
  for (let i = 0; i < 750; i++) files['p' + i + '.ts'] = "import './v'"
  const { client, write } = sandbox(t, files)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create()
  write('v.ts', 'export const v=2')
  await a.next(task_id, 'changes', { action: 'record', reason: 'update base' })
  const p = await a.request('resume', { task_id })
  assert.ok(check(p), JSON.stringify(check.errors))
  assert.ok(JSON.stringify(p).length < 130000)
  assert.ok(p.paging.more.includes('impact_state.obligations'))
  assert.equal(p.readiness.gate, 'block')
  const query = {
    section: 'packet',
    field: 'impact_state.obligations',
    view: p.paging.cursor,
    task_id,
    limit: 50,
  }
  const ids = new Set()
  let offset = 0
  do {
    const result = await a.request('read', { ...query, offset })
    for (const row of result.items) ids.add(row.id)
    offset = result.next
  } while (offset !== null)
  assert.equal(ids.size, 751)
  await assert.rejects(a.request('read', { ...query, field: '__proto__' }), /INVALID_INPUT/)
  write('v.ts', 'export const v=3')
  await assert.rejects(a.request('read', query), /STALE_REVISION/)
})
