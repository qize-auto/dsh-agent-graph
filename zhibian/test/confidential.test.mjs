import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'
import { invoke } from '../protocol.mjs'
import { provision } from '../authority.mjs'
import { writeReport } from '../report.mjs'
test('restricted finding remains a global blocker without copying details to task, trace, history or report', async (t) => {
  const { dir, client } = sandbox(t)
  const { access, credentials } = provision(path.join(dir, 'users'), {
    caseowner: ['coordinator', 'worker', 'risk_reader'],
    normal: ['reader'],
    expert: ['risk_reader'],
  })
  const [owner, viewer, expert] = credentials.map((c) => client(c.name, { access, credential: c.file }))
  const { project_id } = await owner.enroll()
  const { task_id } = await owner.create()
  const sensitive = 'private-reference-234'
  const row = await invoke(owner.api, 'risk', {
    ...(await owner.version(task_id)),
    project_id,
    op_id: randomUUID(),
    visibility: 'restricted',
    action: 'record',
    category: 'security',
    severity: 'high',
    owner: 'caseowner',
    scope: 'a.ts',
    title: sensitive + ' title',
    reason: sensitive + ' evidence',
    next: sensitive + ' fix',
  })
  const risk_id = row.risk_id
  const check = await viewer.request('gate', { task_id })
  assert.ok(check.reasons.includes('OPEN_RISK'))
  const visible = (await viewer.request('risk', { risk_id })).items[0]
  assert.ok(visible.restricted)
  assert.equal(visible.id, risk_id)
  for (const [name, fields] of [
    ['resume', { task_id }],
    ['risk', { risk_id }],
    ['history', {}],
    ['audit', { action: 'trace' }],
    ['audit', { action: 'lookup' }],
    ['gate', {}],
  ]) {
    const result = await viewer.request(name, fields)
    assert.ok(!JSON.stringify(result).includes(sensitive), name)
  }
  const dest = path.join(dir, 'safe-report.html')
  writeReport(viewer.api, { out: dest, task: task_id })
  assert.ok(!fs.readFileSync(dest, 'utf8').includes(sensitive))
  const unsealed = await expert.request('risk', { risk_id })
  assert.equal(unsealed.items[0].title, sensitive + ' title')
  const config = JSON.parse(fs.readFileSync(access))
  config.revision++
  config.principals.expert.roles = ['reader']
  fs.writeFileSync(access, JSON.stringify(config))
  assert.ok(!JSON.stringify(await expert.request('risk', { risk_id })).includes(sensitive))
  assert.equal((await owner.request('audit', { action: 'verify' })).valid, true)
})
test('shared labels cannot opt into reading or filing confidential material', async (t) => {
  const { client } = sandbox(t)
  const a = client('A')
  await a.enroll()
  const { task_id } = await a.create()
  await assert.rejects(
    a.next(task_id, 'risk', {
      action: 'record',
      visibility: 'restricted',
      title: 'private',
      scope: 'a.ts',
      owner: 'A',
      reason: 'test',
      next: 'verify',
    }),
    /ACCESS_DENIED/
  )
})
