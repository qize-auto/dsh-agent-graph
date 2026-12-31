import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { score } from './review.mjs'

test('extra candidates and missed observations stay separate even with no observed loads', () => {
  assert.deepEqual(score(['a', 'b'], ['b', 'c', 'd']), { hits: 1, missed: 1, extra: 2 })
  assert.deepEqual(score([], ['a']), { hits: 0, missed: 0, extra: 1 })
})

function run(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-benchmark-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'src'))
  fs.mkdirSync(path.join(dir, 'tests'))
  fs.writeFileSync(path.join(dir, 'src', 'hidden_name.py'), source)
  fs.writeFileSync(path.join(dir, 'src', 'adapter.py'), 'from hidden_name import value')
  fs.writeFileSync(path.join(dir, 'tests', 'test_adapter.py'), 'import adapter')
  return spawnSync(process.execPath, ['benchmarks/review.mjs', '--python', dir], {
    encoding: 'utf8', windowsHide: true,
  })
}

test('the private run follows imports without executing code and returns aggregate numbers only', t => {
  const result = run(t, 'value = 1\nraise RuntimeError("must never execute")')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.doesNotMatch(result.stdout, /hidden_name|adapter|must never execute/)
  const data = JSON.parse(result.stdout)
  assert.deepEqual(Object.keys(data), ['files', 'modules', 'tests', 'totals'])
  assert.equal(data.totals.reference, 2)
  assert.equal(data.totals.literal.missed, 1)
  assert.equal(data.totals.impact.hits, 2)
  function numbers(obj) {
    for (const value of Object.values(obj)) {
      if (typeof value === 'object') numbers(value)
      else assert.ok(Number.isSafeInteger(value) && value >= 0)
    }
  }
  numbers(data)
})

test('parse failures never print private filenames or Python source', t => {
  const result = run(t, 'def confidential_fragment(')
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /Private measurement failed/)
  assert.doesNotMatch(result.stderr, /hidden_name|confidential_fragment|private-benchmark-/)
})
