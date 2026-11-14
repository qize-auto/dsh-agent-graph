/**
 * Core graph tests: indexing, inferred edges, staleness propagation, impact,
 * verify and gate. Run with: node lib/core/test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import { ProjectStore } from './graph.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-graph-test-'))
const project = path.join(tmpRoot, 'project')
const dataDir = path.join(tmpRoot, 'data')
fs.mkdirSync(project, { recursive: true })
fs.writeFileSync(path.join(project, 'spec.md'), '# spec\n\nnet revenue = paid - refunds\ncurrency CNY\n')
fs.writeFileSync(path.join(project, 'table.md'), '# table\n\ncomputed from spec.md\n')
fs.writeFileSync(path.join(project, 'report.md'), '# report\n\ncites table.md\n')
fs.writeFileSync(path.join(project, 'config.yaml'), 'version: 1\n')
fs.writeFileSync(path.join(project, 'ignore-me.bin'), Buffer.from([0, 1, 2, 3]))

const options = {
  maxFiles: 100,
  maxFileBytes: 262144,
  maxTotalBytes: 8 * 1024 * 1024,
  maxEdges: 2000,
  autoIndex: true,
}

const store = new ProjectStore(project, dataDir, options)
const first = store.reindex()
assert.equal(first.ok, true)
assert.equal(first.files, 4, 'only text files are indexed')
assert.equal(store.graph.nodes['spec.md'].state, 'unverified')
assert.ok(
  store.graph.edges.some((e) => e.from === 'table.md' && e.to === 'spec.md'),
  'table.md should reference spec.md',
)
assert.ok(
  store.graph.edges.some((e) => e.from === 'report.md' && e.to === 'table.md'),
  'report.md should reference table.md',
)

const impact0 = store.impact('spec.md', 3)
assert.ok(impact0.direct.includes('table.md'), 'table.md is a direct dependent')
assert.ok(impact0.transitive.includes('report.md'), 'report.md is transitive through table.md')

// Change the upstream spec: spec -> stale, dependents -> stale.
fs.writeFileSync(path.join(project, 'spec.md'), '# spec v2\n\nnet revenue = paid - refunds\ncurrency CNY\nbooked_at\n')
const second = store.reindex()
assert.equal(second.changed, 1)
assert.equal(store.graph.nodes['spec.md'].state, 'stale')
assert.equal(store.graph.nodes['table.md'].state, 'stale', 'downstream table should be stale')
assert.equal(store.graph.nodes['report.md'].state, 'stale', 'downstream report should be stale')
assert.equal(store.graph.nodes['config.yaml'].state, 'unverified', 'unrelated config untouched')
assert.equal(store.gate().status, 'block')

const impact1 = store.impact('spec.md', 3)
assert.equal(impact1.stale.length >= 3, true, 'stale set includes spec/table/report')

const verified = store.verify(['spec.md', 'table.md', 'report.md'])
assert.equal(verified.verified, 3)
assert.equal(store.gate().status, 'warn', 'config.yaml is still unverified, so gate warns')
store.verify(['config.yaml'])
assert.equal(store.gate().status, 'pass', 'all nodes verified -> gate passes')

// History: the index that produced the change is archived, and diff reports it.
const history = store.history()
assert.equal(history.length >= 2, true, 'history contains the previous index and the current one')
const historyDiff = store.diff(history[0], store.lastIndexAt)
assert.equal(historyDiff.counts.stateChanged >= 1, true, 'diff reports changed states')
assert.equal(store.snapshot(store.lastIndexAt).current, true, 'current snapshot is live state')

// Reopen is an explicit, auditable state transition.
const reopened = store.reopen(['table.md'])
assert.equal(reopened.reopened, 1)
assert.equal(store.gate().status, 'block', 'reopening a node blocks the gate')
store.verify(['table.md'])
assert.equal(store.gate().status, 'pass')

// Proposal lifecycle: risk >= 2 requires approval before apply.
const proposal = store.createProposal({
  path: 'report.md',
  instruction: 'rename report title',
  find: '# report',
  replace: '# report v2',
  risk: 2,
  author: 'test',
}).proposal
const early = store.applyProposal(proposal.id)
assert.equal(early.ok, false, 'high-risk proposal cannot apply before approval')
const approved = store.approveProposal(proposal.id, 'tester')
assert.equal(approved.ok, true)
const applied = store.applyProposal(proposal.id)
assert.equal(applied.ok, true, 'approved proposal applies')
assert.equal(fs.readFileSync(path.join(project, 'report.md'), 'utf8').includes('# report v2'), true)
assert.equal(store.listProposals().length, 1)
const afterApply = store.reindex()
assert.equal(afterApply.changed, 1, 'applying a proposal produces a tracked change')
store.verify(['report.md'])
assert.equal(store.gate().status, 'pass')

// New file added to an existing graph: added node starts unverified; downstream
// of the new node is stale only when an existing node references it.
fs.writeFileSync(path.join(project, 'appendix.md'), '# appendix\n\nsee spec.md\n')
const third = store.reindex()
assert.equal(third.added, 1)
assert.equal(store.graph.nodes['appendix.md'].state, 'unverified')

// Removing a file drops its node instead of keeping an unverifiable ghost.
fs.unlinkSync(path.join(project, 'appendix.md'))
const fourth = store.reindex()
assert.equal(fourth.removed, 1)
assert.equal(store.graph.nodes['appendix.md'], undefined)
assert.equal(store.gate().status, 'pass', 'dropping a deleted file does not leave the graph blocked')

// A file that still exists but falls outside a smaller index window must not be
// reported as "missing" (that would block a graph for cap/ignore reasons).
fs.writeFileSync(path.join(project, 'zz-extra1.md'), '# extra1\n')
fs.writeFileSync(path.join(project, 'zz-extra2.md'), '# extra2\n')
store.options.maxFiles = 100
store.reindex()
store.options.maxFiles = 2
const fifth = store.reindex()
assert.equal(fifth.removed, 0, 'all remaining files still exist')
const deferred = Object.values(store.graph.nodes).filter((n) => n.deferred)
assert.equal(deferred.length > 0, true, 'nodes outside the window are deferred')
const missing = Object.values(store.graph.nodes).filter((n) => n.state === 'missing')
assert.equal(missing.length, 0, 'no ghost missing nodes')
assert.equal(store.gate().status !== 'pass', true, 'graph with deferred/unverified nodes is not fully verified')

// Backfill: manifest adapter, tests adapter, docs adapter, dedupe, coverage and review.
store.options.maxFiles = 100
fs.mkdirSync(path.join(project, '.agent-graph'), { recursive: true })
fs.writeFileSync(
  path.join(project, '.agent-graph', 'backfill.json'),
  JSON.stringify({
    nodes: [{ path: 'legacy-note.md', kind: 'doc' }],
    edges: [{ from: 'table.md', to: 'legacy-note.md', type: 'depends_on', confidence: 0.9 }],
  }),
)
fs.writeFileSync(path.join(project, 'report.test.md'), '# test for report\n')
fs.writeFileSync(path.join(project, 'dup-a.md'), 'same content\n')
fs.writeFileSync(path.join(project, 'dup-b.md'), 'same content\n')
store.reindex()
const backfill = store.backfill(['manifest', 'tests', 'docs'])
assert.equal(backfill.ok, true)
assert.ok(backfill.coverage.totals.legacy >= 1, 'backfilled nodes are legacy-unverified')
assert.ok(backfill.coverage.edges.byProvenance.tests >= 1, 'tests adapter adds verifies edges')
assert.ok(backfill.coverage.edges.byProvenance.declared >= 1, 'manifest/docs adapter adds declared edges')
assert.ok(backfill.stats.duplicatesMerged >= 1, 'identical content is auto-merged')
const dupNodes = Object.keys(store.graph.nodes).filter((rel) => rel.startsWith('dup-'))
assert.equal(dupNodes.length, 1, 'duplicate files collapse onto one canonical node')
const review = store.reviewQueue()
assert.ok(review.nodes.some((node) => node.path === 'legacy-note.md'), 'review queue contains legacy nodes')
assert.ok(review.edges.length >= 1, 'review queue contains low-confidence edges')
const confirmed = store.confirmEdge({ from: 'table.md', to: 'legacy-note.md', type: 'depends_on' })
assert.equal(confirmed.ok, true)
assert.equal(store.graph.edges.find((e) => e.from === 'table.md' && e.to === 'legacy-note.md').confidence, 1)
const confirmedNode = store.confirmNode('legacy-note.md')
assert.equal(confirmedNode.ok, true)
assert.equal(store.graph.nodes['legacy-note.md'].state, 'verified')
assert.equal(store.gate().status, 'warn')

// LLM-extracted claims become legacy claim nodes with evidence edges.
const claims = store.addClaims([
  { text: 'net revenue uses booked minus refunds from v2', evidence: ['spec.md'], confidence: 0.7 },
])
assert.equal(claims.ok, true)
assert.equal(claims.accepted.length, 1)
const claimRel = claims.accepted[0].id
assert.ok(claimRel.startsWith('claim:'))
assert.equal(store.graph.nodes[claimRel].kind, 'claim')
assert.equal(store.graph.nodes[claimRel].state, 'legacy-unverified')
const claimEdge = store.graph.edges.find((e) => e.from === claimRel && e.to === 'spec.md')
assert.ok(claimEdge, 'claim links to its evidence')
assert.equal(claimEdge.provenance, 'llm-extracted')
assert.equal(store.gate().status, 'warn')

// Node purpose, role, workflow stage and upstream/downstream chains.
const specQuery = store.query('spec.md')
assert.ok(specQuery.purpose && specQuery.purpose.length > 0, 'every node has a one-line purpose')
assert.ok(['数据', '说明', '契约/说明', '实现', '配置'].includes(specQuery.role), 'node role is classified')
assert.ok(['前提 / 输入', '中间产物', '交付 / 输出', '验证', '结论', '孤立节点'].includes(specQuery.stage))
assert.ok(specQuery.downstream.length >= 1, 'spec has downstream consumers')
assert.ok(specQuery.downstream[0].purpose, 'downstream entries carry their purpose')
const reportQuery = store.query('report.md')
assert.ok(reportQuery.upstream.length >= 1, 'report has an upstream chain')
assert.ok(reportQuery.downstream.length >= 1, 'report has a downstream chain')
assert.ok(reportQuery.purpose.includes('report'), 'purpose is extracted from the doc title/body')

// Activity ledger: a changed file becomes a reviewable task record.
fs.writeFileSync(path.join(project, 'report.md'), fs.readFileSync(path.join(project, 'report.md'), 'utf8') + '\nactivity probe\n')
store.reindex()
const activity = store.activity(10)
assert.ok(activity.changes.length >= 1, 'activity lists changed artifacts')
assert.ok(activity.changes.some((row) => row.path === 'report.md'), 'changed file is in activity')
assert.ok(activity.summary.affected >= 1, 'activity reports affected scope')
assert.ok(activity.timeline.length >= 1, 'activity has a timeline')
assert.ok(activity.changes.find((row) => row.path === 'report.md').impact.total >= 1)
store.verify([...new Set(activity.changes.flatMap((row) => [row.path, ...row.impact.pendingPaths.map((p) => p.path)]))])

// Static import edges, node validity windows, version lock and traceability.
fs.mkdirSync(path.join(project, 'src'), { recursive: true })
fs.writeFileSync(path.join(project, 'src', 'b.py'), 'VALUE = 1\n')
fs.writeFileSync(path.join(project, 'src', 'a.py'), 'from src.b import VALUE\n')
fs.writeFileSync(path.join(project, 'src', 'd.js'), 'export const D = 1\n')
fs.writeFileSync(path.join(project, 'src', 'c.js'), "import { D } from './d.js'\n")
store.reindex()
assert.ok(
  store.graph.edges.some((e) => e.from === 'src/a.py' && e.to === 'src/b.py' && e.provenance === 'static'),
  'python import creates a static edge',
)
assert.ok(
  store.graph.edges.some((e) => e.from === 'src/c.js' && e.to === 'src/d.js' && e.provenance === 'static'),
  'js import creates a static edge',
)
store.verify(['src/a.py', 'src/b.py', 'src/c.js', 'src/d.js'])
fs.appendFileSync(path.join(project, 'src', 'b.py'), 'VALUE = 2\n')
store.reindex()
const beforeValidity = store.query('src/b.py')
assert.equal(beforeValidity.validity.hashChanged, true, 'hash change is visible as validity drift')
assert.ok(beforeValidity.validity.staleSince > 0, 'stale timestamp is recorded')
assert.equal(store.query('src/a.py').validity.invalidatedBy, 'src/b.py', 'dependent records its invalidator')
store.verify(['src/b.py', 'src/a.py', 'src/c.js', 'src/d.js'])
assert.equal(store.query('src/b.py').validity.hashChanged, false, 'verify re-bases the validity hash')
const lock = store.createVersionLock()
assert.equal(lock.ok, true)
const cleanAudit = store.auditVersionLock()
assert.equal(cleanAudit.summary.drift, 0, 'fresh lock has no drift')
fs.appendFileSync(path.join(project, 'src', 'd.js'), '// drift\n')
store.reindex()
const dirtyAudit = store.auditVersionLock()
assert.ok(dirtyAudit.summary.filesChanged >= 1, 'lock audit detects content drift')
assert.ok(dirtyAudit.summary.drift >= 1)
const coverage = store.coverage()
assert.ok(coverage.traceability && typeof coverage.traceability.orphans === 'number')
assert.ok(coverage.traceability.codeArtifacts >= 4)

fs.mkdirSync(path.join(project, 'assets'), { recursive: true })
fs.writeFileSync(path.join(project, 'assets', 'pixel.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]))
store.reindex()
assert.equal(store.graph.nodes['assets/pixel.png'].media, true, 'media file becomes a node')
assert.ok(store.graph.nodes['assets/pixel.png'].purpose.includes('媒体'), 'media node has a human purpose')
assert.ok(store.coverage().traceability.mediaArtifacts >= 1, 'coverage counts media artifacts')

// Multi-agent primitives: actor attribution, advisory locks, failure ledger, test detection.
fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }))
const detected = store.detectTestCommand()
assert.equal(detected.command, 'npm', 'detects package.json test script')
assert.equal(detected.args[0], 'test')
const artifactLock = store.acquireLock('report.md', 'agent-a', 60 * 1000)
assert.equal(artifactLock.ok, true)
const lockConflict = store.acquireLock('report.md', 'agent-b', 60 * 1000)
assert.equal(lockConflict.ok, false, 'second agent cannot lock the same artifact')
assert.equal(store.releaseLock('report.md', 'agent-a').released, true)
assert.equal(Object.keys(store.listLocks()).length, 0)
store.appendFailure({ kind: 'probe', path: 'report.md', message: 'expected' })
assert.ok(store.readFailures(10).some((item) => item.kind === 'probe'))
store.reindex({ actor: 'agent-a', sessionId: 'session-1' })
const ledger = store.readChanges(5)
assert.ok(ledger.some((item) => item.actor === 'agent-a' && item.sessionId === 'session-1'), 'ledger records actor/session')
const activityAfter = store.activity(5)
assert.ok(Array.isArray(activityAfter.changesets), 'activity groups changesets')
assert.ok(activityAfter.summary.failures >= 1, 'activity counts recorded failures')

// Evidence ledger: verification is backed by explicit evidence, not a bare boolean.
const evidence = store.recordEvidence({ path: 'report.md', kind: 'test', status: 'pass', source: 'unit-test', detail: 'assertions passed' })
assert.equal(evidence.ok, true)
assert.ok(store.evidenceFor('report.md').some((item) => item.kind === 'test' && item.status === 'pass'))
assert.ok(Array.isArray(store.query('report.md').evidence), 'query exposes evidence')
assert.deepEqual(JSON.parse(JSON.stringify(store.query('report.md'))), store.query('report.md'), 'query output is lossless JSON')

// Idempotence: a second reindex without file changes must not duplicate nodes or edges.
const edgeCountBefore = store.graph.edges.length
const nodeCountBefore = Object.keys(store.graph.nodes).length
store.reindex()
assert.equal(store.graph.edges.length, edgeCountBefore, 'reindex is idempotent for edges')
assert.equal(Object.keys(store.graph.nodes).length, nodeCountBefore, 'reindex is idempotent for nodes')

// Claim evidence: a claim is only supported when its evidence paths are verified.
store.verify(['report.md'])
store.addClaims([{ text: '报告结论成立', evidence: ['report.md'], confidence: 0.8 }])
const claimRel2 = Object.keys(store.graph.nodes).find((rel) => store.graph.nodes[rel].kind === 'claim' && store.graph.nodes[rel].claim === '报告结论成立')
assert.ok(claimRel2, 'claim node is created')
const claimQuery = store.query(claimRel2)
assert.equal(claimQuery.claimStatus.supported, true, 'claim is supported by a verified evidence path')

// Test mapping: a test file's static imports become verifies edges to source.
const mapProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-test-map-'))
fs.mkdirSync(path.join(mapProject, 'src', 'lib'), { recursive: true })
fs.mkdirSync(path.join(mapProject, 'tests'), { recursive: true })
fs.writeFileSync(path.join(mapProject, 'src', 'lib', 'core.py'), 'VALUE = 1\n')
fs.writeFileSync(path.join(mapProject, 'tests', 'test_core.py'), 'from lib.core import VALUE\n\ndef test_value():\n    assert VALUE == 1\n')
const mapStore = new ProjectStore(
  mapProject,
  path.join(os.tmpdir(), 'ag-test-map-data-' + Date.now()),
  { maxFiles: 50, maxFileBytes: 65536, maxTotalBytes: 4 * 1024 * 1024, maxEdges: 500, autoIndex: true },
)
const mapResult = mapStore.reindex()
assert.ok(mapResult.testMapping.testFiles >= 1, 'test file detected')
assert.ok(
  mapStore.graph.edges.some((e) => e.from === 'tests/test_core.py' && e.to === 'src/lib/core.py' && e.type === 'verifies' && e.provenance === 'tests'),
  'test imports become verifies edges',
)

// Gate confidence: inferred-only stale must warn in balanced mode, not block.
const softProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-soft-gate-'))
fs.mkdirSync(path.join(softProject, 'src', 'lib'), { recursive: true })
fs.writeFileSync(path.join(softProject, 'src', 'lib', 'core.py'), 'VALUE = 1\n')
fs.writeFileSync(path.join(softProject, 'src', 'lib', '__init__.py'), '')
fs.writeFileSync(path.join(softProject, 'src', 'app.py'), 'from lib.core import VALUE\n')
fs.writeFileSync(path.join(softProject, 'plan.md'), '实现依赖 src/app.py 的输出。\n')
const softStore = new ProjectStore(
  softProject,
  path.join(os.tmpdir(), 'ag-soft-gate-data-' + Date.now()),
  { maxFiles: 50, maxFileBytes: 65536, maxTotalBytes: 4 * 1024 * 1024, maxEdges: 500, autoIndex: true },
)
softStore.reindex()
assert.ok(
  softStore.graph.edges.some((e) => e.from === 'src/app.py' && e.to === 'src/lib/core.py' && e.provenance === 'static'),
  'python absolute import resolves through src-layout package root',
)
softStore.verify(Object.keys(softStore.graph.nodes))
fs.appendFileSync(path.join(softProject, 'src', 'app.py'), 'VALUE = 2\n')
softStore.reindex()
softStore.verify(['src/app.py'])
softStore.gateStrictInferred = false
const balanced = softStore.gate()
assert.equal(balanced.status, 'warn', 'inferred-only stale is a warning in balanced mode')
assert.equal(balanced.counts.hardStale, 0, 'no hard stale remains after verifying the changed file')
assert.ok(balanced.counts.softStale >= 1, 'the dependent is tracked as soft stale')
softStore.gateStrictInferred = true
assert.equal(softStore.gate().status, 'block', 'strict mode still blocks on inferred stale')

// Same-turn write: gate() must reindex if dirty so completion cannot skip stale marking.
const dirtyProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-dirty-gate-'))
fs.mkdirSync(path.join(dirtyProject, 'src'), { recursive: true })
fs.writeFileSync(path.join(dirtyProject, 'src', 'a.js'), 'export const n = 1\n')
fs.writeFileSync(path.join(dirtyProject, 'src', 'b.js'), "import { n } from './a.js'\n")
const dirtyStore = new ProjectStore(
  dirtyProject,
  path.join(os.tmpdir(), 'ag-dirty-gate-data-' + Date.now()),
  { maxFiles: 50, maxFileBytes: 65536, maxTotalBytes: 4 * 1024 * 1024, maxEdges: 500, autoIndex: true },
)
dirtyStore.reindex()
dirtyStore.verify(Object.keys(dirtyStore.graph.nodes))
assert.equal(dirtyStore.gate().status, 'pass', 'verified graph passes before the same-turn write')
fs.writeFileSync(path.join(dirtyProject, 'src', 'a.js'), 'export const n = 2\n')
dirtyStore.dirty = true
const dirtyGate = dirtyStore.gate()
assert.equal(dirtyStore.dirty, false, 'gate refreshes a dirty graph')
assert.equal(dirtyStore.graph.nodes['src/a.js'].state, 'stale', 'changed file is marked stale inside gate()')
assert.equal(dirtyStore.graph.nodes['src/b.js'].state, 'stale', 'dependent is marked stale in the same gate call')
assert.equal(dirtyGate.status, 'block', 'same-turn completion cannot pass a stale graph')

const origReindex = dirtyStore.reindex.bind(dirtyStore)
dirtyStore.dirty = true
dirtyStore.reindex = () => {
  throw new Error('index boom')
}
const failedGate = dirtyStore.gate()
assert.equal(failedGate.status, 'block', 'gate fails closed when a dirty reindex throws')
assert.equal(failedGate.refreshFailed, true)
assert.ok(failedGate.reasons.some((reason) => /reindex failed/.test(reason)))
assert.equal(dirtyStore.dirty, true, 'failed refresh leaves the graph dirty')
dirtyStore.reindex = origReindex
dirtyStore.dirty = false

// JS re-exports and dynamic import() are first-class static edges.
const jsProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-js-import-'))
fs.mkdirSync(path.join(jsProject, 'src'), { recursive: true })
fs.writeFileSync(path.join(jsProject, 'src', 'mod.js'), 'export const n = 1\n')
fs.writeFileSync(
  path.join(jsProject, 'src', 'reexport.js'),
  "export { n } from './mod.js'\nexport * from './mod.js'\n",
)
fs.writeFileSync(
  path.join(jsProject, 'src', 'dynamic.js'),
  "export async function load() { return import('./mod.js') }\n",
)
fs.writeFileSync(
  path.join(jsProject, 'src', 'side.js'),
  "import './mod.js'\n",
)
const jsStore = new ProjectStore(
  jsProject,
  path.join(os.tmpdir(), 'ag-js-import-data-' + Date.now()),
  { maxFiles: 50, maxFileBytes: 65536, maxTotalBytes: 4 * 1024 * 1024, maxEdges: 500, autoIndex: true },
)
jsStore.reindex()
const hasStatic = (from, to) =>
  jsStore.graph.edges.some((e) => e.from === from && e.to === to && e.provenance === 'static')
assert.ok(hasStatic('src/reexport.js', 'src/mod.js'), 'export ... from becomes a static edge')
assert.ok(hasStatic('src/dynamic.js', 'src/mod.js'), 'dynamic import() becomes a static edge')
assert.ok(hasStatic('src/side.js', 'src/mod.js'), 'side-effect import becomes a static edge')

// Package re-exports: from pkg import Name should reach the defining module, not only __init__.py.
const reexportProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-reexport-'))
fs.mkdirSync(path.join(reexportProject, 'src', 'pkg'), { recursive: true })
fs.mkdirSync(path.join(reexportProject, 'tests'), { recursive: true })
fs.writeFileSync(path.join(reexportProject, 'src', 'pkg', 'core.py'), 'class Command:\n    pass\n')
fs.writeFileSync(
  path.join(reexportProject, 'src', 'pkg', '__init__.py'),
  'from .core import Command as Command\n',
)
fs.writeFileSync(path.join(reexportProject, 'tests', 'test_command.py'), 'from pkg import Command\n')
const reexportStore = new ProjectStore(
  reexportProject,
  path.join(os.tmpdir(), 'ag-reexport-data-' + Date.now()),
  { maxFiles: 50, maxFileBytes: 65536, maxTotalBytes: 4 * 1024 * 1024, maxEdges: 500, autoIndex: true },
)
reexportStore.reindex()
assert.ok(
  reexportStore.graph.edges.some((e) => e.from === 'tests/test_command.py' && e.to === 'src/pkg/__init__.py' && e.provenance === 'static'),
  'named import still edges to the package root',
)
assert.ok(
  reexportStore.graph.edges.some((e) => e.from === 'tests/test_command.py' && e.to === 'src/pkg/core.py' && e.provenance === 'static'),
  'named import follows the package re-export to the defining module',
)
assert.ok(
  reexportStore.graph.edges.some((e) => e.from === 'tests/test_command.py' && e.to === 'src/pkg/core.py' && e.type === 'verifies'),
  'test mapping verifies the defining module, not only the package root',
)

// Attribute use: `import pkg` / `import pkg as alias` then `pkg.Name` reaches the defining module.
const attrProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-attr-'))
fs.mkdirSync(path.join(attrProject, 'src', 'pkg'), { recursive: true })
fs.mkdirSync(path.join(attrProject, 'tests'), { recursive: true })
fs.writeFileSync(path.join(attrProject, 'src', 'pkg', 'core.py'), 'class Command:\n    pass\n')
fs.writeFileSync(path.join(attrProject, 'src', 'pkg', 'termui.py'), 'def prompt():\n    return 1\n')
fs.writeFileSync(
  path.join(attrProject, 'src', 'pkg', '__init__.py'),
  'from .core import Command as Command\nfrom .termui import prompt as prompt\n',
)
fs.writeFileSync(
  path.join(attrProject, 'tests', 'test_attr.py'),
  'import pkg\nimport pkg as alias\n\ndef use():\n    return pkg.Command, alias.prompt, pkg.termui\n',
)
const attrStore = new ProjectStore(
  attrProject,
  path.join(os.tmpdir(), 'ag-attr-data-' + Date.now()),
  { maxFiles: 50, maxFileBytes: 65536, maxTotalBytes: 4 * 1024 * 1024, maxEdges: 500, autoIndex: true },
)
attrStore.reindex()
const hasAttr = (from, to) =>
  attrStore.graph.edges.some((e) => e.from === from && e.to === to && e.provenance === 'static')
assert.ok(hasAttr('tests/test_attr.py', 'src/pkg/__init__.py'), 'import pkg still edges to the package root')
assert.ok(hasAttr('tests/test_attr.py', 'src/pkg/core.py'), 'pkg.Command follows the re-export to core.py')
assert.ok(hasAttr('tests/test_attr.py', 'src/pkg/termui.py'), 'alias.prompt and pkg.termui reach termui.py')

// JS package.json main: require('../..') should reach the package entry, not stop at the directory.
const pkgjsProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pkgjs-'))
fs.mkdirSync(path.join(pkgjsProject, 'lib'), { recursive: true })
fs.mkdirSync(path.join(pkgjsProject, '__tests__', 'application'), { recursive: true })
fs.writeFileSync(
  path.join(pkgjsProject, 'package.json'),
  JSON.stringify({ name: 'koa', main: 'lib/application.js', exports: { '.': { require: './lib/application.js' } } }),
)
fs.writeFileSync(path.join(pkgjsProject, 'lib', 'application.js'), 'module.exports = class Application {}\n')
fs.writeFileSync(path.join(pkgjsProject, 'lib', 'response.js'), 'module.exports = {}\n')
fs.writeFileSync(
  path.join(pkgjsProject, 'lib', 'application.js'),
  "const response = require('./response')\nmodule.exports = class Application {}\n",
)
fs.writeFileSync(
  path.join(pkgjsProject, '__tests__', 'application', 'currentContext.test.js'),
  "const Koa = require('../..')\nmodule.exports = Koa\n",
)
const pkgjsStore = new ProjectStore(
  pkgjsProject,
  path.join(os.tmpdir(), 'ag-pkgjs-data-' + Date.now()),
  { maxFiles: 50, maxFileBytes: 65536, maxTotalBytes: 4 * 1024 * 1024, maxEdges: 500, autoIndex: true },
)
pkgjsStore.reindex()
assert.ok(
  pkgjsStore.graph.edges.some((e) => e.from === '__tests__/application/currentContext.test.js' && e.to === 'lib/application.js' && e.provenance === 'static'),
  'require("../..") follows package.json main to lib/application.js',
)

// Pytest fixture: tests requesting `runner` should reach the module that defines CliRunner.
const fixProject = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-fix-'))
fs.mkdirSync(path.join(fixProject, 'src', 'pkg'), { recursive: true })
fs.mkdirSync(path.join(fixProject, 'tests'), { recursive: true })
fs.writeFileSync(path.join(fixProject, 'src', 'pkg', 'testing.py'), 'class CliRunner:\n    def invoke(self):\n        return 0\n')
fs.writeFileSync(path.join(fixProject, 'src', 'pkg', '__init__.py'), 'from .testing import CliRunner as CliRunner\n')
fs.writeFileSync(
  path.join(fixProject, 'tests', 'conftest.py'),
  'import pytest\nfrom pkg.testing import CliRunner\n\n@pytest.fixture(scope="function")\ndef runner(request):\n    return CliRunner()\n',
)
fs.writeFileSync(
  path.join(fixProject, 'tests', 'test_term.py'),
  'def test_invoke(runner):\n    runner.invoke()\n',
)
const fixStore = new ProjectStore(
  fixProject,
  path.join(os.tmpdir(), 'ag-fix-data-' + Date.now()),
  { maxFiles: 50, maxFileBytes: 65536, maxTotalBytes: 4 * 1024 * 1024, maxEdges: 500, autoIndex: true },
)
fixStore.reindex()
assert.ok(
  fixStore.graph.edges.some((e) => e.from === 'tests/test_term.py' && e.to === 'src/pkg/testing.py' && e.provenance === 'static'),
  'pytest runner fixture edges the test to the CliRunner defining module',
)
assert.ok(
  fixStore.graph.edges.some((e) => e.from === 'tests/test_term.py' && e.to === 'src/pkg/testing.py' && e.type === 'verifies'),
  'test mapping verifies the fixture target',
)

console.log(JSON.stringify({
  ok: true,
  files: first.files,
  edges: first.edges,
  changed: second.changed,
  staleAfterChange: second.stale,
  impactDirect: impact0.direct,
  impactTransitive: impact0.transitive,
  finalGate: store.gate().status,
  dataDir: store.dir,
}, null, 2))
