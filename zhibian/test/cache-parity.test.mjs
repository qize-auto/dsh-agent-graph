import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { scan } from '../snapshot.mjs'
import { analyze, impact } from '../analysis.mjs'

test('incremental view agrees with a fresh scan through create, update, delete, restore and rebind', async (t) => {
  const { root, write, client } = sandbox(t, {
    'tsconfig.json': '{"compilerOptions":{"paths":{"internal":["a.ts"]}}}',
    'a.ts': 'export const a=1',
    'b.ts': "import 'internal'",
    'c.ts': "import './b'",
    'spare.ts': 'export const a=0',
  })
  const api = client().api
  for (let i = 0; i < 75; i++) {
    const p = 'branch' + (i % 7) + '.ts'
    if (i % 6 === 0)
      write(
        'tsconfig.json',
        JSON.stringify({ compilerOptions: { paths: { internal: [i % 12 === 0 ? 'a.ts' : 'spare.ts'] } } })
      )
    if (i % 5 === 0 && fs.existsSync(path.join(root, p))) write(p, null)
    else write(p, i % 2 ? "import './a'" : "import './c'")
    if (i % 4 === 0) write('a.ts', 'export const a=' + i)
    const preview = await api.call('impact', { paths: ['a.ts'] })
    const fresh = analyze(scan(root, api.env))
    assert.equal(preview.snapshot_id, fresh.snapshot_id, 'round ' + i)
    assert.deepEqual(preview.downstream, impact(fresh, ['a.ts']).downstream)
  }
})
test('hot path preserves an equal-byte replacement as a distinct version if it was different in the middle', async (t) => {
  const { client, root, write } = sandbox(t)
  const api = client().api
  const before = await api.call('open')
  const p = path.join(root, 'a.ts')
  const old = fs.statSync(p)
  write('a.ts', null)
  write('a.ts', 'export const a=8')
  fs.utimesSync(p, old.atime, old.mtime)
  const during = await api.call('open')
  assert.notEqual(before.snapshot_id, during.snapshot_id)
  write('a.ts', 'export const a=1')
  assert.equal((await api.call('open')).snapshot_id, before.snapshot_id)
})
