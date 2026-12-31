import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { digest } from '../../common.mjs'

const old = path.resolve(process.argv[2])
const current = process.argv[3] ? path.resolve(process.argv[3]) : null
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-upgrade-'))
const root = path.join(temp, 'old source'),
  state = path.join(temp, 'old state')
const archive = path.join(temp, 'backup'),
  restore = path.join(temp, 'restored'),
  dest = path.join(temp, 'new state')
const legacy = ['--root', root, '--state', state],
  modern = ['--root', restore, '--state', dest]
const run = (base, cmd, args, data) => {
  const exe = base ? path.join(base, 'runtime', 'node.exe') : process.execPath
  const cli = base
    ? path.join(base, 'app', 'cli.mjs')
    : fileURLToPath(new URL('../../cli.mjs', import.meta.url))
  const options = [cli, cmd, ...args, ...(data ? ['--stdin'] : [])]
  const r = spawnSync(exe, options, {
    cwd: temp,
    windowsHide: true,
    encoding: 'utf8',
    input: data ? JSON.stringify(data) : undefined,
  })
  assert.ok(r.stdout, r.stderr)
  return JSON.parse(r.stdout)
}
const call = (product, params, tool, input) => run(product, 'call', [tool, ...params], input)
try {
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, 'keep.md'), 'User notes that must survive migration.')
  const initial = call(old, legacy, 'open', { mode: 'enroll', op_id: 'enroll' })
  const t = call(old, legacy, 'task', {
    project_id: initial.project_id,
    op_id: 'create',
    action: 'create',
    criteria: ['must recheck'],
    goal: 'verified old goal',
  })
  const file = path.join(state, 'zhibian.sqlite')
  const before = digest(fs.readFileSync(file))
  const view = call(current, legacy, 'open', {})
  assert.equal(view.capabilities.state_write, false)
  const refusal = call(current, legacy, 'task', {
    project_id: initial.project_id,
    action: 'create',
    op_id: 'no',
    goal: 'disallowed',
  })
  assert.equal(refusal.error.code, 'UPGRADE_REQUIRED')
  const backup = run(current, 'backup', ['--state', state, '--out', archive])
  const refs = ['--archive', archive, '--manifest', backup.manifest]
  const extracted = run(current, 'extract', [...refs, '--restore', restore])
  assert.ok(extracted.verified)
  const fork = run(current, 'fork', [...refs, ...modern])
  assert.ok(fork.committed)
  const p = call(current, modern, 'resume', { task_id: t.task_id })
  assert.equal(p.work.goal, 'verified old goal')
  assert.equal(p.readiness.holder, null)
  assert.ok(p.verification.required.length)
  assert.equal(
    call(old, modern, 'task', {
      project_id: fork.project_id,
      action: 'create',
      op_id: 'stale',
      goal: 'obsolete client',
    }).error.code,
    'UNSUPPORTED_SCHEMA'
  )
  assert.equal(call(current, modern, 'audit', { action: 'verify' }).valid, true)
  assert.equal(digest(fs.readFileSync(file)), before)
  assert.equal(call(old, legacy, 'resume', { task_id: t.task_id }).work.goal, 'verified old goal')
  console.log(
    JSON.stringify({
      original: run(old, '--version', []).version,
      updated: run(current, '--version', []).version,
      inputStateHash: before,
      source_unchanged: true,
      old_calls_denied: true,
      restored_goal: true,
      old_lease_revoked: true,
      original_reopens: true,
    })
  )
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
