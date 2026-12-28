import test from 'node:test'
import assert from 'node:assert/strict'
import { analyze, impact, changes, locate } from '../analysis.mjs'
import { digest } from '../common.mjs'

function graph(src) {
  const files = Object.entries(src).map(([rel, content]) => ({
    rel,
    hash: digest(content),
    content,
    size: Buffer.byteLength(content),
    scope: 'text',
  }))
  return analyze({ files, gaps: [], snapshot_id: digest(src) }, {})
}
test('all positions in six depths: path aliases cannot hide consumers', () => {
  for (const depth of [3, 4, 5, 10, 20, 100])
    for (let cut = 1; cut <= depth; cut++)
      for (const alias of [false, true]) {
        const input = {
          'src/m0.ts': 'export const n=0',
          'extra.ts': 'export const unrelated=1',
          'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
        }
        for (let i = 1; i <= depth; ++i)
          input['src/m' + i + '.ts'] = 'import "' + (alias && cut === i ? '@/' : './') + 'm' + (i - 1) + '"'
        const a = impact(graph(input), ['src/m0.ts'])
        const hard = a.downstream.filter((x) => x.hard)
        assert.equal(hard.length, depth, 'depth ' + depth + ' at ' + cut)
        assert.equal(hard.at(-1).distance, depth)
        assert.equal(hard.at(-1).path, 'src/m' + depth + '.ts')
      }
})
test('old and new resolution, conditional exports, no invented imports', () => {
  const input = {
    'lib/package.json': JSON.stringify({
      name: '@s/kit',
      exports: { '.': { import: './a.mjs', require: './b.cjs' } },
    }),
    'lib/a.mjs': 'export const n=1',
    'lib/b.cjs': 'exports.n=0',
    'lib/new.mjs': 'export const n=3',
    'app.mjs': "import {n} from '@s/kit'",
    'cli.cjs': "const kit=require('@s/kit')",
    'end.ts': "import './app.mjs'",
    'demo.ts': 'const text = "import \'./lib/a.mjs\'"',
  }
  const a = graph(input)
  assert.deepEqual(
    impact(a, ['lib/a.mjs'])
      .downstream.filter((q) => q.hard)
      .map((q) => q.path),
    ['app.mjs', 'end.ts']
  )
  const b = graph({ ...input, 'lib/package.json': input['lib/package.json'].replace('a.mjs', 'new.mjs') })
  assert.ok(changes(a, b).affected.some((r) => r.path === 'end.ts'))
  assert.equal(
    locate(b, 'n').some((x) => x.path === 'lib/new.mjs'),
    true
  )
})
test('deleted provider and missing symbol remain explicit, graph changes never invent transitive paths', () => {
  const base = { 'a.ts': 'export const x=0', 'b.ts': "import { x } from './a.js'", 'c.ts': "import './b'" }
  const a = graph(base),
    b = graph({ ...base, 'a.ts': 'export const m=1' })
  assert.ok(b.gaps.some((x) => x.path === 'b.ts' && x.kind === 'missing_export'))
  const c = graph({ 'b.ts': base['b.ts'], 'c.ts': base['c.ts'] })
  assert.ok(c.gaps.some((x) => x.path === 'b.ts' && x.kind === 'unresolved'))
  assert.ok(changes(a, c).affected.some((x) => x.path === 'c.ts'))
})
test('diamond, cycle, shared input, distinct roots and unrelated object', () => {
  const a = graph({
    'a.ts': "import './d'",
    'b.ts': "import './a'",
    'c.ts': "import './a'; import './x'",
    'd.ts': "import './b'; import './c'",
    'x.ts': '',
    'other.ts': '',
  })
  const q = impact(a, ['a.ts', 'x.ts'])
  assert.deepEqual(q.downstream.find((x) => x.path === 'd.ts').roots.sort(), ['a.ts', 'x.ts'])
  assert.ok(!q.downstream.some((x) => x.path === 'other.ts'))
})
test('Python syntax, package-relative imports, fixture order, missing targets', () => {
  const a = graph({
    'app/__init__.py': '',
    'app/impl.py': 'def compute():\n    return 1\n',
    'app/api.py': 'from .impl import compute\n',
    'app/str.py': '"""\nfrom .impl import compute\n"""',
    'tests/conftest.py':
      'import pytest\nfrom app.impl import compute\n@pytest.fixture\ndef top(mid):return mid\n@pytest.fixture\ndef mid(low):return low\n@pytest.fixture\ndef low():return compute()',
    'tests/test_api.py': 'def test_value(top):assert top==1',
  })
  const paths = impact(a, ['app/impl.py'])
    .downstream.filter((x) => x.hard)
    .map((x) => x.path)
  assert.ok(paths.includes('app/api.py'))
  assert.ok(paths.includes('tests/test_api.py'))
  assert.ok(!paths.includes('app/str.py'))
})
