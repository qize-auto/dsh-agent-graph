// Run once per frozen engine version. Synthetic disk fixture, not a prediction of real project recall.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createService } from '../../service.mjs'
import { digest } from '../../common.mjs'

const me = fileURLToPath(import.meta.url)
const n = Number(process.argv[2])
const labels = {
  10000: [3000, 120000, 2000, 2000, 1000, 1536],
  50000: [5000, 600000, 3000, 5000, 2000, 3072],
  100000: [8000, 1500000, 5000, 10000, 3000, 5120],
}
const target = labels[n]
assert.ok(target)
const name = (i, j) => 'group-' + i + '/unit' + j + '.ts'
function body(i, j, version = 0) {
  if (!j) return 'export const v0=' + i + '+' + version
  return 'import {v' + (j - 1) + '} from "./unit' + (j - 1) + '"; export const v' + j + '=v' + (j - 1) + '+1'
}
const peak = () => Math.round(process.resourceUsage().maxRSS / 1024)
const emit = (data) => console.log(JSON.stringify(data))

if (process.argv[3] === 'cold') {
  const root = process.argv[4]
  const api = createService({ root, state: path.join(path.dirname(root), 'cold'), mode: 'inspect' })
  const start = performance.now()
  const meta = await api.call('open', { mode: 'identity' })
  assert.equal(meta.index.progress, 'not_started')
  const identity = performance.now() - start
  const info = await api.call('open')
  const full = performance.now() - start
  assert.equal(info.inventory.total, n)
  assert.equal(info.inventory.gap_count, 0)
  emit({ identity, full, peak: peak(), snapshot: info.snapshot_id })
  api.close()
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'z-scale-suite-'))
  const root = path.join(dir, 'project'),
    state = path.join(dir, 'store')
  const stats = { identity: [], cold: [], query: [], resume: [], locate: [], edit: [] }
  const measure = async (key, action) => {
    const start = performance.now()
    const result = await action()
    stats[key].push(Math.round(performance.now() - start))
    return result
  }
  const p95 = (xs) => xs.slice().sort((x, y) => x - y)[Math.ceil(xs.length * 0.95) - 1]
  const start = performance.now()
  let service
  try {
    fs.mkdirSync(root)
    for (let i = 0; i < n / 100; i++) {
      fs.mkdirSync(path.join(root, 'group-' + i))
      for (let j = 0; j < 100; j++) fs.writeFileSync(path.join(root, name(i, j)), body(i, j))
    }
    let snapshot,
      high = 0
    emit({
      n,
      policy: target,
      fixture: digest([body.toString(), name.toString(), n]),
      evaluator: digest(fs.readFileSync(me)),
      runtime: process.version,
      platform: process.platform,
      arch: process.arch,
    })
    for (let i = 0; i < 20; i++) {
      const start = performance.now()
      const row = JSON.parse(
        execFileSync(process.execPath, [me, String(n), 'cold', root], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: target[1] + 5000,
        })
      )
      const ms = performance.now() - start
      const overhead = Math.max(0, ms - row.full)
      if (!i) snapshot = row.snapshot
      assert.equal(snapshot, row.snapshot)
      high = Math.max(high, row.peak)
      stats.identity.push(Math.round(row.identity + overhead))
      stats.cold.push(Math.round(ms))
      emit({ n, cold: i + 1, ms: stats.cold.at(-1), identity: stats.identity.at(-1), peak: row.peak })
    }
    service = createService({ root, state })
    const launch = performance.now()
    const e = await service.call('open', { mode: 'enroll', op_id: 'enroll' })
    assert.equal(e.snapshot_id, snapshot)
    emit({ n, enroll: Math.round(performance.now() - launch), snapshot })
    const expected = Array.from({ length: 99 }, (_, i) => i + 1)
    const file = path.join(root, name(0, 0))
    for (let i = 0; i < 100; i++) {
      const module = (37 * i) % (n / 100)
      const q = await measure('query', () => service.call('impact', { paths: [name(module, 0)] }))
      assert.deepEqual(
        q.downstream.map((x) => x.path),
        expected.map((k) => name(module, k))
      )
      assert.ok(!q.incomplete)
      const locate = await measure('locate', () =>
        service.call('locate', { query: name(module, 49), limit: 5 })
      )
      assert.equal(locate.items[0].path, name(module, 49))
      const v = await measure('resume', () => service.call('resume'))
      assert.equal(v.project.chapters.length, 13)
      if (i) assert.ok(v.readiness.risks.includes('UNRECORDED_CHANGE'))
      fs.writeFileSync(file, body(0, 0, i + 1))
      const c = await measure('edit', () => service.call('changes'))
      assert.equal(c.affected.length, 100)
      assert.equal(c.initial.length, 1)
      assert.equal(c.initial[0].after, digest(body(0, 0, i + 1)))
      high = Math.max(high, peak())
      emit({
        n,
        round: i + 1,
        peak: peak(),
        ...Object.fromEntries(['query', 'locate', 'resume', 'edit'].map((k) => [k, stats[k].at(-1)])),
      })
    }
    const summary = Object.fromEntries(Object.entries(stats).map(([k, x]) => [k, p95(x)]))
    const observed = [
      summary.identity,
      summary.cold,
      summary.resume,
      summary.edit,
      Math.max(summary.locate, summary.query),
      high,
    ]
    emit({
      n,
      snapshot,
      observed,
      target,
      passed: observed.map((x, i) => x <= target[i]),
      p95: summary,
      high,
      totalMs: Math.round(performance.now() - start),
    })
  } finally {
    service?.close()
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()))
    assert.ok(path.basename(dir).startsWith('z-scale-suite-'))
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
