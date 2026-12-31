import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { createService } from '../../service.mjs'
import { digest } from '../../common.mjs'

const n = Number(process.argv[2]),
  repeat = Number(process.argv[3] || 1)
assert.ok([1000, 10000, 50000, 100000].includes(n))
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zhibian-scale-' + n + '-'))
const root = path.join(folder, 'source'),
  state = path.join(folder, 'ledger')
const file = (k, i) => 'group-' + k + '/unit' + i + '.ts'
const body = (k, i, rev) =>
  i
    ? 'import {v' + (i - 1) + '} from "./unit' + (i - 1) + '"; export const v' + i + '=v' + (i - 1) + '+1'
    : 'export const v0=' + k + '+' + rev
const times = {}
const timed = async (key, fn) => {
  const start = performance.now()
  const result = await fn()
  const ms = Math.round(performance.now() - start)
  ;(times[key] ??= []).push(ms)
  console.log(JSON.stringify({ n, key, ms, peakMiB: Math.round(process.resourceUsage().maxRSS / 1024) }))
  return result
}
const uri = path.join(root, file(0, 0))
let api
try {
  await timed('build', () => {
    fs.mkdirSync(root)
    for (let k = 0; k < n / 100; k++) {
      fs.mkdirSync(path.join(root, 'group-' + k))
      for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(root, file(k, i)), body(k, i, 0))
    }
  })
  console.log(
    JSON.stringify({
      n,
      platform: process.platform,
      node: process.version,
      truth: digest([file.toString(), body.toString(), n]),
    })
  )
  api = createService({ root, state })
  const open = await timed('cold', () => api.call('open'))
  assert.equal(open.inventory.total, n)
  assert.equal(open.inventory.gap_count, 0)
  const e = await timed('enroll', () => api.call('open', { mode: 'enroll', op_id: 'first' }))
  const project_id = e.project_id
  for (let i = 0; i < repeat; i++) {
    const result = await timed('impact', () => api.call('impact', { paths: [file(i % (n / 100), 0)] }))
    assert.equal(result.downstream.length, 99)
    await timed('resume', () => api.call('resume'))
    fs.writeFileSync(uri, body(0, 0, i + 1))
    const delta = await timed('single_edit_full', () => api.call('changes', { project_id }))
    assert.equal(delta.affected.length, 100)
  }
  console.log(
    JSON.stringify({
      p95: Object.fromEntries(
        Object.entries(times).map(([k, x]) => [k, x.sort((a, b) => a - b)[Math.ceil(x.length * 0.95) - 1]])
      ),
      n,
    })
  )
} finally {
  api?.close()
  assert.equal(path.dirname(folder), path.resolve(os.tmpdir()))
  assert.ok(path.basename(folder).startsWith('zhibian-scale-'))
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
}
