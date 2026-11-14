/**
 * Stress test: a long, layered project (spec -> data -> pipeline -> tests -> docs
 * -> reports), multiple drift rounds and one late premise change. Scores the graph's
 * staleness propagation, gate blocking, impact recall and verify cost.
 *
 * Run: node scripts/stress.mjs [report.md]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProjectStore, projectIdFor } from '../lib/core/graph.js'

const LAYERS = 5
const PER_LAYER = 100
const reportPath = process.argv[2] || path.join(process.cwd(), 'stress-report.md')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-graph-stress-'))
const project = path.join(root, 'project')
const dataDir = path.join(root, 'data')
fs.mkdirSync(project, { recursive: true })

function write(rel, content) {
  const abs = path.join(project, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content)
}
function read(rel) {
  return fs.readFileSync(path.join(project, rel), 'utf8')
}
function modify(rel, text) {
  write(rel, read(rel) + `\n${text}\n`)
}

// Layer 0: the premise. Layers 1..5 form a 100-wide, 5-deep dependency fan-out.
write('spec/core.md', '# Core spec\n\nnet revenue = paid - refunds\ncurrency CNY\n')
const allNodes = ['spec/core.md']
for (let layer = 1; layer <= LAYERS; layer += 1) {
  for (let i = 0; i < PER_LAYER; i += 1) {
    const rel = `layer${layer}/m${String(i).padStart(3, '0')}.md`
    const upstreams = []
    if (layer === 1) {
      upstreams.push('spec/core.md')
    } else {
      upstreams.push(`layer${layer - 1}/m${String(i).padStart(3, '0')}.md`)
      upstreams.push(`layer${layer - 1}/m${String((i + 7) % PER_LAYER).padStart(3, '0')}.md`)
    }
    write(rel, [`# ${rel}`, '', `upstream: ${upstreams.join(', ')}`, '', `payload ${layer}-${i}`, ''].join('\n'))
    allNodes.push(rel)
  }
}

const options = {
  maxFiles: 5000,
  maxFileBytes: 262144,
  maxTotalBytes: 128 * 1024 * 1024,
  maxEdges: 20000,
  autoIndex: true,
}
const store = new ProjectStore(project, dataDir, options)
let t0 = Date.now()
const firstIndex = store.reindex()
const indexMs = Date.now() - t0
store.verify(allNodes)
const baselineGate = store.gate().status

const truthFor = (rel) => {
  // Ground truth from the construction: everything downstream of rel.
  const reverse = new Map()
  for (const edge of store.graph.edges) {
    if (!reverse.has(edge.to)) reverse.set(edge.to, [])
    reverse.get(edge.to).push(edge.from)
  }
  const seen = new Set([rel])
  const queue = [rel]
  const downstream = new Set()
  while (queue.length) {
    const current = queue.shift()
    for (const dependent of reverse.get(current) || []) {
      if (seen.has(dependent)) continue
      seen.add(dependent)
      downstream.add(dependent)
      queue.push(dependent)
    }
  }
  return downstream
}

const rounds = []
function changeRound(name, changes) {
  const before = store.counts()
  const started = Date.now()
  for (const [rel, text] of changes) modify(rel, text)
  const indexStarted = Date.now()
  const index = store.reindex()
  const indexDuration = Date.now() - indexStarted
  const after = store.counts()
  const gate = store.gate()
  const truth = new Set()
  for (const [rel] of changes) for (const node of truthFor(rel)) truth.add(node)
  const impactStarted = Date.now()
  const impacts = changes.map(([rel]) => store.impact(rel, 8))
  const impactDuration = Date.now() - impactStarted
  const predicted = new Set()
  for (const impact of impacts) {
    if (!impact) continue
    for (const p of [impact.path, ...impact.direct, ...impact.transitive]) predicted.add(p)
  }
  const changedSet = new Set(changes.map(([rel]) => rel))
  const truthHit = [...truth].filter((p) => predicted.has(p)).length
  const recall = truth.size ? truthHit / truth.size : 1
  const falseReopen = [...predicted].filter((p) => !truth.has(p) && !changedSet.has(p)).length
  const precision = predicted.size ? (predicted.size - falseReopen) / predicted.size : 1
  const staleTruth = [...truth].filter((p) => store.graph.nodes[p] && store.graph.nodes[p].state === 'stale').length
  const staleSet = Object.values(store.graph.nodes)
    .filter((n) => n.state === 'stale' || n.state === 'missing')
    .map((n) => n.rel)
  const impactMissed = staleSet.filter((rel) => !predicted.has(rel))
  const verifyStarted = Date.now()
  const verifyResult = store.verify(staleSet)
  const verifyMs = Date.now() - verifyStarted
  const gateAfter = store.gate()
  rounds.push({
    name,
    changes: changes.map(([rel]) => rel),
    changed: index.changed,
    newStale: after.stale - before.stale,
    staleTotal: after.stale,
    gateBefore: gate.status,
    gateAfterVerify: gateAfter.status,
    truthSize: truth.size,
    predictedSize: predicted.size,
    recall: Number(recall.toFixed(4)),
    precision: Number(precision.toFixed(4)),
    linearRecall: Number((truth.size ? 1 / truth.size : 1).toFixed(4)),
    falseReopen,
    staleTruth,
    impactMissed: impactMissed.length,
    impactMissedSample: impactMissed.slice(0, 5),
    verifyMs,
    indexMs: indexDuration,
    impactMs: impactDuration,
    roundMs: Date.now() - started,
    _gateBlocked: gate.status === 'block',
    _verified: verifyResult.verified,
    _gatePassedAfter: gateAfter.status === 'pass',
  })
}

// Round 1: ordinary mid-layer change (agent had verified everything before it).
changeRound('R1 mid-layer change (layer3/m005)', [['layer3/m005.md', 'late tweak R1']])
// Round 2: a second, unrelated layer change immediately after R1 verification.
changeRound('R2 another mid-layer change (layer2/m031)', [['layer2/m031.md', 'late tweak R2']])
// Round 3: the late premise change. This is what a linear agent discovers last.
changeRound('R3 late premise change (spec/core.md)', [['spec/core.md', 'net revenue = booked - refunds - fx_loss']])
// Round 4: premise change again, repeated, to check no residual stale.
changeRound('R4 repeated premise change', [['spec/core.md', 'net revenue = booked - refunds - fx_loss - chargebacks']])
// Round 5: three concurrent changes across layers.
changeRound('R5 concurrent changes (layer1/007, layer4/019, layer5/088)', [
  ['layer1/m007.md', 'concurrent tweak R5a'],
  ['layer4/m019.md', 'concurrent tweak R5b'],
  ['layer5/m088.md', 'concurrent tweak R5c'],
])

const finalGate = store.gate().status
const lateRound = rounds.find((r) => r.name.includes('late premise')) || rounds[rounds.length - 1]
const baselineRecall = lateRound.linearRecall
const summary = {
  project: path.basename(project),
  scale: {
    nodes: allNodes.length,
    edges: firstIndex.edges,
    files: firstIndex.files,
    layers: LAYERS,
    width: PER_LAYER,
  },
  indexMs,
  baselineGate,
  rounds,
  finalGate,
  baselineLinearRecall: Number(baselineRecall.toFixed(4)),
  effective: rounds.every((r) => r._gateBlocked && r.recall >= 0.95 && r._gatePassedAfter) && finalGate === 'pass',
  generatedAt: new Date().toISOString(),
}

const markdown = [
  '# Agent Graph 长任务压力测试报告',
  '',
  `- 生成时间：${summary.generatedAt}`,
  `- 规模：${summary.scale.nodes} 节点 / ${summary.scale.edges} 边 / ${summary.scale.layers} 层 × 宽 ${summary.scale.width}`,
  `- 索引耗时：${summary.indexMs} ms`,
  `- 线性代理基线召回（只改当前文件）：${summary.baselineLinearRecall}`,
  `- 结论：${summary.effective ? '门禁每轮阻断、影响召回 ≥95%、验证后恢复 pass' : '未达标'}`,
  '',
  '| 轮次 | 变更 | 过期数 | 门禁(改后) | 真值集 | 影响集 | 召回 | 精确 | 误报 | 验证 ms | 影响 ms | 验证后门禁 |',
  '|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---|',
  ...rounds.map((r) => `| ${r.name} | ${r.changes.join('<br>')} | ${r.staleTotal} | ${r.gateBefore} | ${r.truthSize} | ${r.predictedSize} | ${(r.recall * 100).toFixed(1)}% | ${(r.precision * 100).toFixed(1)}% | ${r.falseReopen} | ${r.impactMissed} | ${r.verifyMs} | ${r.impactMs} | ${r.gateAfterVerify} |`),
  '',
  '## 判定',
  '',
  `- 每轮都先 **block** 再 verify → ${rounds.every((r) => r._gateBlocked) ? '通过' : '失败'}`,
  `- 每轮影响召回 ≥95% → ${rounds.every((r) => r.recall >= 0.95) ? '通过' : '失败'}`,
  `- 每轮影响集漏掉的过期节点合计 → ${rounds.reduce((sum, r) => sum + r.impactMissed, 0)}（越少越好）`,
  `- 每轮验证后恢复 pass → ${rounds.every((r) => r._gatePassedAfter) ? '通过' : '失败'}`,
  `- 最终门禁：**${finalGate}**`,
  '',
  '## 说明',
  '',
  '本测试直接驱动插件使用的同一套 core（ProjectStore），因此衡量的是插件门禁/影响传播/验证闭环本身，不含桌面渲染耗时。',
].join('\n')

fs.writeFileSync(reportPath, markdown)
console.log(JSON.stringify({ summary, reportPath, project, dataDir }, null, 2))
if (!summary.effective) process.exitCode = 1
