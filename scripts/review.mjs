#!/usr/bin/env node
// Opt-in, local review workflow. Only the external state directory is writable.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseArgs } from 'node:util'
import { ProjectStore, isTestFile } from '../lib/core/graph.js'
import { affectedPaths, reverseEdges, isHard } from '../lib/core/dependents.js'

const usage = 'node scripts/review.mjs init|plan|check|accept --root DIR --state DIR [--contracts FILE] [--path FILE ...] [--revision ID --actor NAME --note TEXT] [--json]'
const action = process.argv[2]
const json = process.argv.includes('--json')
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const ensure = (ok, why) => { if (!ok) throw Error(why) }
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const options = { maxFiles: 900, maxEdges: 20000, maxFileBytes: 262144, maxTotalBytes: 32 * 1024 * 1024 }
const compare = (a, b) => (a.distance - b.distance) || a.path.localeCompare(b.path)

function loadPolicy(source) {
  if (!source) return { ...options, contracts: [], excludeRootDirs: [] }
  const bytes = fs.readFileSync(source.path)
  ensure(crypto.createHash('sha256').update(bytes).digest('hex') === source.hash,
    'Contract file changed. Inspect and initialize a new state directory.')
  const value = JSON.parse(bytes.toString('utf8'))
  const { schemaVersion, excludeRootDirs = [] } = value
  ensure(Array.isArray(value.edges) && (schemaVersion === 1 && !('excludeRootDirs' in value) ||
    schemaVersion === 2 && Array.isArray(value.excludeRootDirs)), 'Invalid contract schema')
  ensure(excludeRootDirs.every(name => typeof name === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(name)),
    'Use literal top-level directory names only')
  const seen = new Set()
  for (const { from, to, reason } of value.edges) {
    const key = from + '\0' + to
    ensure(typeof from === 'string' && typeof to === 'string' && from !== to && !seen.has(key) &&
      typeof reason === 'string' && reason.trim(), 'Invalid, duplicate or unexplained contract')
    seen.add(key)
  }
  return { ...options, contracts: value.edges, excludeRootDirs }
}

function validate(store) {
  if (store.truncated || store.counts().deferred || !store.counts().files) {
    throw Error('Incomplete or empty index ' + JSON.stringify(store.graph.limits))
  }
  for (const { from, to } of store.options.contracts) {
    for (const p of [from, to]) ensure(Object.hasOwn(store.graph.nodes, p), 'Missing contract endpoint ' + p)
  }
}

function init(root, state, file) {
  ensure(!fs.existsSync(state), 'State exists. Reuse it with check or choose a new empty location.')
  const source = file ? { path: fs.realpathSync(file), hash: digest(file) } : null
  const policy = loadPolicy(source)
  const tmp = fs.mkdtempSync(state + '.init-')
  try {
    const store = new ProjectStore(root, tmp, policy)
    store.reindex()
    validate(store)
    const lock = store.createVersionLock()
    ensure(lock.ok, lock.error)
    fs.writeFileSync(path.join(tmp, 'baseline.json'), JSON.stringify({
      schemaVersion: 1, root, source, lockHash: digest(store.versionLockPath()),
    }, null, 2))
    fs.renameSync(tmp, state)
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true })
    throw error
  }
}

function report(store, paths, accepted) {
  const { graph, options: { contracts, excludeRootDirs } } = store
  const gate = store.gate({ rescan: false })
  const { files } = read(store.versionLockPath())
  const required = [], hints = [], added = [], removed = [], changed = []
  let pendingNew = 0
  const reasons = new Map(contracts.map(e => [e.from + '\0' + e.to, e.reason]))
  const emit = (rel, { via, distance, provenance }, hard) => {
    const row = { path: rel, via, distance, provenance: hard ? provenance : 'inferred',
      reason: reasons.get(rel + '\0' + via) }
    const group = hard ? required : hints
    group.push(row)
  }
  for (const [rel, node] of Object.entries(graph.nodes)) {
    const isNew = !Object.hasOwn(files, rel)
    if (isNew) added.push(rel)
    else if (files[rel].hash !== node.hash) changed.push(rel)
    const needsFirstReview = isNew && !node.verifiedHash
    if (needsFirstReview) pendingNew++
    if (action === 'plan') continue
    if (needsFirstReview) {
      emit(rel, { via: 'added', distance: 0, provenance: 'self' }, true)
    } else if (node.state === 'stale') {
      const provenance = node.invalidatedByProvenance
      emit(rel, { via: node.invalidatedBy, provenance, distance: node.invalidatedDistance }, isHard(provenance))
    }
  }
  if (pendingNew) {
    gate.status = 'block'
    gate.reasons.push(pendingNew + ' new file(s) need first review')
  }
  for (const rel of Object.keys(files)) if (!Object.hasOwn(graph.nodes, rel)) removed.push(rel)
  if (action === 'plan') {
    for (const [rel, row] of affectedPaths(reverseEdges(graph.edges), paths)) emit(rel, row, isHard(row.provenance))
  }
  required.sort(compare)
  hints.sort(compare)
  const tests = [...new Set([...paths, ...required.map(r => r.path)].filter(isTestFile))]
  const exitCode = action !== 'plan' && (required.length || gate.status === 'block') ? 1 : 0
  return { schemaVersion: 1, action, revision: graph.revision, gate: gate.status, counts: gate.counts,
    reasons: gate.reasons, excludeRootDirs, paths, required, hints, tests, changed, added, removed, accepted, exitCode }
}

