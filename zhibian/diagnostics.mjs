import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { createService } from './service.mjs'
import { analyze } from './analysis.mjs'
import { digest, ensure, id, VERSION } from './common.mjs'
import { tools } from './protocol.mjs'
import { pythonExecutable } from './runtime.mjs'
import { writableVersion } from './store.mjs'

function dependency(file, args) {
  try {
    const value = execFileSync(file, args, {
      encoding: 'utf8',
      windowsHide: true,
      cwd: path.dirname(process.execPath),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    }).trim()
    return { available: true, version: value }
  } catch {
    return { available: false }
  }
}
export async function doctor() {
  const db = new DatabaseSync(':memory:')
  let sqlite
  try {
    sqlite = db.prepare('SELECT sqlite_version() AS version').get().version
    db.exec('CREATE TABLE check_write (v INTEGER); INSERT INTO check_write VALUES (1)')
  } finally {
    db.close()
  }
  await import('./mcp.mjs')
  const files = [
    ['a.ts', 'export function inspect(){}'],
    ['a.py', 'def check(): pass'],
  ].map(([rel, content]) => ({ rel, content, hash: digest(content), size: content.length, scope: 'text' }))
  const graph = analyze({ snapshot_id: digest(files), files, gaps: [] })
  const python = dependency(pythonExecutable(), ['-I', '-S', '-B', '--version'])
  python.available = python.available && graph.symbols.some((x) => x.name === 'check')
  const git = dependency('git', ['--version'])
  return {
    version: VERSION,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    sqlite,
    sqlite_write: writableVersion(sqlite),
    tools: tools().length,
    transport: ['stdio', 'http:loopback'],
    javascript: { available: graph.symbols.some((x) => x.name === 'inspect') },
    python,
    git,
    limitations: graph.gaps,
    production_permitted: false,
  }
}

export async function demo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhibian-demo-'))
  const root = path.join(dir, 'sample'),
    state = path.join(dir, 'ledger'),
    restore = path.join(dir, 'restored')
  fs.mkdirSync(root)
  const services = []
  const connect = (identity) => {
    const api = createService({ root, state, restore, identity, mode: 'demo', host: 'demo' })
    services.push(api)
    return api
  }
  try {
    const code = 'export const v0=1'
    const input = 'unit0.ts'
    fs.writeFileSync(path.join(root, input), code)
    for (let i = 1; i <= 6; i++) {
      const prior = 'v' + (i - 1)
      fs.writeFileSync(
        path.join(root, 'unit' + i + '.ts'),
        'import {' + prior + "} from './unit" + (i - 1) + "'; export const v" + i + '=' + prior + '+1'
      )
    }
    fs.writeFileSync(path.join(root, 'untouched.ts'), 'export const n=0')
    const a = connect('first-agent')
    const { project_id, checkpoint_id } = await a.call('open', { mode: 'enroll', op_id: id('enroll') })
    const criterion = 'Trace all six consumer levels while keeping the independent control isolated'
    const { task_id } = await a.call('task', {
      action: 'create',
      project_id,
      op_id: id('task'),
      paths: [input],
      goal: 'Update the input version',
      criteria: [criterion],
    })
    const use = async (api, tool, input) => {
      const p = await api.call('resume', { task_id })
      return api.call(tool, {
        task_id,
        project_id,
        op_id: id('operation'),
        task_rev: p.versions.task_rev,
        lease_epoch: p.versions.lease_epoch,
        basis: p.impact_state.basis_id,
        ...input,
      })
    }
    const plan = await use(a, 'plan', { action: 'save', paths: [input], reason: 'Verify downstream consumers' })
    fs.writeFileSync(path.join(root, input), 'export const v0=2')
    await use(a, 'changes', { action: 'record', feature_id: 'demo.input', reason: 'Change the input from 1 to 2' })
    const first = await a.call('gate', { task_id })
    const offer = await use(a, 'handoff', { action: 'offer', to: 'second-agent', next: 'Review six levels of consumers' })
    a.close()
    const b = connect('second-agent')
    const pkt = await b.call('resume', { task_id })
    const accepted = await use(b, 'handoff', {
      action: 'accept',
      handoff_id: offer.handoff_id,
      ack: pkt.readiness.must_read,
    })
    const actual = await b.call('impact', { paths: [input], target: 'unit6.ts' })
    ensure(
      first.status === 'block' &&
        plan.predictions.length === 6 &&
        actual.trace.total === 6 &&
        actual.downstream.length === 6 &&
        actual.downstream.every((x, i) => x.path === 'unit' + (i + 1) + '.ts' && x.hard),
      'DEMO_FAILED',
      'Unexpected impact scope'
    )
    const checks = [input, ...plan.predictions]
    const details = Object.fromEntries(checks.map((p, i) => [p, 'Verified the input or dependency at depth ' + i]))
    await use(b, 'evidence', {
      action: 'pass',
      paths: checks,
      details,
      method: 'fixture_assertion',
      detail: 'Compared against an independent list',
    })
    await use(b, 'evidence', {
      action: 'pass',
      paths: ['@task'],
      requirement: criterion,
      method: 'fixture_assertion',
      detail: 'Found all six levels and excluded the unrelated control',
    })
    const final = await b.call('gate', { task_id })
    ensure(final.status === 'pass', 'DEMO_FAILED', 'Checks remain open')
    await use(b, 'task', { action: 'complete' })
    const preview = await b.call('recover', { action: 'preview', checkpoint_id })
    await b.call('recover', {
      action: 'restore',
      project_id,
      checkpoint_id,
      manifest: preview.manifest,
      op_id: id('demo-restore'),
    })
    const audit = await b.call('audit', { action: 'verify' })
    const restored = fs.readFileSync(path.join(restore, input), 'utf8') === code
    ensure(restored && audit.valid, 'DEMO_FAILED', 'Recovery or audit failed')
    return {
      sample: 'Two clients, six dependency levels and an isolated restore',
      hops: actual.trace.total,
      first_gate: first.status,
      initial_required: first.counts.required,
      received_by: accepted.owner,
      final_gate: final.status,
      restored,
      verified_events: audit.events,
      production_permitted: false,
    }
  } finally {
    for (const api of services) api.close()
    ensure(
      path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('zhibian-demo-'),
      'OUT_OF_SCOPE',
      'Temporary directory validation failed'
    )
    fs.rmSync(dir, { force: true, recursive: true, maxRetries: 3 })
  }
}
