import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createService } from '../zhibian/service.mjs'
import { pythonExecutable } from '../zhibian/runtime.mjs'
import { excludedPath } from '../zhibian/snapshot.mjs'
import { sensitiveText } from '../zhibian/common.mjs'
import { probes } from './fault.mjs'

const revision = 'c56cbc54f784b9d5aa577e3285ae272204be6945'

// CI invokes the runner from a separate reference checkout. For a normal local
// clone, extract that same commit without switching branches or editing the index.
function reference(dir) {
  const cwd = fs.realpathSync.native(process.cwd())
  if (cwd !== fs.realpathSync.native(path.join(import.meta.dirname, '..'))) return cwd
  const root = path.join(dir, 'reference')
  fs.mkdirSync(root)
  const archive = path.join(dir, 'source.tar')
  execFileSync('git', ['archive', '--format=tar', '-o', archive, revision], { cwd, windowsHide: true })
  execFileSync('tar', ['-xf', archive, '-C', root], { windowsHide: true })
  const lock = 'zhibian/package-lock.json'
  assert.ok(fs.readFileSync(path.join(cwd, lock)).equals(fs.readFileSync(path.join(root, lock))),
    'Dependencies have changed. Use a separate reference checkout as described in benchmarks/README.md.')
  fs.cpSync(path.join(cwd, 'zhibian/node_modules'), path.join(root, 'zhibian/node_modules'), { recursive: true })
  return root
}
const bytes = obj => Buffer.byteLength(JSON.stringify(obj))

function collect(base, dirs, extension, privateRun) {
  const files = new Map()
  function visit(rel) {
    const name = path.join(base, rel)
    if (excludedPath(rel) || fs.lstatSync(name).isSymbolicLink()) return
    if (fs.statSync(name).isDirectory()) {
      for (const child of fs.readdirSync(name).sort()) visit(path.posix.join(rel, child))
    } else if (rel.endsWith(extension) && fs.statSync(name).isFile()) {
      const text = fs.readFileSync(name, 'utf8')
      if (!privateRun || !sensitiveText(text, rel)) files.set(rel, text)
    }
  }
  for (const dir of dirs) visit(dir)
  return files
}