function run() {
  const string = { type: 'string' }
  const { values: a } = parseArgs({ args: process.argv.slice(3), options: {
    root: string, state: string, contracts: string, path: { ...string, multiple: true },
    actor: string, note: string, revision: string, json: { type: 'boolean' },
  } })
  ensure(['init', 'plan', 'check', 'accept'].includes(action) && a.root && a.state, usage)
  ensure(!a.contracts || action === 'init', 'Contracts are fixed at init')
  if (action !== 'accept' && action !== 'plan') ensure(!a.path, 'Only plan and accept take paths')
  const root = fs.realpathSync(a.root)
  const state = fs.existsSync(a.state) ? fs.realpathSync(a.state)
    : path.join(fs.realpathSync(path.dirname(path.resolve(a.state))), path.basename(a.state))
  const relative = path.relative(root, state)
  ensure(relative && (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)), 'Keep state outside the project')
  if (action === 'init') init(root, state, a.contracts)
  const base = read(path.join(state, 'baseline.json'))
  ensure(base.schemaVersion === 1 && base.root === root, 'Wrong baseline for project')
  const policy = loadPolicy(base.source)
  const store = new ProjectStore(root, state, policy)
  ensure(store.lastIndexAt && base.lockHash === digest(store.versionLockPath()), 'Missing or changed baseline lock')
  const sync = store.refreshIfDirty(true)
  ensure(sync.ok, sync.error)
  validate(store)
  const paths = [...new Set((a.path || []).map(p => p.replace(/\\/g, '/').replace(/^\.\//, '')))]
  if (action === 'plan' || action === 'accept') ensure(paths.length, 'Supply at least one --path')
  for (const p of paths) ensure(Object.hasOwn(store.graph.nodes, p), 'Unknown path ' + p)
  let accepted = 0
  if (action === 'accept') {
    ensure(a.actor?.trim() && a.note?.trim() && a.revision, 'Require --revision, --actor and --note')
    const result = store.verify(paths, { revision: a.revision, actor: a.actor, detail: a.note, source: 'offline-review' })
    ensure(result.ok, result.error)
    accepted = result.verified
  }
  const result = report(store, paths, accepted)
  fs.appendFileSync(path.join(state, 'review.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...result }) + '\n')
  return result
}

function show(r) {
  console.log('知变  |  操作 ' + r.action + '  |  门禁 ' + r.gate + '  |  修订号 ' + r.revision)
  if (r.excludeRootDirs.length) console.log('不扫描的顶层目录  ' + r.excludeRootDirs.join(', '))
  console.log('文件 ' + r.counts.files + '  |  未验证 ' + r.counts.unverified + '  |  已确认 ' + r.accepted)
  console.log('相对首次基线  修改 ' + r.changed.length + '  新增 ' + r.added.length + '  删除 ' + r.removed.length)
  console.log('建议检查的测试文件  ' + (r.tests.join(', ') || '未找到静态映射，需人工选择测试'))
  for (const [title, items] of [[action === 'plan' ? '确定依赖' : '待复核', r.required], ['提示', r.hints]]) {
    console.log(title + '  ' + items.length)
    for (const row of items.slice(0, 15)) console.log('  ' + row.path + ' ← ' + row.via + '  ' + (row.reason || row.provenance))
    if (items.length > 15) console.log('  用 --json 查看全部条目')
  }
  console.log('结果仅表示已登记依赖的状态。未执行项目代码或测试。')
}

try {
  const result = run()
  if (json) console.log(JSON.stringify(result, null, 2))
  else show(result)
  process.exitCode = result.exitCode
} catch (error) {
  if (json) console.log(JSON.stringify({ action, error: error.message, exitCode: 2 }))
  else console.error(error.message)
  process.exitCode = 2
}
