import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const source = fileURLToPath(new URL('../../', import.meta.url))
const pkg = process.argv[2]
const cli = pkg ? path.resolve(pkg, 'app/cli.mjs') : path.join(source, 'cli.mjs')
const node = pkg ? path.resolve(pkg, 'runtime/node.exe') : process.execPath
const sample = pkg ? path.resolve(pkg, 'examples') : path.join(source, 'examples')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhibian-e2e-'))
const root = path.join(dir, 'orders'),
  state = path.join(dir, 'ledger'),
  restore = path.join(dir, 'combined')
const example = (key) => path.join(sample, key + '.json')
const hash = (content) => createHash('sha256').update(content).digest('hex')
const emit = (x) => console.log(JSON.stringify(x))
const run = (args, input) =>
  JSON.parse(
    execFileSync(node, [cli, ...args], { encoding: 'utf8', windowsHide: true, cwd: dir, input, timeout: 40000 })
  )
const sessions = []
let project_id
async function open(name, entry, access) {
  const key = path.join(dir, name + '.token')
  run(['client-key', '--out', key])
  const params = [
    '--root',
    root,
    '--state',
    state,
    '--access',
    access,
    '--credential',
    entry.file,
    '--run-key',
    key,
    '--contracts',
    example('contracts'),
    '--restore',
    restore,
  ]
  const {
    mcpServers: { zhibian: spec },
  } = run(['config', ...params])
  const c = new Client({ name: 'fixture-' + name, version: '1.0' })
  sessions.push(c)
  await c.connect(new StdioClientTransport({ ...spec, cwd: dir }))
  const tools = await c.listTools()
  assert.equal(tools.tools.length, 24)
  async function request(short, a = {}) {
    const result = await c.callTool({
      name: 'zhibian_' + short,
      arguments: { ...(project_id ? { project_id } : {}), ...a },
    })
    const content = JSON.parse(result.content[0].text)
    if (result.isError) throw Error(short + ' ' + JSON.stringify(content.error))
    return content
  }
  const write = (short, a) => request(short, { op_id: randomUUID(), ...a })
  const next = async (task_id, short, a) => {
    const packet = await request('resume', { task_id })
    return write(short, {
      task_id,
      task_rev: packet.versions.task_rev,
      lease_epoch: packet.versions.lease_epoch,
      basis: packet.impact_state.basis_id,
      ...a,
    })
  }
  return { request, write, next, params }
}
try {
  fs.mkdirSync(root)
  const files = ['server/response.json', 'client/versions.json']
  const initial = ['{"emits":"v1"}', '{"accepts":["v1","v2"]}']
  const changes = ['{"emits":"v2"}', '{"accepts":["v2"]}']
  for (const [i, p] of files.entries()) {
    fs.mkdirSync(path.dirname(path.join(root, p)))
    fs.writeFileSync(path.join(root, p), initial[i])
  }
  const keys = run(['authority', '--stdin', '--out', path.join(dir, 'keys')], fs.readFileSync(example('roles')))
  const users = {}
  for (const entry of keys.credentials)
    if (entry.name !== 'riskReviewer') users[entry.name] = await open(entry.name, entry, keys.access)
  const { manager, editor, peer, contractReviewer, recoveryReviewer, observer } = users
  const enrolled = await manager.write('open', { mode: 'enroll' })
  project_id = enrolled.project_id
  emit({ version: run(['--version']).version, clients: sessions.length, tools: 24 })
  await assert.rejects(observer.write('task', { action: 'create', goal: 'not allowed' }), /ACCESS_DENIED/)
  const team = await manager.write('team', { action: 'create', name: 'orders', members: Object.keys(users) })
  const tasks = [],
    candidates = []
  const workers = [editor, peer]
  for (const [i, p] of files.entries()) {
    const assignment = {
      action: 'create',
      goal: 'align ' + p,
      assignee: ['editor', 'peer'][i],
      team_id: team.team_id,
      paths: [p],
      criteria: ['test current consumer'],
      reason: 'client compatibility',
      reviewers: ['contractReviewer', 'recoveryReviewer'],
      domains: ['contract'],
    }
    const plan = await manager.write('assign', assignment)
    const task = plan.task_id
    tasks.push(task)
    const worker = workers[i]
    await worker.next(task, 'claim', { action: 'acquire' })
    await worker.next(task, 'plan', { action: 'save', paths: [p], reason: 'align versions' })
    const intent = await worker.next(task, 'change', {
      action: 'prepare',
      paths: [p],
      feature_id: 'version-contract',
      effect_key: 'effect-' + i,
      reason: 'compatibility update',
      expected: 'v2',
    })
    const stage = await worker.next(task, 'change', {
      action: 'stage',
      change_id: intent.change_id,
      effect_key: intent.effect_key,
      files: [{ path: p, content: changes[i] }],
    })
    candidates.push(stage.candidate_id)
    const before = await worker.request('read', { section: 'file', path: p })
    assert.equal(before.items[0].text, initial[i])
    await worker.next(task, 'evidence', {
      action: 'pass',
      requirement: 'test current consumer',
      paths: ['@task'],
      method: 'fixture',
      detail: 'checked pre-change source digest ' + hash(before.items[0].text),
    })
  }
  for (const [i, k] of tasks.entries()) {
    const review = await workers[i].next(k, 'review', {
      action: 'request',
      reviewer: 'contractReviewer',
      domain: 'contract',
    })
    const text = await contractReviewer.request('read', {
      section: 'candidate',
      candidate_id: candidates[i],
      path: files[i],
    })
    assert.equal(text.items[0].text, changes[i])
    await contractReviewer.next(k, 'review', {
      action: 'approve',
      review_id: review.review_id,
      review_basis: review.review_basis,
      detail: 'read local candidate ' + hash(changes[i]),
    })
  }
  const preflight = await manager.request('integrate', { action: 'preview', candidate_ids: candidates })
  assert.equal(preflight.assertions[0].status, 'compatible')
  const group = { candidate_ids: candidates, combination_id: preflight.combination_id }
  const record = await manager.write('integrate', {
    ...group,
    action: 'record',
    reason: 're-evaluate both versions',
  })
  const review_basis = record.review_basis
  const assemble = () =>
    manager.write('integrate', { ...group, action: 'assemble', review_basis, reason: 'build isolated output' })
  await assert.rejects(assemble(), /REVIEW_REQUIRED/)
  for (const [reviewer, domain] of [
    [contractReviewer, 'contract'],
    [recoveryReviewer, 'recovery'],
  ]) {
    const contents = []
    for (const [i, k] of candidates.entries()) {
      const read = await reviewer.request('read', { section: 'candidate', candidate_id: k, path: files[i] })
      contents.push(JSON.parse(read.items[0].text))
    }
    assert.ok(contents[1].accepts.includes(contents[0].emits))
    const prior = await reviewer.request('recover', {
      action: 'preview',
      checkpoint_id: enrolled.checkpoint_id,
    })
    for (const [i, f] of files.entries())
      assert.equal(prior.entries.items.find((x) => x.path === f).hash, hash(initial[i]))
    await reviewer.write('review', {
      action: 'combination',
      combination_id: group.combination_id,
      review_basis,
      domain,
      verdict: 'approve',
      detail: 'checked input and original versions',
      artifact_ref: hash(JSON.stringify(contents) + prior.manifest),
    })
  }
  const product = await assemble()
  assert.equal(product.scope, 'isolated_combination')
  assert.equal(product.production_permitted, false)
  const restore_result = await manager.write('recover', {
    action: 'restore',
    checkpoint_id: product.checkpoint_id,
    manifest: product.manifest,
  })
  assert.equal(restore_result.verified, true)
  for (const [i, f] of files.entries()) {
    assert.equal(fs.readFileSync(path.join(restore, f), 'utf8'), changes[i])
    assert.equal(fs.readFileSync(path.join(root, f), 'utf8'), initial[i])
  }
  const audit = await observer.request('audit', { action: 'verify' })
  assert.ok(audit.valid)
  const view = await observer.request('resume')
  assert.equal(view.selection_required, true)
  emit({
    independent_credential_fixtures: 6,
    task_count: view.tasks.length,
    individual_review_count: 2,
    combination_review_count: product.approvals.length,
    source_original: true,
    candidate_exact: true,
    events: audit.events,
    denials: audit.rejections,
    production_permitted: product.production_permitted,
  })
} finally {
  await Promise.allSettled(sessions.map((c) => c.close()))
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
