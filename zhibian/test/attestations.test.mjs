import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto'
import { canonical, digest } from '../common.mjs'
import { invoke } from '../protocol.mjs'
import { provision } from '../authority.mjs'
import { sandbox } from './sandbox.mjs'

async function setup(t) {
  const box = sandbox(t, {
    'provider.mjs': 'export const value=2',
    'smoke.test.mjs':
      "import test from 'node:test';import {value} from './provider.mjs';test('case-one',()=>{if(value!==2)throw Error('wrong')})",
  })
  const { access, credentials } = provision(path.join(box.dir, 'keys'), {
    op: ['coordinator', 'worker'],
    viewer: ['reader'],
  })
  const attestors = path.join(box.dir, 'trust.json')
  const directory = path.join(box.dir, 'receipts')
  fs.mkdirSync(directory)
  const keys = {},
    issuers = []
  for (const [name, roles] of [
    ['backup', ['checkpoint', 'replay']],
    ['restore', ['drill']],
    ['builder', ['build']],
    ['operator', ['deployment']],
    ['runner', ['tests']],
  ]) {
    const pair = generateKeyPairSync('ed25519')
    keys[name] = pair.privateKey
    issuers.push({ name, roles, domain: name, key: pair.publicKey.export({ format: 'pem', type: 'spki' }) })
  }
  fs.writeFileSync(attestors, JSON.stringify({ version: 1, directory, issuers, datasets: ['orders'] }))
  const [a, b] = credentials.map((c) => box.client(c.name, { access, credential: c.file, attestors }))
  const { project_id, workspace_id, checkpoint_id, snapshot_id } = await a.enroll()
  const { manifest } = await a.request('recover', { checkpoint_id })
  const base = { project_id, workspace_id, checkpoint_id, snapshot_id, manifest }
  function create(issuer, claims, signer = issuer) {
    const receipt_id = randomUUID()
    const payload = {
      version: 1,
      receipt_id,
      issuer,
      issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      ...base,
      proof_ref: 'external/' + receipt_id,
      ...claims,
    }
    const signature = sign(null, Buffer.from(canonical(payload)), keys[signer]).toString('base64')
    fs.writeFileSync(path.join(directory, receipt_id + '.json'), JSON.stringify({ payload, signature }))
    return receipt_id
  }
  const apply = (receipt_id, actor = a) =>
    invoke(actor.api, 'audit', {
      project_id,
      op_id: randomUUID(),
      action: 'attest',
      receipt_id,
      reason: 'offline lock-step check',
    })
  const inspect = (args = {}) => invoke(b.api, 'audit', { action: 'assurance', checkpoint_id, ...args })
  const submit = (issuer, claims) => apply(create(issuer, claims))
  return { ...box, a, b, create, apply, inspect, submit, base }
}

