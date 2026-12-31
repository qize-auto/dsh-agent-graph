import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { createService } from '../../service.mjs'
import { digest } from '../../common.mjs'

const input = fs.readFileSync(process.argv[2])
assert.equal(digest(input), 'ebffa504bd705ea78640d31c605b0c8cb05bbb6853c7cc5536e38eef88cda0ec')
const cases = JSON.parse(input)
assert.equal(cases.rows.length, 142)
const file = (i) => 'src/m' + i + '.ts'
const name = (depth, cut, alias) => [depth, cut, Number(alias)].join('-')
const emit = (data) => console.log(JSON.stringify(data))
const tasks = cases.rows.flatMap(([depth, cut]) => [false, true].map((alias) => ({ depth, cut, alias })))
emit({
  baseline: cases.engine,
  input: digest(input),
  evaluator: digest(fs.readFileSync(new URL(import.meta.url))),
  tasks: digest(tasks),
  cases: tasks.length,
  old_false_pass: cases.rows.filter((row) => row[8] === 'pass' && row[6] > 0).length,
  old_missing: cases.rows.reduce((n, r) => n + r[6], 0),
})
let passed = 0
for (const { depth, cut, alias } of tasks) {
  const key = name(depth, cut, alias)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'z-pair-'))
  const root = path.join(dir, 'app'),
    state = path.join(dir, 'db')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  const write = (p, v) => fs.writeFileSync(path.join(root, p), v)
  write('tsconfig.json', '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}')
  write('src/N.ts', 'export const unrelated=1')
  for (let i = 0; i <= depth; i++)
    write(
      file(i),
      i ? "import '" + (alias && i === cut ? '@/' : './') + 'm' + (i - 1) + "'" : 'export const value=0'
    )
  const api = createService({ root, state, identity: 'fixture' })
  try {
    let seq = 0
    const { project_id } = await api.call('open', { mode: 'enroll', op_id: 'open' })
    const task = await api.call('task', {
      project_id,
      action: 'create',
      op_id: 'task',
      goal: 'change source',
      criteria: ['counterexample'],
      paths: [file(0)],
    })
    const task_id = task.task_id
    const gate = () => api.call('gate', { task_id })
    const act = async (tool, fields) => {
      const { basis_id, task: version } = await gate()
      return api.call(tool, {
        ...fields,
        task_id,
        project_id,
        basis: basis_id,
        op_id: 'op-' + ++seq,
        task_rev: version.task_rev,
        lease_epoch: version.lease_epoch,
      })
    }
    const confirm = (paths) =>
      act('evidence', {
        action: 'pass',
        paths,
        detail: 'fixture checks',
        method: 'fixture',
        details: Object.fromEntries(paths.map((p) => [p, 'checked ' + p])),
      })
    const predicted = await api.call('impact', { paths: [file(0)] })
    const truth = Array.from({ length: depth + 1 }, (_, i) => file(i))
    assert.deepEqual(
      predicted.downstream.map((x) => x.path),
      truth.slice(1)
    )
    write(file(0), 'export const value=1')
    await act('changes', { action: 'record', reason: 'test' })
    await act('evidence', {
      action: 'pass',
      paths: ['@task'],
      requirement: 'counterexample',
      detail: 'fixture expectation',
    })
    await confirm(truth.slice(0, cut))
    const partial = await gate()
    assert.equal(partial.status, 'block')
    assert.deepEqual(partial.required.map((x) => x.object).sort(), truth.slice(cut).sort())
    assert.ok(!partial.required.some((x) => x.object === 'src/N.ts'))
    await confirm(truth.slice(cut))
    const final = await gate()
    assert.equal(final.status, 'pass')
    assert.equal((await act('task', { action: 'complete' })).status, 'done')
    emit({
      key,
      depth,
      cut,
      alias,
      found: predicted.downstream.length,
      remaining: partial.required.length,
      prefix: partial.status,
      final: final.status,
    })
    passed++
  } catch (e) {
    emit({ key, failed: true, reason: e.message.slice(0, 250) })
  } finally {
    api.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
emit({ passed, total: tasks.length })
assert.equal(passed, tasks.length)
