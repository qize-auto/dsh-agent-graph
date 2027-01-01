import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url))
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '知变 MCP-'))
  const root = path.join(dir, 'old project'),
    state = path.join(dir, 'separate')
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, 'index.ts'), "import './handler'")
  fs.writeFileSync(path.join(root, 'handler.ts'), 'export function approve(){}')
  const args = ['--root', root, '--state', state]
  const clients = new Set()
  t.after(async () => {
    for (const c of clients) await c.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  async function connect(identity, mode = 'local') {
    const client = new Client({ name: 'handover-test', version: '1.0.0' })
    clients.add(client)
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, 'mcp', ...args, '--identity', identity, '--mode', mode],
      cwd: dir,
    })
    await client.connect(transport)
    async function invoke(name, input = {}) {
      const result = await client.callTool({ name: 'zhibian_' + name, arguments: input })
      const r = JSON.parse(result.content[0].text)
      assert.deepEqual(result.structuredContent, r)
      if (result.isError) throw Error(r.error.code)
      return r
    }
    return { client, invoke }
  }
  const run = (params, input) =>
    spawnSync(process.execPath, [cli, ...params, ...args], {
      input,
      encoding: 'utf8',
      cwd: dir,
      windowsHide: true,
    })
  return { state, run, connect }
}
test('CLI config, diagnostic and read-only startup with a Chinese path', (t) => {
  const { state, run } = fixture(t)
  let p = run(['config', '--mode', 'inspect'])
  assert.equal(p.status, 0, p.stderr)
  const cfg = JSON.parse(p.stdout).mcpServers.zhibian
  assert.equal(cfg.command, process.execPath)
  assert.ok(cfg.args.includes(cli))
  p = run(['inspect'])
  assert.equal(p.status, 0, p.stderr)
  assert.equal(JSON.parse(p.stdout).project.chapters.length, 13)
  p = run(['call', 'impact', '--stdin'], JSON.stringify({ paths: ['handler.ts'] }))
  assert.equal(p.status, 0, p.stderr)
  assert.equal(JSON.parse(p.stdout).downstream[0].path, 'index.ts')
  p = run(['call', 'open', '--stdin'], '{"mode":"enroll","op_id":"alpha","root":"C:/"}')
  assert.notEqual(p.status, 0)
  assert.equal(JSON.parse(p.stdout).error.code, 'INVALID_INPUT')
  assert.equal(fs.existsSync(state), false)
})
test('real MCP client disconnect → CLI → new process resume, acknowledge, inspect-only guard', async (t) => {
  const { connect, run } = fixture(t)
  const a = await connect('alice')
  const catalog = await a.client.listTools()
  const names = catalog.tools.map((x) => x.name)
  for (const name of ['open', 'read', 'resume', 'impact', 'evidence', 'handoff', 'gate', 'history', 'recover'])
    assert.ok(names.includes('zhibian_' + name))
  const { project_id } = await a.invoke('open', { mode: 'enroll', op_id: randomUUID() })
  const task = await a.invoke('task', {
    action: 'create',
    project_id,
    op_id: randomUUID(),
    goal: 'fix approval',
    criteria: ['dual review'],
  })
  const task_id = task.task_id
  const h = await a.invoke('handoff', {
    action: 'offer',
    project_id,
    op_id: randomUUID(),
    task_id,
    task_rev: task.task_rev,
    lease_epoch: task.lease_epoch,
    to: 'bob',
    next: 'review failure cases',
  })
  await a.client.close()
  const res = run(['call', 'resume', '--stdin'], JSON.stringify({ project_id, task_id }))
  assert.equal(res.status, 0, res.stderr)
  assert.equal(JSON.parse(res.stdout).work.next_action, 'review failure cases')
  const b = await connect('bob')
  const view = await b.invoke('resume', { project_id, task_id })
  const accept = {
    action: 'accept',
    project_id,
    op_id: randomUUID(),
    task_id,
    task_rev: h.task_rev,
    handoff_id: h.handoff_id,
    basis: view.impact_state.basis_id,
    ack: view.readiness.must_read,
  }
  const r = await b.invoke('handoff', accept)
  assert.ok(r.lease_epoch > task.lease_epoch)
  assert.equal((await b.invoke('handoff', accept)).replayed, true)
  const observer = await connect('eve', 'inspect')
  assert.equal((await observer.invoke('open')).registered, true)
  await assert.rejects(observer.invoke('open', { mode: 'enroll', op_id: randomUUID() }), /ACCESS_DENIED/)
  assert.equal((await observer.invoke('history', { lookup_op: accept.op_id })).total, 1)
})

