import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture } from './fixture.mjs'

function targets(store, from) {
  return store.graph.edges.filter(e => e.from === from && e.provenance === 'static').map(e => e.to).sort()
}

test('Python resolves nested relative packages across multiple levels', (t) => {
  const { store } = fixture(t, {
    'app/providers/client.py': 'from ..core.models import Bar\nfrom .sub.api import fetch',
    'app/core/models.py': 'class Bar: pass',
    'app/providers/sub/api.py': 'def fetch(): pass',
    'app/core.models.py': '# unrelated literal dot',
    'app/core/models.js': '// unrelated language',
  })
  assert.deepEqual(targets(store, 'app/providers/client.py'), ['app/core/models.py', 'app/providers/sub/api.py'])
})

test('Python from-dot import finds a sibling, including in __init__', (t) => {
  const { store } = fixture(t, {
    'pkg/__init__.py': 'from . import view as page',
    'pkg/view.py': 'from . import helper',
    'pkg/helper.py': 'value = True',
    'helper.py': '# outside the package',
  })
  assert.ok(targets(store, 'pkg/__init__.py').includes('pkg/view.py'))
  assert.ok(targets(store, 'pkg/view.py').includes('pkg/helper.py'))
  assert.ok(!targets(store, 'pkg/view.py').includes('helper.py'))
})

test('absolute from-package imports resolve submodules even for an empty initializer', (t) => {
  const { store } = fixture(t, {
    'pkg/__init__.py': '',
    'pkg/sub.py': 'value = True',
    'main.py': 'from pkg import sub as alias',
  })
  assert.deepEqual(targets(store, 'main.py'), ['pkg/__init__.py', 'pkg/sub.py'])
})

test('multiline named imports, type imports and re-exports remain static', (t) => {
  const { store } = fixture(t, {
    'models.ts': 'export type Item = number',
    'lib.ts': 'export const v = 1',
    'index.ts': "export {\n v,\n} from './lib'",
    'panel.tsx': "import type {\n Item,\n} from './models'\nimport {\n v as n,\n} from './index'",
  })
  assert.deepEqual(targets(store, 'panel.tsx'), ['index.ts', 'lib.ts', 'models.ts'])
  assert.deepEqual(targets(store, 'index.ts'), ['lib.ts'])
})

test('commented imports and foreign-language lookalikes cannot become static dependencies', (t) => {
  const { store } = fixture(t, {
    'a.ts': "// import fake from './fake'\n/* import './b' */\nimport './c'",
    'fake.ts': 'export default 0',
    'b.ts': 'export default 1',
    'c.py': 'value = 3',
  })
  assert.deepEqual(targets(store, 'a.ts'), [])
})

test('an import beyond the hint scan window is still indexed', (t) => {
  const { store } = fixture(t, {
    'view.ts': '// ' + 'x'.repeat(140000) + "\nimport './model'",
    'model.ts': 'export const data = 1',
  })
  assert.deepEqual(targets(store, 'view.ts'), ['model.ts'])
})

test('changing a re-export moves the edge without a stale parse cache', (t) => {
  const { store, write } = fixture(t, {
    'a.ts': 'export const x = 1',
    'b.ts': 'export const x = 2',
    'index.ts': "export { x } from './a'",
    'view.ts': "import { x } from './index'",
  })
  assert.deepEqual(targets(store, 'view.ts'), ['a.ts', 'index.ts'])
  write('index.ts', "export { x } from './b'")
  store.reindex()
  assert.deepEqual(targets(store, 'view.ts'), ['b.ts', 'index.ts'])
  assert.equal(store.graph.nodes['view.ts'].state, 'stale')
})

test('test package markers do not imply test coverage of unrelated initializers', (t) => {
  const { store } = fixture(t, {
    'src/lib/__init__.py': 'value = 42',
    'tests/__init__.py': '',
    'tests/test_library.py': 'def test_value(): pass',
  })
  assert.equal(store.graph.edges.filter(e => e.type === 'verifies').length, 0)
})
