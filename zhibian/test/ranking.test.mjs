import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'
import { invoke } from '../protocol.mjs'

test('optional reading order elevates related definitions and tests ahead of examples, keeping hard coverage intact', async (t) => {
  const files = {
    'src/price.ts': 'export function computeFee(){return 1}',
    'src/checkout.ts': "import {computeFee} from './price';export const total=computeFee()",
    'tests/price.test.ts': "import {computeFee} from '../src/price';test('charges',()=>computeFee())",
    'guide.md': 'See src/price.ts',
  }
  for (let i = 0; i < 18; i++) files['examples/example' + i + '.ts'] = "import '../src/price'"
  const { client } = sandbox(t, files)
  const a = client().api
  const paths = ['src/price.ts']
  const normal = await invoke(a, 'impact', { paths })
  const priority = await invoke(a, 'impact', { paths, priority: true })
  assert.deepEqual(priority.downstream, normal.downstream)
  assert.deepEqual(
    priority.reading_order
      .slice(0, 2)
      .map((x) => x.path)
      .sort(),
    ['src/checkout.ts', 'tests/price.test.ts']
  )
  assert.equal(priority.reading_order.length, 21)
  assert.equal(priority.reading_order.at(-1).hard, false)
  assert.ok(priority.reading_order[0].reasons.length)
  const paged = await invoke(a, 'impact', { paths, priority: true, limit: 5 })
  assert.equal(paged.reading_order.length, 5)
  assert.equal(paged.pages.reading_order.total, 21)
})