test('large messages are reassembled with their exact digest, indentation and Unicode, and cannot cross actors', async (t) => {
  const { connect, run } = fixture(t)
  const meta = JSON.parse(run(['inspect']).stdout)
  const source = '    const long = "' + '全量😀'.repeat(150000) + '"'
  fs.writeFileSync(path.join(meta.root, 'long.ts'), source + '\n')
  const a = await connect('long-a')
  const start = await a.invoke('read', { section: 'file', path: 'long.ts', limit: 1 })
  assert.equal(start.segmented, true)
  assert.ok(start.next > 0)
  const b = await connect('long-b')
  await assert.rejects(
    b.invoke('read', { section: 'message', view: start.view, offset: start.next }),
    /UNKNOWN_MESSAGE|ACCESS_DENIED/
  )
  let text = start.chunk
  let offset = start.next
  while (offset !== null) {
    const next = await a.invoke('read', { section: 'message', view: start.view, offset })
    assert.equal(next.offset, offset)
    offset = next.next
    text += next.chunk
  }
  assert.equal(text.length, start.total)
  const { createHash } = await import('node:crypto')
  assert.equal(createHash('sha256').update(text).digest('hex'), start.sha256)
  assert.equal(JSON.parse(text).items[0].text, source)
})

test('clients can discover a handoff prompt and read the built-in protocol without touching the project', async (t) => {
  const { connect, state } = fixture(t)
  const { client } = await connect('fresh', 'inspect')
  const resources = await client.listResources()
  assert.ok(resources.resources.some((x) => x.uri === 'zhibian://guides/handoff'))
  const doc = await client.readResource({ uri: 'zhibian://guides/handoff' })
  assert.match(doc.contents[0].text, /lease_epoch/)
  const commands = await client.listPrompts()
  assert.ok(commands.prompts.some((x) => x.name === 'zhibian_resume_project'))
  const prompt = await client.getPrompt({ name: 'zhibian_resume_project' })
  assert.match(prompt.messages[0].content.text, /zhibian_open/)
  assert.equal(fs.existsSync(state), false)
})

test('mcp-auto dynamically binds to active client workspace via MCP roots/list instead of falling back to --default-root', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zb-mcp-roots-'))
  const neutralCwd = path.join(dir, 'neutral')
  const projA = path.join(dir, 'default-alpha')
  const projB = path.join(dir, 'dialog-beta')
  fs.mkdirSync(neutralCwd, { recursive: true })
  fs.mkdirSync(projA, { recursive: true })
  fs.mkdirSync(projB, { recursive: true })
  fs.writeFileSync(path.join(projA, 'a.ts'), 'export const fromA = 1\n')
  fs.writeFileSync(path.join(projB, 'b.ts'), 'export const fromB = 2\n')
  let activeRoots = [{ uri: pathToFileURL(projB).href, name: 'dialog-beta' }]
  const client = new Client(
    { name: 'roots-test', version: '1.0.0' },
    { capabilities: { roots: { listChanged: true } } }
  )
  client.setRequestHandler('roots/list', async () => ({ roots: activeRoots }))
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp-auto', '--identity', 'roots-agent', '--default-root', projA],
    cwd: neutralCwd,
  })
  t.after(async () => {
    await client.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await client.connect(transport)
  const callTool = async (name, args = {}) => {
    const res = await client.callTool({ name: 'zhibian_' + name, arguments: args })
    return JSON.parse(res.content[0].text)
  }
  const single = await callTool('open', { mode: 'inspect' })
  assert.equal(fs.realpathSync.native(single.root), fs.realpathSync.native(projB))
  assert.equal(single.inventory.total, 1)
  // mcp-auto defaults to lite profile (11 core tools) to minimize client context overhead
  const liteCatalog = await client.listTools()
  assert.equal(liteCatalog.tools.length, 11)
  assert.ok(liteCatalog.tools.some((x) => x.name === 'zhibian_impact'))
  assert.equal(
    liteCatalog.tools.some((x) => x.name === 'zhibian_seal'),
    false
  )
  // Switch to multi-root workspace and notify server -> requires explicit project_key selection
  activeRoots = [
    { uri: pathToFileURL(projA).href, name: 'editor-label' },
    { uri: pathToFileURL(projB).href, name: 'dialog-beta' },
  ]
  await client.notification({ method: 'notifications/roots/list_changed' })
  const multi = await callTool('open', { mode: 'inspect' })
  assert.equal(multi.selection_required, true)
  assert.deepEqual(
    multi.projects.map((p) => p.key).sort(),
    ['default-alpha', 'dialog-beta']
  )
  const { error } = await callTool('open', { mode: 'inspect', project_key: 'editor-label' })
  assert.equal(error.code, 'UNKNOWN_PROJECT')
  assert.deepEqual(error.detail, { available_projects: ['default-alpha', 'dialog-beta'] })
  assert.match(error.message, /project_key/)
  assert.ok(!JSON.stringify(error).includes('editor-label'))
  assert.ok(!JSON.stringify(error).includes(path.basename(dir)))
  const pickedA = await callTool('open', { mode: 'inspect', project_key: error.detail.available_projects[0] })
  assert.equal(fs.realpathSync.native(pickedA.root), fs.realpathSync.native(projA))
})
