import test from 'node:test'
import assert from 'node:assert/strict'
import { analyze, impact } from '../analysis.mjs'
import { digest } from '../common.mjs'

const graph = (source) =>
  analyze({
    files: Object.entries(source).map(([rel, content]) => ({
      rel,
      content,
      size: Buffer.byteLength(content),
      hash: digest(content),
      scope: 'text',
    })),
    snapshot_id: digest(source),
    gaps: [],
  })
const hard = (g, path) =>
  impact(g, [path])
    .downstream.filter((x) => x.hard)
    .map((x) => x.path)
test('scope resolution picks exact path and most specific wildcard before generic alias', () => {
  const g = graph({
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        paths: { '@/*': ['fallback/*'], '@/special/*': ['precise/*'], '@/special/tag': ['tag'] },
      },
    }),
    'fallback/special/api.ts': 'export const v=0',
    'fallback/special/tag.ts': 'export const v=0',
    'precise/api.ts': 'export const v=1',
    'tag.ts': 'export const tag=1',
    'app.ts': "import '@/special/api';import '@/special/tag'",
  })
  assert.deepEqual(hard(g, 'precise/api.ts'), ['app.ts'])
  assert.deepEqual(hard(g, 'tag.ts'), ['app.ts'])
  assert.deepEqual(hard(g, 'fallback/special/api.ts'), [])
})
test('package imports are scoped, private conditions honored and bare specifier not captured by a root index', () => {
  const g = graph({
    'index.js': 'console.log(1)',
    'package.json': JSON.stringify({
      imports: { '#inner/*': { import: './src/*.mjs', require: './src/*.cjs' } },
    }),
    'src/a.mjs': 'export default 0',
    'src/a.cjs': 'module.exports=0',
    'lib/entry.mjs': "import '#inner/a'",
    'lib/test.cjs': "require('#inner/a')",
  })
  assert.deepEqual(hard(g, 'src/a.mjs'), ['lib/entry.mjs'])
  assert.deepEqual(hard(g, 'src/a.cjs'), ['lib/test.cjs'])
  assert.deepEqual(hard(g, 'index.js'), [])
})
test('no false positive from a locally shadowed require or comment; real default export mismatch is explicit', () => {
  const g = graph({
    'api.js': 'export const named=0',
    'fake.js': "function call(require){return require('./api.js')} // require('./api.js')",
    'client.js': "import inv from './api.js';inv()",
    'ok.js': "const x=require('./api.js')",
  })
  assert.deepEqual(hard(g, 'api.js').sort(), ['client.js', 'ok.js'])
  assert.ok(g.gaps.some((x) => x.kind === 'missing_export' && x.path === 'client.js'))
})
test('ambiguous runtime vs typescript shadow files and broken config do not produce a false clean graph', () => {
  const g = graph({
    'tsconfig.json': '{"compilerOptions":{"paths":{"/*":[false]}}}',
    'a.ts': 'export const price=50',
    'a.js': 'export const price=5',
    'b.ts': "import {price} from './a.js'",
  })
  assert.ok(g.gaps.some((x) => x.kind === 'bad_config'))
  assert.ok(g.gaps.some((x) => x.kind === 'runtime_type_collision'))
  assert.ok(impact(g, ['a.js']).downstream.some((x) => x.path === 'b.ts' && !x.hard))
})
test('symbol search crosses renamed re-exports without unrelated named imports contaminating the explanation', () => {
  const g = graph({
    'api.ts': 'export function price(){return 1}; export function stock(){return 5}',
    'barrel.ts': "export {price as quote,stock} from './api'",
    'active.ts': "import {quote as value} from './barrel'; export function get(){return value()}",
    'other.ts': "import {stock} from './barrel';stock()",
    'skipped.ts': "import {stock} from './api';stock()",
    'entry.ts': "import {get} from './active';get()",
  })
  const scoped = impact(g, ['api.ts'], { symbol: 'price' })
  assert.deepEqual(
    scoped.downstream.filter((x) => x.hard).map((x) => x.path),
    ['barrel.ts', 'active.ts', 'entry.ts']
  )
  assert.equal(scoped.downstream.at(-1).distance, 3)
  assert.ok(hard(g, 'api.ts').includes('other.ts'))
})

test('module entry sees package initializer; explicit references between regression tests stay advisory', () => {
  const g = graph({
    'src/kit/__init__.py': 'from .api import send',
    'src/kit/api.py': 'def send(): pass',
    'src/kit/helper.py': 'K=0',
    'tests/test_entry.py': 'from kit.helper import K\n# keep in sync with test_peer.py::test_A',
    'tests/test_peer.py': 'def test_A(): pass',
    'tests/test_fake.py': 's="""\nimport kit\n"""',
  })
  assert.ok(hard(g, 'src/kit/api.py').includes('tests/test_entry.py'))
  assert.ok(!hard(g, 'src/kit/api.py').includes('tests/test_fake.py'))
  assert.ok(
    impact(g, ['tests/test_peer.py']).downstream.some((x) => x.path === 'tests/test_entry.py' && !x.hard)
  )
})
test('relative directory imports resolve the main file through a normalized project root', () => {
  const g = graph({
    'package.json': '{"main":"lib/application.js"}',
    'lib/application.js': 'module.exports=1',
    'tests/unit/test.js': "require('../../')",
  })
  assert.deepEqual(hard(g, 'lib/application.js'), ['tests/unit/test.js'])
})
