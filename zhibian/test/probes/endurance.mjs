// Foreground acceptance test. All projects and backups are private fixtures under the supplied empty directory.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { createService } from '../../service.mjs'
import { saveBackup, useBackup } from '../../vault.mjs'
import { digest, utc } from '../../common.mjs'

const destination = path.resolve(process.argv[2])
const duration = Number(process.argv[3]) * 60000
const interval = Number(process.argv[4]) * 1000
assert.ok(Number.isFinite(duration) && duration >= 0 && duration <= 24 * 3600000)
assert.ok(Number.isFinite(interval) && interval >= 0.1 && interval <= 60000)
fs.mkdirSync(destination)
const log = path.join(destination, 'rounds.jsonl')
const since = performance.now()
const emit = (entry) =>
  fs.appendFileSync(log, JSON.stringify({ at: utc(), ...entry }) + '\n', { flag: 'a', flush: true })
const info = {
  since: utc(),
  runtime: process.version,
  platform: process.platform,
  seconds: duration / 1000,
  interval: interval / 1000,
  source: digest(fs.readFileSync(new URL(import.meta.url))),
  pid: process.pid,
}
emit({ begin: info })
let times = [],
  peak = 0,
  cycles = 0,
  events = 0,
  backups = 0,
  prior = 0,
  stopped = false,
  failures = 0
async function setUp(index) {
  const dir = path.join(destination, 'sample-' + index)
  fs.mkdirSync(dir)
  const root = path.join(dir, 'example')
  const state = path.join(dir, 'ledger')
  const writer = (rel, content) => fs.writeFileSync(path.join(root, rel), content)
  fs.mkdirSync(root)
  writer('tsconfig.json', '{"compilerOptions":{"paths":{"@/*":["./*"]}}}')
  for (let i = 0; i <= 6; i++)
    writer('s' + i + '.ts', i ? "import '" + (i % 2 ? '@/' : './') + 's' + (i - 1) + "'" : 'export const s=0')
  writer('user.txt', 'preserve current user material')
  const open = (actor) => createService({ root, state, identity: actor, host: 'endurance-fixture', ttl: 1800 })
  const a = open('owner')
  const { project_id } = await a.call('open', { mode: 'enroll', op_id: 'enroll' })
  a.close()
  return { dir, root, state, writer, open, project_id }
}
async function run(box, k) {
  const a = box.open('owner'),
    b = box.open('peer')
  try {
    const project_id = box.project_id
    const create = {
      project_id,
      action: 'create',
      paths: ['s0.ts'],
      goal: 'round ' + k,
      op_id: 'task-' + k,
      criteria: ['six'],
    }
    const task = await a.call('task', create)
    const task_id = task.task_id
    assert.equal((await b.call('task', create)).task_id, task_id)
    const invoke = async (api, name, action, options = {}) => {
      const q = await api.call('resume', { task_id })
      return api.call(name, {
        project_id,
        task_id,
        task_rev: q.versions.task_rev,
        lease_epoch: q.versions.lease_epoch,
        basis: q.impact_state.basis_id,
        action,
        op_id: k + '-' + action + '-' + name,
        ...options,
      })
    }
    box.writer('s0.ts', 'export const s=' + (k + 1))
    const c = await invoke(a, 'changes', 'record', { reason: 'six imports' })
    assert.equal(c.affected_count, 7)
    const o = await invoke(a, 'handoff', 'offer', { next: 'check every link', to: 'peer' })
    const v = await b.call('resume', { task_id })
    await invoke(b, 'handoff', 'accept', { handoff_id: o.handoff_id, ack: v.readiness.must_read })
    await assert.rejects(invoke(a, 'task', 'note', { text: 'late owner' }), /NOT_OWNER/)
    const first = await b.call('gate', { task_id })
    assert.equal(first.status, 'block')
    const paths = Array.from({ length: 7 }, (_, i) => 's' + i + '.ts')
    assert.deepEqual(first.required.map((x) => x.object).sort(), ['@task', ...paths])
    await invoke(b, 'evidence', 'pass', {
      op_id: k + '-batch',
      paths,
      detail: 'fixture check',
      details: Object.fromEntries(paths.map((p) => [p, 'checked ' + p])),
    })
    await invoke(b, 'evidence', 'pass', {
      paths: ['@task'],
      requirement: 'six',
      detail: 'six levels and protected control verified',
    })
    assert.equal((await b.call('gate', { task_id })).status, 'pass')
    await invoke(b, 'task', 'complete')
    const audit = await b.call('audit', { action: 'verify' })
    assert.ok(audit.valid)
    assert.ok(audit.events > prior)
    events += audit.events - prior
    prior = audit.events
    if (k % 5 === 0) {
      const out = path.join(box.dir, 'backup-' + k)
      const p = await saveBackup({ state: box.state, out })
      const restore = path.join(box.dir, 'copy-' + k)
      const res = useBackup('extract', { archive: out, manifest: p.manifest, restore })
      assert.ok(res.verified)
      for (const file of [...paths, 'user.txt'])
        assert.equal(
          digest(fs.readFileSync(path.join(restore, file))),
          digest(fs.readFileSync(path.join(box.root, file)))
        )
      backups++
    }
    return { head: audit.head, seq: audit.events }
  } finally {
    a.close()
    b.close()
  }
}
try {
  let box
  for (;;) {
    const start = performance.now()
    if (cycles % 20 === 0) {
      box = await setUp(Math.floor(cycles / 20))
      prior = 0
    }
    const result = await run(box, cycles)
    const ms = Math.round(performance.now() - start)
    peak = Math.max(peak, process.resourceUsage().maxRSS / 1024)
    times.push(ms)
    emit({ round: ++cycles, ms, peakMiB: peak, ...result })
    if (performance.now() - since >= duration) break
    if (fs.existsSync(path.join(destination, 'STOP'))) {
      stopped = true
      break
    }
    await sleep(Math.min(Math.max(0, duration - (performance.now() - since)), Math.max(0, interval - ms)))
  }
} catch (error) {
  failures++
  emit({ failure: cycles + 1, reason: error.message })
  process.exitCode = 1
} finally {
  const result = {
    ...info,
    end: utc(),
    cycles,
    failures,
    stopped,
    elapsedMs: Math.round(performance.now() - since),
    events,
    backups,
    peakMiB: peak,
    p95: times.sort((a, b) => a - b)[Math.ceil(cycles * 0.95) - 1],
  }
  fs.writeFileSync(path.join(destination, 'result.json'), JSON.stringify(result, null, 2) + '\n', {
    flag: 'wx',
    flush: true,
  })
  console.log(JSON.stringify(result))
}
