import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

// Test the real adapter and in-process API. Stub only the Host's registry and
// schema builder. Nothing listens on a port and no DSH user data is accessed.
async function host(t, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-host-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const root = path.join(dir, 'repo')
  const shim = path.join(dir, 'node_modules/@deepseek-ai/schemastery')
  fs.mkdirSync(root)
  fs.mkdirSync(shim, { recursive: true })
  fs.writeFileSync(path.join(shim, 'package.json'), '{"type":"module","main":"index.js"}')
  fs.writeFileSync(path.join(shim, 'index.js'), 'const chain={default(){return this},description(){return this}}; export default new Proxy({},{get:()=>()=>chain})')
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
  await fs.promises.cp(path.resolve(import.meta.dirname, '../../lib'), path.join(dir, 'lib'), { recursive: true })
  const { apply } = await import(pathToFileURL(path.join(dir, 'lib/index.js')))
  const tools = new Map()
  let guard, handler
  const ctx = {
    tools: { register(item) { tools.set(item.name, item) }, guard(fn) { guard = fn } },
    on() {}, effect() {},
    get(key) { if (key === 'webServer') return { register(spec) { handler = spec.handler } } },
  }
  await apply(ctx, { dataDir: path.join(dir, 'records'), ...config })
  const agent = { session: { id: 'a', header: { cwd: root } } }
  const call = (name, args = {}) => tools.get('agent_graph_' + name).execute(args, { agent })
  async function api(route, body) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
    req.url = '/agent-graph-api/' + route
    req.method = body ? 'POST' : 'GET'
    let json
    await handler(req, { setHeader() {}, end(value) { json = JSON.parse(value) } })
    return json
  }
  const write = (rel, value) => fs.writeFileSync(path.join(root, rel), value)
  write('core.js', 'export const n = 1')
  write('note.md', 'manual record')
  return { call, api, write, guard, agent, tools }
}

test('status and overview use the same refreshed counts, guard catches external changes', async (t) => {
  const { call, api, write, guard, agent, tools } = await host(t)
  assert.equal(tools.size, 10)
  await call('status')
  write('core.js', 'changed')
  const now = await call('status')
  assert.equal(now.stale, 1)
  assert.equal(now.gate, 'block')
  assert.ok(guard({ name: 'present', agent }))
  assert.ok(guard({ name: 'update_goal', arguments: { action: 'complete' }, agent }))
  assert.equal(guard({ name: 'update_goal', arguments: { action: 'pause' }, agent }), undefined)
  write('note.md', 'changed')
  const view = await api('overview?sessionId=a')
  assert.equal(view.counts.stale, 2)
  assert.equal((await call('verify', { paths: ['core.js'] })).ok, false)
  assert.equal((await api('verify', { sessionId: 'a', paths: ['core.js'] })).ok, false)
  assert.equal(view.gate.counts.stale, 2)
  assert.equal((await api('verify', { sessionId: 'a', paths: ['core.js'], revision: now.revision })).ok, false)
  assert.equal((await call('verify', { paths: ['core.js', 'unknown.js'], revision: view.revision })).verified, 0)
  assert.equal((await call('verify', { paths: ['core.js', 'note.md'], revision: view.revision, detail: 'reviewed' })).verified, 2)
  assert.equal(guard({ name: 'present', agent }), undefined)
})

test('an unmapped session cannot act on the last project', async (t) => {
  const { call, api } = await host(t)
  const status = await call('status')
  const result = await api('verify', { sessionId: 'wrong', paths: ['core.js'], revision: status.revision })
  assert.equal(result.ok, false)
  assert.equal((await call('status')).verified, 0)
})

test('audit mode logs a block without denying submission', async (t) => {
  const { call, guard, agent, write } = await host(t, { gateMode: 'audit' })
  await call('status')
  write('core.js', 'changed')
  assert.equal(guard({ name: 'present', agent }), undefined)
  assert.equal((await call('gate')).status, 'block')
})

test('even a successful command does not certify unrelated stale artifacts', async (t) => {
  const { call, write } = await host(t)
  write('package.json', JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }))
  await call('status')
  write('note.md', 'needs a human review')
  await call('reindex')
  const run = await call('autoverify')
  assert.equal(run.ok, true, run.error)
  assert.equal(run.verified, 0)
  assert.equal((await call('gate')).status, 'block')
})
