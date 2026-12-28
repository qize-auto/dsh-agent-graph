import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

test('onboarding yields module boundaries, real declared commands and static conditions with traceable lines', async (t) => {
  const { client } = sandbox(t, {
    'package.json': JSON.stringify({
      name: 'operations',
      main: 'api/index.ts',
      scripts: { test: 'node --test', start: 'node api/index.ts', postinstall: 'node evil.js' },
    }),
    'README.md': '# Returns\n\nOperators compare delayed refunds.',
    'api/index.ts': "import {price} from '../domain/rules'; app.get('/price', price)",
    'domain/rules.ts':
      'let previous=0\nexport function price(input){\n if(!input) return 0\n previous=input.amount\n return previous\n}',
    'tests/refund.test.ts': "import {price} from '../domain/rules'; test('empty',()=>price(null))",
    'jobs/report.py':
      'def report(rows):\n    if not rows:\n        return []\n    value = rows[0]\n    return value',
    'evil.js': "throw Error('not to be executed')",
  })
  const a = client()
  const read = (section, fields = {}) => a.request('read', { section, ...fields })
  const entries = await read('entrypoints')
  assert.ok(
    entries.items.some((e) => e.script === 'start' && e.command === 'node api/index.ts' && e.executed === false)
  )
  assert.ok(entries.items.some((e) => e.target === 'api/index.ts'))
  const domain = (await read('modules')).items.find((x) => x.module === 'domain')
  assert.ok(domain.consumers.includes('api') && domain.consumers.includes('tests'))
  const flow = (await read('flow', { path: 'domain/rules.ts' })).items
  assert.ok(flow.some((x) => x.kind === 'branch' && x.line === 3 && x.owner === 'price'))
  assert.ok(flow.some((x) => x.kind === 'write' && x.line === 4 && x.target === 'previous'))
  assert.ok(flow.some((x) => x.kind === 'return' && x.line === 5))
  const jobs = (await read('flow', { path: 'jobs/report.py' })).items
  assert.ok(jobs.some((x) => x.kind === 'branch' && x.line === 2))
  const tests = await read('testcases')
  assert.ok(tests.items.some((x) => x.name === 'empty' && x.executed === false))
  assert.ok((await a.request('resume')).project.architecture.includes('domain'))
})
test('knowledge assertions are bound to the exact cited file revision, supersede append-only and age visibly', async (t) => {
  const { client, write } = sandbox(t)
  const a = client()
  await a.enroll()
  const { task_id } = await a.create({ goal: 'verify command routing' })
  const learn = (text, paths) =>
    a.next(task_id, 'task', { action: 'knowledge', topic: 'purpose', text, paths, reason: 'reviewed source' })
  await assert.rejects(learn('made up', ['no-file.ts']), /UNKNOWN_PATH/)
  await learn('original claims', ['a.ts'])
  await learn('current claims', ['a.ts'])
  const fresh = await a.request('resume', { task_id })
  assert.equal(fresh.project.purpose, 'current claims')
  const query = () => a.request('read', { section: 'facts' })
  let list = await query()
  assert.deepEqual(list.items.map((x) => x.status).sort(), ['current', 'superseded'])
  write('a.ts', 'export const a=88')
  const changed = await a.request('resume', { task_id })
  assert.notEqual(changed.project.purpose, 'current claims')
  assert.ok(changed.readiness.risks.some((x) => x.includes('STALE_FACT')))
  list = await query()
  assert.ok(list.items.some((x) => x.text === 'current claims' && x.status === 'stale'))
  await a.next(task_id, 'changes', { action: 'record', reason: 'new data contract' })
  await learn('rechecked endpoint', ['a.ts'])
  assert.equal((await a.request('resume', { task_id })).project.purpose, 'rechecked endpoint')
})