function observe(tests, dir, repo) {
  const result = spawnSync(process.execPath, [
    '--import', new URL('./observe.mjs', import.meta.url).href, '--test', '--test-reporter=tap', ...tests,
  ], { cwd: repo, env: { ...process.env, ZHIBIAN_TRACE_DIR: dir }, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw Error(result.error || result.stdout + result.stderr)
  assert.match(result.stdout, /^# skipped 0\s*$/m)
  const passed = Number(result.stdout.match(/^# pass (\d+)/m)?.[1])
  assert.ok(passed >= tests.length)
  const edges = new Map()
  for (const test of tests) {
    const trace = fs.readFileSync(path.join(dir, path.basename(test) + '.txt'), 'utf8').trim().split('\n')
    assert.equal(trace.shift(), '@entry')
    edges.set(test, trace.map(name => 'zhibian/' + name))
  }
  return { edges, passed }
}

// The main-thread baseline deliberately excludes subprocesses. Check the
// selected CLI callers independently without changing that baseline.
function checkCliLaunches(repo, dir, selected) {
  const trace = path.join(dir, 'cli-starts.txt')
  assert.ok(selected.length, 'No CLI callers selected')
  const output = execFileSync(process.execPath, ['--test', '--test-reporter=tap', ...selected], {
    cwd: repo, encoding: 'utf8', windowsHide: true,
    env: {
      ...process.env,
      NODE_OPTIONS: '--import=' + new URL('./observe.mjs', import.meta.url).href,
      ZHIBIAN_CLI_TRACE: trace,
      ZHIBIAN_CLI_ENTRY: path.join(repo, 'zhibian', 'cli.mjs'),
    },
  })
  assert.match(output, /^# skipped 0\s*$/m)
  const passed = Number(output.match(/^# pass (\d+)/m)?.[1])
  assert.ok(passed >= selected.length)
  const callers = [...new Set(fs.readFileSync(trace, 'utf8').trim().split('\n'))].sort()
  assert.deepEqual(callers, selected.map(file => path.basename(file)).sort())
  return { callers, passed }
}

function pythonImports(files) {
  const json = execFileSync(pythonExecutable(), ['-I', path.join(import.meta.dirname, 'imports.py')], {
    input: JSON.stringify(Object.fromEntries(files)), encoding: 'utf8', windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return new Map(Object.entries(JSON.parse(json)))
}

function reach(edges, start) {
  const visited = new Set([start])
  for (const file of visited) for (const next of edges.get(file) || []) visited.add(next)
  return visited
}

export function score(reference, candidates) {
  const hits = candidates.filter(file => reference.includes(file)).length
  return { hits, missed: reference.length - hits, extra: candidates.length - hits }
}

function add(total, row) {
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'number') total[key] = (total[key] || 0) + value
    else add(total[key] ??= {}, value)
  }
}

function probeFaults(selections, repo) {
  return probes.map(probe => {
    const test = 'zhibian/test/' + probe.test
    const args = ['--test', '--test-reporter=tap', '--test-name-pattern=' + probe.pattern, test]
    const clean = execFileSync(process.execPath, args, { cwd: repo, encoding: 'utf8', windowsHide: true })
    assert.match(clean, /^# pass 1\s*$/m)
    // Propagate the loader to CLI subprocesses as well as the test itself.
    const fault = spawnSync(process.execPath, args, {
      cwd: repo, encoding: 'utf8', windowsHide: true,
      env: {
        ...process.env, ZHIBIAN_PROBE: probe.module,
        NODE_OPTIONS: '--import=' + new URL('./fault.mjs', import.meta.url).href,
      },
    })
    assert.equal(fault.status, 1)
    assert.match(fault.stdout, /^# fail 1\s*$/m)
    for (const marker of ['not ok 1 - ' + probe.pattern, probe.assertion, probe.marker])
      assert.ok(fault.stdout.includes(marker), 'Unexpected failure in ' + probe.test)
    const selected = Object.entries(selections['zhibian/' + probe.module])
      .filter(([, files]) => files.includes(test)).map(([method]) => method)
    return { module: probe.module, test: probe.test, clean: 'pass', injected: 'assertion failed', selected }
  })
}

async function measure(dir, privateRoot) {
  const repo = privateRoot ? null : reference(dir)
  const files = privateRoot
    ? collect(privateRoot, ['src', 'tests'], '.py', true)
    : collect(repo, ['zhibian'], '.mjs', false)
  const names = [...files.keys()]
  const modules = names.filter(file => privateRoot
    ? file.startsWith('src/') && !file.endsWith('/__init__.py')
    : /^zhibian\/[^/]+\.mjs$/.test(file))
  const tests = names.filter(file => privateRoot
    ? /^tests\/(.*\/)?(test_[^/]+|[^/]+_test)\.py$/.test(file)
    : /^zhibian\/test\/[^/]+\.test\.mjs$/.test(file))
  assert.ok(modules.length && tests.length, 'No module/test pairs')
  const { edges, passed } = privateRoot ? { edges: pythonImports(files) } : observe(tests, dir, repo)
  const references = tests.map(test => reach(edges, test))
  const textEdges = new Map()
  for (const [file, content] of files) {
    textEdges.set(file, names.filter(other => {
      const term = path.posix.basename(other, privateRoot ? '.py' : '')
      return file !== other && content.includes(term)
    }))
  }
  // A narrower search follows plausible import spellings, still including comments and strings.
  const bounded = new Map()
  for (const [file, content] of files) {
    const terms = privateRoot
      ? new Set(content.split('\n').filter(line => /^\s*(from|import)\s/.test(line))
          .flatMap(line => line.match(/[a-zA-Z_]\w*/g) || []))
      : new Set([...content.matchAll(/['"](\.\.?\/[^'"\n]+\.mjs)['"]/g)].map(m => path.posix.basename(m[1])))
    bounded.set(file, textEdges.get(file).filter(name => terms.has(path.posix.basename(name, privateRoot ? '.py' : ''))))
  }
  const recursive = tests.map(test => reach(textEdges, test))
  const boundedRecursive = tests.map(test => reach(bounded, test))
  const root = path.join(dir, 'source')
  for (const [file, text] of files) {
    const dest = path.join(root, file)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, text)
  }

  const api = createService({ root, state: path.join(dir, 'state'), mode: 'inspect' })
  const totals = {}, rows = {}, selections = {}
  try {
    await api.call('open', { mode: 'inspect' })
    for (const file of modules) {
      const params = { paths: [file], focus: true, limit: 500 }
      const full = await api.call('impact', params)
      const compact = await api.call('impact', { ...params, compact: true })
      for (const response of [full, compact]) {
        assert.equal(response.incomplete, false)
        for (const page of Object.values(response.pages)) assert.equal(page.remaining, 0)
      }
      assert.equal(full.page.remaining, 0)
      assert.equal(full.snapshot_id, compact.snapshot_id)
      assert.deepEqual(full.tests, compact.tests)
      assert.deepEqual(full.focused, compact.focused)
      const reference = tests.filter((_, i) => references[i].has(file))
      const literal = tests.filter(test => textEdges.get(test).includes(file))
      const stem = path.posix.parse(file).name
      const methods = {
        literal,
        byName: tests.filter(test => literal.includes(test) ||
          [stem + '.test.mjs', 'test_' + stem + '.py', stem + '_test.py'].includes(path.posix.basename(test))),
        recursive: tests.filter((_, i) => recursive[i].has(file)),
        bounded: tests.filter((_, i) => boundedRecursive[i].has(file)),
        impact: tests.filter(test => full.tests.includes(test)),
      }
      methods.combined = [...new Set([...methods.impact, ...literal])]
      const row = {
        reference: reference.length,
        ...Object.fromEntries(Object.entries(methods).map(([key, list]) => [key, score(reference, list)])),
        downstream: full.downstream.length, focused: full.focused.length,
        fullBytes: bytes(full), compactBytes: bytes(compact),
        smaller: Number(bytes(compact) < bytes(full)),
      }
      add(totals, row)
      if (!privateRoot) {
        rows[file] = row
        selections[file] = { reference, ...methods }
      }
    }
  } finally {
    api.close()
  }
  const summary = { files: files.size, modules: modules.length, tests: tests.length, totals }
  if (privateRoot) return summary
  const sha256 = createHash('sha256').update(JSON.stringify([...files])).digest('hex')
  const cliReplay = checkCliLaunches(repo, dir, selections['zhibian/cli.mjs'].impact)
  return { ...summary, sha256, passed, probes: probeFaults(selections, repo), cliReplay, rows, selections }
}

async function run() {
  const [flag, target, ...extra] = process.argv.slice(2)
  const privateRun = flag === '--python'
  assert.ok(!extra.length && (privateRun ? target : !target && [undefined, '--check', '--details'].includes(flag)))
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'zb-review-')))
  try {
    const { selections, ...data } = await measure(dir, privateRun ? fs.realpathSync.native(target) : null)
    if (flag === '--check') {
      const expected = JSON.parse(fs.readFileSync(new URL('./results.json', import.meta.url)))
      assert.equal(data.probes.length, 4)
      for (const probe of data.probes)
        assert.ok(probe.selected.includes('impact'), 'Impact alone missed ' + probe.test + ' for ' + probe.module)
      assert.deepEqual(data, expected)
      console.log('Impact alone selected all four regression tests.')
      console.log('Verified CLI launches by test file.', data.cliReplay)
      console.log('Public benchmark reproduced.', data.totals)
    } else {
      console.log(JSON.stringify(flag === '--details' ? { ...data, selections } : data, null, 2))
    }
  } catch (err) {
    if (!privateRun) throw err
    console.error('Private measurement failed. Check Python, input layout and pagination limits.')
    process.exitCode = 1
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
if (import.meta.main) await run()
