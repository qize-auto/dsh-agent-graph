import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'

test('provider scope chooses active custom export conditions and package self-reference when nested tools share names', async (t) => {
  const data = {
    'package.json': JSON.stringify({
      name: 'framework',
      exports: { '.': { 'author:source': './src/entry.ts', import: './index.js' } },
    }),
    'src/entry.ts': 'export const v=1',
    'index.js': 'export const v=2',
    'tsconfig.json': JSON.stringify({ compilerOptions: { customConditions: ['author:source'] } }),
    'docs/package.json': JSON.stringify({ name: 'framework' }),
    'main.ts': "import {v} from 'framework'",
    'demo.js': "import {v} from 'framework'",
    'docs/script.js': "import 'framework'",
  }
  const { client } = sandbox(t, data)
  const a = client()
  const impact = async (p) => a.request('impact', { paths: [p] })
  const src = await impact('src/entry.ts')
  assert.deepEqual(
    src.downstream.filter((x) => x.hard).map((x) => x.path),
    ['main.ts']
  )
  assert.deepEqual(
    (await impact('index.js')).downstream.filter((x) => x.hard).map((x) => x.path),
    ['demo.js']
  )
  assert.ok(src.coverage.some((x) => x.kind === 'ambiguous' && x.path === 'docs/script.js'))
})
test('type annotations, namespace exports and component default imports do not invent missing contracts', async (t) => {
  const { client } = sandbox(t, {
    'models.ts':
      'export namespace util { export const x=1 }\nexport type Format={token: FormatTokenDescriptor, size:number}',
    'consumer.ts': "import {util} from './models';import Widget from './ui.vue'",
    'ui.vue': '<script setup lang="ts">import {util} from "./models"</script>',
    'app.js': "import './consumer'; http.CancelToken = CancelToken;",
    'api.ts': "import './models';let token=process.env.AUTH_VALUE;",
  })
  const a = client()
  const result = await a.request('impact', { paths: ['models.ts'] })
  assert.ok(
    !result.coverage.some((x) => x.kind === 'missing_export' || x.kind === 'target_content_unavailable')
  )
  for (const p of ['models.ts', 'app.js', 'api.ts']) {
    const x = await a.request('read', { section: 'file', path: p })
    assert.ok(x.items.length)
  }
})
test('credential literal removes the body, known imported files still carry coverage and cannot silently hide a dependent', async (t) => {
  const secret = 'exampleXYZabc998877'
  const { client, state } = sandbox(t, {
    'key.ts': 'export const auth=1',
    'caller.ts': "import './key'\nconst password='" + secret + "'",
    'base.py': 'def run(): pass',
    'script.py': "from base import run\npassword='" + secret + "'\nrun()",
  })
  const a = client()
  await a.enroll()
  for (const [p, q] of [
    ['key.ts', 'caller.ts'],
    ['base.py', 'script.py'],
  ]) {
    const result = await a.request('impact', { paths: [p] })
    assert.ok(result.downstream.some((x) => x.path === q))
    assert.ok(result.coverage.some((x) => x.path === q && x.kind === 'restricted_source'))
    await assert.rejects(a.request('read', { section: 'file', path: q }), /OUT_OF_SCOPE/)
    assert.ok(!JSON.stringify(result).includes(secret))
  }
  await assert.rejects(a.create({ goal: 'alert password="' + secret + '"' }), /SENSITIVE_DATA/)
  a.close()
  assert.ok(!fs.readFileSync(path.join(state, 'zhibian.sqlite')).includes(secret))
})
test('missing package build outputs produce source hints with uncertainty and never an invented runtime edge', async (t) => {
  const { client } = sandbox(t, {
    'pkgs/lib/package.json': '{"name":"lib","exports":"./dist/production/index.js"}',
    'pkgs/lib/index.ts': 'export const enabled=1',
    'app.ts': "import {enabled} from 'lib'",
  })
  const result = await client().request('impact', { paths: ['pkgs/lib/index.ts'] })
  assert.ok(result.downstream.some((x) => x.path === 'app.ts' && !x.hard))
  assert.ok(result.coverage.some((x) => x.path === 'app.ts' && x.kind === 'unresolved'))
})
