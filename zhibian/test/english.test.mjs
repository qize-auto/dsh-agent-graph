import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tools } from '../protocol.mjs'
import { digest } from '../common.mjs'
import { sandbox } from './sandbox.mjs'

test('CLI help and both MCP discovery profiles provide English guidance', () => {
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
  const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8', windowsHide: true })
  assert.match(help, /--profile lite\|full/)
  assert.doesNotMatch(help, /\p{Script=Han}/u)
  for (const [profile, count] of [['lite', 11], ['full', 27]]) {
    const catalog = tools(profile)
    assert.equal(catalog.length, count)
    for (const tool of catalog) {
      assert.match(tool.description, /[a-z]{3}/i)
      assert.doesNotMatch(tool.description, /\p{Script=Han}/u)
    }
  }
})

test('English project guidance preserves user text and legacy citation IDs', async (t) => {
  const { client } = sandbox(t, { 'README.md': '# Example\n\nLook up orders by date (订单查询).', 'app.js': 'export const id = 1' })
  const api = client()
  const view = await api.request('open', { mode: 'inspect' })
  assert.equal(view.project.chapters.length, 13)
  assert.match(view.project.purpose, /订单查询/)
  for (const chapter of view.project.chapters) assert.doesNotMatch(chapter.topic, /\p{Script=Han}/u)
  const source = view.sources.find((s) => s.locator === 'README.md' && s.scope === 'Project documentation')
  assert.ok(source)
  assert.equal(source.id, 'src-' + digest(['README.md', source.version, '项目声明']).slice(0, 16))
  await assert.rejects(api.request('impact', { paths: ['missing.js'] }), /Unknown starting path/)
})
