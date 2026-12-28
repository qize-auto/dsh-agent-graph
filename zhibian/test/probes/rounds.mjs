import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { createService } from '../../service.mjs'
import { provision } from '../../authority.mjs'
import { digest, distinct } from '../../common.mjs'

const bytes = fs.readFileSync(process.argv[2])
assert.equal(digest(bytes), '89bf273d602b394d3869a83f50e198d432c864bc3f68797ec4dccb0b692eb1fb')
const { graph, rounds } = JSON.parse(bytes)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-'))
const root = path.join(dir, 'example'),
  state = path.join(dir, 'db')
const file = (x) => x + '.ts'
const code = (x) => x.split('.')[0]
const text = (x) =>
  graph.edges
    .filter(([, b]) => b === x)
    .map(([a]) => "import './" + a + "'")
    .join('\n')
const put = (x, n) => fs.writeFileSync(path.join(root, file(x)), text(x) + '\nexport const v=' + n)
fs.mkdirSync(root)
for (const name of graph.nodes) put(name, 0)
const { access, credentials } = provision(path.join(dir, 'keys'), {
  a: ['worker', 'coordinator'],
  b: ['reviewer'],
})
const get = (i) => createService({ root, state, access, credential: credentials[i].file })
const a = get(0),
  b = get(1)
const emit = (data) => console.log(JSON.stringify(data))
emit({
  input: digest(bytes),
  evaluator: digest(fs.readFileSync(new URL(import.meta.url))),
  scope: 'authorized synthetic fixture',
})
try {
  const { project_id } = await a.call('open', { mode: 'enroll', op_id: 'start' })
  const { task_id } = await a.call('task', {
    action: 'create',
    goal: 'unit compatibility',
    project_id,
    op_id: 'create',
    protected: [file('N')],
  })
  const view = () => a.call('gate', { task_id })
  let seq = 0
  async function step(tool, args, api = a) {
    const q = await api.call('resume', { task_id })
    return api.call(tool, {
      ...args,
      project_id,
      task_id,
      op_id: 'step-' + ++seq,
      basis: q.impact_state.basis_id,
      lease_epoch: q.versions.lease_epoch,
      task_rev: q.versions.task_rev,
    })
  }
  let previous = [],
    seen = new Set(),
    count = 0
  async function check(i) {
    const g = await view(),
      expect = rounds[i]
    const current = distinct(g.required.map((x) => code(x.object))).sort()
    const actual = {
      round: i,
      gate: g.status,
      open: current,
      added: current.filter((x) => !seen.has(x)),
      reopened: current.filter((x) => seen.has(x) && !previous.includes(x)),
      carried: current.filter((x) => previous.includes(x)),
      removed: previous.filter((x) => !current.includes(x)),
      other: [
        ...(g.in_flight.length ? ['job-units'] : []),
        ...(g.reviews.pending.length ? ['review-merge'] : []),
      ],
    }
    emit(actual)
    assert.deepEqual(current, [...expect.expected_open].sort())
    for (const k of ['added', 'reopened', 'carried', 'removed'])
      assert.deepEqual(actual[k], [...expect[k]].sort())
    assert.equal(actual.gate, expect.expected_gate)
    assert.deepEqual(actual.other, expect.non_file_blockers)
    assert.ok(!current.includes(graph.negative))
    for (const v of current) seen.add(v)
    previous = current
    count++
  }
  const change = async (x, n = 1) => {
    put(x, n)
    return step('changes', { action: 'record', reason: 'change ' + x })
  }
  function confirm(paths, options = {}) {
    return step('evidence', {
      action: 'pass',
      paths: paths.map(file),
      detail: 'verified on latest content',
      details: Object.fromEntries(paths.map((x) => [file(x), 'checked ' + x])),
      ...options,
    })
  }
  await check(0)
  await change('A')
  await check(1)
  await confirm(['A', 'C', 'D', 'E', 'F', 'P', 'Q'])
  await check(2)
  await change('B')
  await check(3)
  await confirm(['B', 'D', 'E', 'F', 'P', 'Q'])
  await check(4)
  await change('C')
  await check(5)
  await change('X')
  await check(6)
  const d = (await view()).required.find((x) => x.object === 'D.ts')
  await confirm(['D'], { cause_ids: d.remaining.filter((c) => c.root === 'C.ts').map((c) => c.id) })
  await check(7)
  const rest = (await view()).required.find((x) => x.object === 'D.ts')
  assert.ok(rest.remaining.some((c) => c.root === 'X.ts') && !rest.remaining.some((c) => c.root === 'C.ts'))
  await confirm(['C', 'D', 'E', 'F', 'X', 'Y', 'Z'])
  const rule = graph.required_assertion
  const job = await step('evidence', {
    action: 'start',
    paths: rule.subjects.map(file),
    requirement: rule.id,
    method: 'fixture',
    detail: 'compare units',
  })
  await check(8)
  const fail = await step('evidence', {
    action: 'finish',
    job_id: job.job_id,
    ticket: job.ticket,
    result: 'fail',
    detail: 'wrong units',
  })
  await check(9)
  await change('B', 2)
  await check(10)
  await confirm(['B', 'C', 'D', 'E', 'F', 'P', 'Q'])
  await confirm(rule.subjects, { method: 'fixture', requirement: rule.id, retests: [fail.evidence_id] })
  const review = await step('review', { action: 'request', reviewer: 'b', domain: 'engineering' })
  await check(11)
  await step(
    'review',
    {
      action: 'approve',
      review_id: review.review_id,
      review_basis: review.review_basis,
      detail: 'replayed compatible combination',
    },
    b
  )
  await check(12)
  assert.equal((await a.call('audit', { action: 'verify' })).valid, true)
  emit({ passed: count, expected: rounds.length })
} finally {
  a.close()
  b.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