test('joint point requires a continuous data sequence and an independent successful drill for this exact code checkpoint', async (t) => {
  const { submit, inspect, write, a } = await setup(t)
  const shared = { dataset: 'orders', restore_id: 'case-1' }
  const end = digest('commit data')
  const baseline = await submit('backup', {
    type: 'checkpoint',
    ...shared,
    from_cursor: 120,
    target_cursor: 144,
    backup_hash: digest('initial'),
  })
  assert.equal((await inspect()).data[0].status, 'replay_missing')
  await assert.rejects(
    submit('backup', {
      type: 'replay',
      ...shared,
      from_cursor: 121,
      to_cursor: 144,
      previous: baseline.receipt_id,
      result_hash: end,
    }),
    /DISCONTINUITY/
  )
  const middle = await submit('backup', {
    type: 'replay',
    ...shared,
    from_cursor: 120,
    to_cursor: 144,
    previous: baseline.receipt_id,
    result_hash: end,
  })
  assert.equal((await inspect()).data[0].status, 'drill_missing')
  await assert.rejects(
    submit('restore', {
      type: 'drill',
      ...shared,
      cursor: 144,
      previous: middle.receipt_id,
      result_hash: digest('wrong'),
      integrity: true,
      constraints: true,
    }),
    /INTEGRITY/
  )
  await submit('restore', {
    type: 'drill',
    ...shared,
    cursor: 144,
    previous: middle.receipt_id,
    result_hash: end,
    integrity: true,
    constraints: true,
  })
  const ok = await inspect()
  assert.equal(ok.data[0].status, 'attested_in_scope')
  assert.equal(ok.production_permitted, false)
  write('provider.mjs', 'export const value=8')
  assert.equal((await inspect()).current_workspace, false)
  assert.ok((await a.request('audit', { action: 'verify' })).valid)
})
test('a build cannot stand in for a deployed artifact; actual wrong bytes and multiple environments remain distinct', async (t) => {
  const { submit, inspect } = await setup(t)
  const artifact_hash = digest('release')
  const build = await submit('builder', { type: 'build', release_id: 'v1', artifact_hash })
  assert.equal((await inspect()).builds[0].status, 'build_only')
  for (const [environment, loaded_hash] of [
    ['staging', artifact_hash],
    ['production', digest('previous')],
  ]) {
    await submit('operator', {
      type: 'deployment',
      build_id: build.receipt_id,
      environment,
      instance: 'instance-1',
      loaded_hash,
    })
  }
  const x = await inspect()
  assert.equal(x.deployments.find((d) => d.environment === 'staging').status, 'attested_match')
  assert.equal(x.deployments.find((d) => d.environment === 'production').status, 'different_artifact')
  assert.equal(x.production_permitted, false)
})
test('client cannot issue authoritative receipts; false signature, wrong issuer and wrong snapshot are refused', async (t) => {
  const { b, create, apply, inspect } = await setup(t)
  const facts = { type: 'build', release_id: 'r1', artifact_hash: digest('test') }
  await assert.rejects(apply(create('builder', facts, 'operator')), /BAD_RECEIPT/)
  await assert.rejects(apply(create('operator', facts)), /BAD_RECEIPT/)
  await assert.rejects(apply(create('builder', { ...facts, snapshot_id: digest('other') })), /STALE_REVISION/)
  await assert.rejects(apply(create('builder', facts), b), /ACCESS_DENIED/)
  const id = create('builder', facts)
  await apply(id)
  assert.ok((await apply(id)).already_recorded)
  assert.equal((await inspect()).builds.length, 1)
})

test('attested test runs distinguish skipped, failed, actual execution and covered paths, including stale input', async (t) => {
  const { spawnSync } = await import('node:child_process')
  const { a, root, submit, write } = await setup(t)
  const { task_id } = await a.create()
  const gate = () => a.request('gate', { task_id })
  const read = async () =>
    (await a.request('read', { section: 'testcases', task_id })).items.find((x) => x.name === 'case-one')
  const name = 'case-one'
  const result = (status, environment = 'node', extra = {}) =>
    submit('runner', {
      type: 'tests',
      suite: 'integration',
      task_id,
      environment,
      run_id: randomUUID(),
      report_hash: digest(status),
      results: [{ path: 'smoke.test.mjs', name, status, covered: [] }],
      ...extra,
    })
  assert.equal((await read()).executed, false)
  await result('fail')
  assert.ok((await gate()).reasons.includes('FAILED_TEST_CASE'))
  await result('skip')
  await result('pass', 'browser')
  assert.ok((await gate()).reasons.includes('FAILED_TEST_CASE'))
  await assert.rejects(
    result('pass', 'node', { results: [{ path: 'no.ts', status: 'pass', name, covered: [] }] }),
    /BAD_RECEIPT/
  )
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const proc = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'smoke.test.mjs'], {
    env,
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(proc.status, 0, proc.stderr)
  assert.match(proc.stdout, /ok 1 - case-one/)
  const run = await result('pass', 'node', {
    report_hash: digest(proc.stdout),
    results: [{ path: 'smoke.test.mjs', name, status: 'pass', covered: ['provider.mjs'] }],
  })
  assert.equal((await gate()).status, 'pass')
  const current = await read()
  assert.equal(current.executed, true)
  assert.equal(current.runs.find((x) => x.receipt_id === run.receipt_id).status, 'pass')
  assert.deepEqual(current.covered, ['provider.mjs'])
  write('provider.mjs', 'export const value=0')
  const expired = await read()
  assert.equal(expired.executed, false)
  assert.deepEqual(expired.covered, [])
  assert.ok(expired.runs.every((x) => !x.current))
  assert.ok((await gate()).reasons.includes('FAILED_TEST_CASE'))
})
