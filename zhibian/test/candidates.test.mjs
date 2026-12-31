import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'

async function setup(t) {
  const box = sandbox(t, {
    'producer.json': '{"emits":"v1"}',
    'consumer.json': '{"accepts":["v1","v2"]}',
    'extra.ts': 'export const value=1',
  })
  const contracts = path.join(box.dir, 'contract.json')
  const sandboxPath = path.join(box.dir, 'candidates')
  fs.mkdirSync(sandboxPath)
  fs.writeFileSync(
    contracts,
    JSON.stringify({
      schemaVersion: 2,
      edges: [{ from: 'consumer.json', to: 'producer.json', reason: 'version' }],
      assertions: [
        {
          name: 'wire protocol',
          producer: { path: 'producer.json', pointer: '/emits' },
          consumer: { path: 'consumer.json', pointer: '/accepts' },
          operator: 'accepted',
        },
      ],
    })
  )
  const a = box.client('A', { contracts, sandbox: sandboxPath }),
    b = box.client('B', { contracts, sandbox: sandboxPath })
  await a.enroll()
  const { task_id: left } = await a.create({ paths: ['producer.json'] })
  const { task_id: right } = await b.create({ paths: ['consumer.json'] })
  const op = (c, task, fields) => c.next(task, 'change', fields)
  async function candidate(c, task, p, value, suffix = '') {
    const effect_key = 'write-' + task + suffix
    const x = await op(c, task, {
      action: 'prepare',
      paths: [p],
      feature_id: 'wire',
      effect_key,
      reason: 'new protocol',
      expected: 'compatible',
    })
    const input = { action: 'stage', change_id: x.change_id, effect_key, files: [{ path: p, content: value }] }
    return { ...(await op(c, task, input)), input }
  }
  return { ...box, left, right, a, b, op, candidate, sandboxPath }
}
test('individually valid candidates can conflict together, retry recomputes the actual combination', async (t) => {
  const { a, b, left, right, candidate, write, root } = await setup(t)
  const x = await candidate(a, left, 'producer.json', '{"emits":"v2"}')
  const y = await candidate(b, right, 'consumer.json', '{"accepts":["v1"]}')
  assert.equal(x.status, 'pass')
  assert.equal(y.status, 'pass')
  const preview = (...ids) => a.request('integrate', { action: 'preview', candidate_ids: ids })
  const conflict = await preview(x.candidate_id, y.candidate_id)
  assert.equal(conflict.status, 'block')
  assert.equal(conflict.assertions[0].status, 'incompatible')
  assert.equal(conflict.production_permitted, false)
  const z = await candidate(b, right, 'consumer.json', '{"accepts":["v1","v2","v3"]}', '2')
  const q = await preview(x.candidate_id, z.candidate_id)
  assert.equal(q.status, 'pass')
  assert.notEqual(q.combination_id, conflict.combination_id)
  assert.equal(fs.readFileSync(path.join(root, 'producer.json'), 'utf8'), '{"emits":"v1"}')
  write('extra.ts', 'export const value=0')
  await assert.rejects(preview(x.candidate_id, z.candidate_id), /STALE_REVISION/)
})
test('isolated application has a durable effect key, byte readback and no source writes', async (t) => {
  const { a, left, op, candidate, sandboxPath, root } = await setup(t)
  const p = 'producer.json',
    value = '{"emits":"v2"}'
  const x = await candidate(a, left, p, value)
  const apply = {
    action: 'apply',
    candidate_id: x.candidate_id,
    change_id: x.input.change_id,
    effect_key: x.input.effect_key,
    op_id: 'first-apply',
  }
  const input = { ...(await a.version(left)), ...apply }
  const result = await a.act('change', input)
  assert.equal(result.state, 'committed')
  assert.equal(result.scope, 'isolated_copy')
  assert.equal(fs.readFileSync(path.join(sandboxPath, x.candidate_id, p), 'utf8'), value)
  assert.equal(fs.readFileSync(path.join(root, p), 'utf8'), '{"emits":"v1"}')
  assert.ok((await a.act('change', input)).replayed)
  await assert.rejects(op(a, left, { ...apply, op_id: 'apply-again' }), /EFFECT_CONFLICT/)
  assert.equal(fs.readdirSync(sandboxPath).length, 1)
  assert.ok((await a.request('audit', { action: 'verify' })).valid)
})
test('stage rejects path substitution, duplicate effect, secret material and protected files', async (t) => {
  const { a, left, op } = await setup(t)
  const prepare = {
    action: 'prepare',
    paths: ['producer.json'],
    effect_key: 'protected',
    feature_id: 'api',
    reason: 'test',
    expected: 'safe',
  }
  const { change_id } = await op(a, left, prepare)
  await assert.rejects(op(a, left, prepare), /EFFECT_CONFLICT/)
  const stage = (p, v) =>
    op(a, left, { action: 'stage', change_id, effect_key: 'protected', files: [{ path: p, content: v }] })
  await assert.rejects(stage('consumer.json', '{}'), /OUT_OF_SCOPE/)
  await assert.rejects(stage('../x', 'text'), /INVALID_PATH/)
  await assert.rejects(stage('producer.json', 'password=123456789012345'), /SENSITIVE_DATA/)
  await assert.rejects(
    op(a, left, { ...prepare, effect_key: 'other', paths: ['.env'] }),
    /OUT_OF_SCOPE|PROTECTED_WRITE/
  )
})
test('missing contract fields, unresolved or invalid syntax never become a passed candidate', async (t) => {
  const { a, left, candidate } = await setup(t)
  for (const [i, value] of ['{}', '{"emits":null}', '{'].entries()) {
    const x = await candidate(a, left, 'producer.json', value, String(i))
    assert.notEqual(x.status, 'pass')
    assert.notEqual(x.assertions[0].status, 'compatible')
  }
})
