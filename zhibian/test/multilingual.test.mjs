import test from 'node:test'
import assert from 'node:assert/strict'
import { sandbox } from './sandbox.mjs'

test('mixed Go, Rust, Java, C++, Ruby and C# retain language-specific scope, skip comments and expose uncertainty', async (t) => {
  const { client } = sandbox(t, {
    'tools/go.mod': 'module example.local/team\n\ngo 1.24\n',
    'tools/price/value.go': 'package price\nfunc Total() int {return 1}',
    'tools/price/value_test.go': 'package price\nfunc TestTotal() {}',
    'tools/app/main.go': 'package main\nimport price "example.local/team/price"\nfunc main(){ price.Total() }',
    'tools/app/ignored.go': 'package main\n// import "example.local/team/price"\n',
    'rs/src/lib.rs': 'mod math;\npub fn value() -> i32 { math::price() }',
    'rs/src/math.rs': 'pub fn price() -> i32 { 42 }',
    'j/src/pkg/Billing.java': 'package pkg; public class Billing { public static int quote(){return 1;} }',
    'j/src/cli/Run.java': 'package cli; import pkg.Billing; public class Run { int x = Billing.quote(); }',
    'cpp/include/api.hpp': 'int price();',
    'cpp/app.cpp': '#include "include/api.hpp"\nint main(){return price();}',
    'cpp/decoy.cpp': '// #include "include/api.hpp"\nint idle(){return 1;}',
    'rb/service.rb': "require_relative 'price'\nclass Service; end",
    'rb/price.rb': 'class Price; end',
    'csharp/Fee.cs': 'namespace Sales { public class Fee {} }',
    'csharp/Report.cs': 'using Sales; class Report { public Fee fee; }',
    'legacy/app.zzz': 'unrecognized data',
    'ios/Kit.swift': 'import Foundation\nstruct Tax {}',
  })
  const a = client()
  const check = async (file, expected) => {
    const q = await a.request('impact', { paths: [file] })
    assert.ok(
      q.downstream.some((x) => x.path === expected && x.hard),
      file + ' ' + JSON.stringify(q)
    )
    return q.downstream
  }
  const go = await check('tools/price/value.go', 'tools/app/main.go')
  assert.ok(!go.some((x) => x.path === 'tools/app/ignored.go'))
  assert.ok(
    !(await a.request('impact', { paths: ['tools/price/value_test.go'] })).downstream.some(
      (x) => x.path === 'tools/app/main.go'
    )
  )
  await check('rs/src/math.rs', 'rs/src/lib.rs')
  await check('j/src/pkg/Billing.java', 'j/src/cli/Run.java')
  const cpp = await check('cpp/include/api.hpp', 'cpp/app.cpp')
  assert.ok(!cpp.some((x) => x.path === 'cpp/decoy.cpp'))
  await check('rb/price.rb', 'rb/service.rb')
  const cs = await a.request('impact', { paths: ['csharp/Fee.cs'] })
  assert.ok(cs.downstream.some((x) => x.path === 'csharp/Report.cs' && !x.hard))
  assert.ok(cs.coverage.some((x) => x.kind === 'unsupported_language' && x.path === 'ios/Kit.swift'))
  const symbols = await a.request('read', { section: 'symbols' })
  for (const name of ['Total', 'Billing', 'value', 'Report', 'Price'])
    assert.ok(
      symbols.items.some((x) => x.name === name),
      name
    )
})
test('Vue and Svelte scripts share TS binding rules, template content does not invent imports', async (t) => {
  const { client } = sandbox(t, {
    'data.ts': 'export const rows=[]',
    'panel.vue':
      "<template>import './fake'</template>\n<script setup lang='ts'>\nimport {rows} from './data'\n</script>",
    'app.svelte': "<script>import {rows} from './data'</script>\n<p>{rows.length}</p>",
    'fake.ts': 'export const fake=true',
  })
  const a = client()
  const q = await a.request('impact', { paths: ['data.ts'] })
  assert.deepEqual(
    q.downstream
      .filter((x) => x.hard)
      .map((x) => x.path)
      .sort(),
    ['app.svelte', 'panel.vue']
  )
  assert.equal(q.downstream.find((x) => x.path === 'panel.vue').causes[0].line, 3)
  assert.ok(!(await a.request('impact', { paths: ['fake.ts'] })).downstream.some((x) => x.hard))
})
