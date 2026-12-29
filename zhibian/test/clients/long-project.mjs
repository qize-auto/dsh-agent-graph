// Long wall-clock check against the unpacked program. A single database, alternating clients.
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { digest } from '../../common.mjs'

const bundle = process.argv[2],
  dir = path.resolve(process.argv[3])
const duration = Number(process.argv[4]) * 60000,
  interval = Number(process.argv[5]) * 1000
const bin = bundle === 'source' ? process.execPath : path.join(bundle, 'runtime/node.exe')
const cli =
  bundle === 'source'
    ? fileURLToPath(new URL('../../cli.mjs', import.meta.url))
    : path.join(bundle, 'app/cli.mjs')
assert.ok(duration >= 1000 && duration <= 86400000 && interval >= 100 && interval <= 60000)
const root = path.join(dir, 'project'),
  state = path.join(dir, 'ledger')
fs.mkdirSync(dir)
fs.mkdirSync(root)
const files = Array.from({ length: 7 }, (_, i) => 'module' + i + '.ts')
const content = (n) => 'export const m=' + n
fs.writeFileSync(path.join(root, files[0]), content(0))
for (let i = 1; i < files.length; i++)
  fs.writeFileSync(path.join(root, files[i]), "import './module" + (i - 1) + "'")
fs.writeFileSync(path.join(root, 'protected.md'), 'User material')
fs.writeFileSync(path.join(root, '.env'), 'excluded demo data')
let recoveries = 0
function drill(head) {
  const base = path.join(dir, 'drill-' + turn)
  fs.mkdirSync(base)
  const archive = path.join(base, 'archive'),
    restore = path.join(base, 'copy'),
    fork = path.join(base, 'fork')
  const run = (args, input) =>
    JSON.parse(
      execFileSync(bin, [cli, ...args, ...(input ? ['--stdin'] : [])], {
        cwd: base,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 90000,
        maxBuffer: 8388608,
        input: input ? JSON.stringify(input) : undefined,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    )
  const backup = run(['backup', '--state', state, '--out', archive])
  assert.equal(backup.head, head)
  const args = ['--archive', archive, '--manifest', backup.manifest]
  assert.ok(run(['extract', ...args, '--restore', restore]).verified)
  assert.ok(!fs.existsSync(path.join(restore, '.env')))
  assert.equal(fs.readFileSync(path.join(restore, files[0]), 'utf8'), content(edits))
  const project = ['--root', restore, '--state', fork]
  const answer = run(['fork', ...args, ...project])
  assert.equal(answer.reconciliation_task, null)
  const packet = run(['call', 'resume', ...project], { task_id })
  assert.equal(packet.readiness.holder, null)
  assert.ok(packet.recovery.excluded.includes('.env'))
  assert.equal(packet.versions.event_seq, backup.events + 1)
  assert.ok(!packet.verification.required.some((x) => x.includes('.env')))
  const previous = run(['call', 'recover', ...project], {
    action: 'preview',
    checkpoint_id: backup.checkpoint_id,
  })
  assert.equal(previous.inherited, true)
  assert.equal(previous.files, 8)
  recoveries++
}
let last = 0,
  turn = 0,
  epoch = 0,
  edits = 0,
  transfers = 0,
  restarts = 0,
  failures = 0
let project_id,
  task_id,
  stopped = false
const times = []
const at = () => new Date().toISOString()
const emit = (x) =>
  fs.appendFileSync(path.join(dir, 'rounds.jsonl'), JSON.stringify({ at: at(), ...x }) + '\n', { flush: true })
const start = performance.now()
const original = {
  start: at(),
  duration,
  interval,
  process: process.pid,
  runtime: process.version,
  cli_digest: digest(fs.readFileSync(cli)),
  test_digest: digest(fs.readFileSync(new URL(import.meta.url))),
}
emit({ experiment: original })
async function connect(identity) {
  const c = new Client({ name: 'zhibian-continuity-' + identity, version: '1.0.0' })
  const transport = new StdioClientTransport({
    command: bin,
    args: [cli, 'mcp', '--root', root, '--state', state, '--identity', identity, '--ttl', '1800'],
    cwd: dir,
  })
  await c.connect(transport)
  assert.equal((await c.listTools()).tools.length, 27)
  async function call(tool, params = {}) {
    const ans = await c.callTool({ name: 'zhibian_' + tool, arguments: params })
    const data = JSON.parse(ans.content[0].text)
    if (ans.isError) throw Error(tool + ' ' + JSON.stringify(data.error))
    if (data.segmented) throw Error('fixture response too large ' + tool)
    return data
  }
  const active = async (tool, action, extra = {}) => {
    const p = await call('resume', { task_id })
    return call(tool, {
      task_id,
      project_id,
      task_rev: p.versions.task_rev,
      lease_epoch: p.versions.lease_epoch,
      basis: p.impact_state.basis_id,
      op_id: 'cycle-' + turn + '-' + tool + '-' + action,
      action,
      ...extra,
    })
  }
  return { call, active, close: () => c.close(), identity, pid: transport.pid }
}
const agents = []
let owner = 0
async function cycle() {
  if (turn && turn % 30 === 0) {
    await agents[owner].close()
    agents[owner] = await connect('client-' + owner)
    restarts++
  }
  let a = agents[owner]
  if (turn === 0) {
    const p = await a.call('open', { mode: 'enroll', op_id: 'enroll' })
    project_id = p.project_id
    const task = await a.call('task', {
      project_id,
      op_id: 'create',
      goal: 'measure a single project',
      action: 'create',
      paths: [files[0]],
      criteria: ['preserve original'],
      protected: ['protected.md'],
    })
    task_id = task.task_id
    epoch = task.lease_epoch
  }
  if (turn % 10 === 0) {
    edits++
    fs.writeFileSync(path.join(root, files[0]), content(edits))
    const r = await a.active('changes', 'record', { reason: 'source revision ' + edits })
    assert.equal(r.affected_count, 7)
    const todo = await a.call('gate', { task_id })
    assert.equal(todo.status, 'block')
    assert.equal(todo.counts.required, 8)
    await a.active('evidence', 'pass', {
      paths: files,
      detail: 'check seven files',
      details: Object.fromEntries(files.map((x) => [x, 'fixture ' + edits + ' ' + x])),
    })
    const control = fs.readFileSync(path.join(root, 'protected.md'), 'utf8')
    assert.equal(control, 'User material')
    await a.active('evidence', 'pass', {
      op_id: 'cycle-' + turn + '-criterion',
      paths: ['@task'],
      requirement: 'preserve original',
      detail: 'protected file remains original',
    })
  }
  if (turn && turn % 5 === 0) {
    const b = agents[1 - owner]
    const h = await a.active('handoff', 'offer', { to: b.identity, next: 'read current revision ' + edits })
    const incoming = await b.call('resume', { task_id })
    assert.equal(incoming.work.next_action, 'read current revision ' + edits)
    const accepted = await b.active('handoff', 'accept', {
      handoff_id: h.handoff_id,
      ack: incoming.readiness.must_read,
    })
    assert.ok(accepted.lease_epoch > epoch)
    epoch = accepted.lease_epoch
    await assert.rejects(a.active('task', 'note', { text: 'late previous owner' }), /NOT_OWNER/)
    owner = 1 - owner
    a = b
    transfers++
  } else if (turn % 2 === 0) {
    const r = await a.active('claim', 'renew')
    assert.equal(r.lease_epoch, epoch)
  }
  const p = await a.call('resume', { task_id })
  assert.equal(p.readiness.holder, a.identity)
  assert.equal(p.versions.lease_epoch, epoch)
  assert.equal(p.readiness.gate, 'pass')
  const gate = await agents[1 - owner].call('gate', { task_id })
  assert.equal(gate.status, 'pass')
  assert.equal(gate.completion_allowed, false)
  const restored = await a.call('recover', { action: 'preview' })
  assert.equal(restored.entries.items.find((x) => x.path === files[0]).hash, digest(content(edits)))
  const audit = await a.call('audit', { action: 'verify' })
  assert.ok(audit.valid)
  assert.ok(audit.events >= last)
  last = audit.events
  const op = await a.call('history', {
    action: 'operation',
    lookup_op: 'cycle-' + Math.floor(turn / 10) * 10 + '-changes-record',
  })
  assert.equal(op.total, 1)
  assert.equal(op.items[0].result.affected_count, 7)
  return audit.head
}
try {
  agents.push(await connect('client-0'))
  agents.push(await connect('client-1'))
  for (;;) {
    const t = performance.now()
    const head = await cycle()
    if (turn % 60 === 0) drill(head)
    const ms = Math.round(performance.now() - t)
    times.push(ms)
    emit({
      round: ++turn,
      ms,
      epoch,
      edits,
      transfers,
      restarts,
      recoveries,
      events: last,
      head,
      owner,
      client_processes: agents.map((x) => x.pid),
    })
    if (performance.now() - start >= duration) break
    if (fs.existsSync(path.join(dir, 'STOP'))) {
      stopped = true
      break
    }
    await delay(Math.min(Math.max(0, duration - (performance.now() - start)), Math.max(0, interval - ms)))
  }
} catch (e) {
  failures++
  emit({ error: e.message, round_attempt: turn + 1 })
  process.exitCode = 1
} finally {
  await Promise.allSettled(agents.map((a) => a.close()))
  const report = {
    ...original,
    turn,
    epoch,
    edits,
    transfers,
    restarts,
    recoveries,
    failures,
    events: last,
    stopped,
    end: at(),
    elapsedMs: Math.round(performance.now() - start),
    p95: times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1],
  }
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(report, null, 2), { flag: 'wx', flush: true })
  console.log(JSON.stringify(report))
}
