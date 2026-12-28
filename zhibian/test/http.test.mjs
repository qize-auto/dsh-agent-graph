import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { provision } from '../authority.mjs'
import { startHttp } from '../http.mjs'
import { sandbox } from './sandbox.mjs'

test('loopback MCP refuses unauthenticated requests and honors separate principals and live revocations', async (t) => {
  const { dir, root, state } = sandbox(t)
  const { access, credentials } = provision(path.join(dir, 'keys'), {
    editor: ['coordinator', 'worker'],
    reader: ['reader'],
  })
  const tokens = credentials.map((x) => fs.readFileSync(x.file, 'utf8'))
  const instance = await startHttp({ root, state, access })
  const clients = []
  t.after(async () => {
    for (const c of clients) await c.close()
    await instance.close()
  })
  const url = new URL(instance.url)
  assert.equal(url.hostname, '127.0.0.1')
  const request = (headers = {}) =>
    fetch(url, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', ...headers } })
  assert.equal((await request()).status, 401)
  assert.equal(
    (await request({ Authorization: 'Bearer ' + tokens[0], origin: 'https://unrelated.invalid' })).status,
    403
  )
  assert.ok(!fs.existsSync(state))
  async function connect(token) {
    const c = new Client({ name: 'http-test', version: '1.0.0' })
    clients.push(c)
    await c.connect(
      new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer ' + token } } })
    )
    assert.equal((await c.listTools()).tools.length, 24)
    return async (tool, input) => c.callTool({ name: 'zhibian_' + tool, arguments: input })
  }
  const edit = await connect(tokens[0])
  const read = await connect(tokens[1])
  const opened = await edit('open', { mode: 'enroll', op_id: 'first' })
  const project_id = opened.structuredContent.project_id
  assert.ok(project_id)
  const created = await edit('task', { project_id, action: 'create', goal: 'check input', op_id: 'work' })
  const task_id = created.structuredContent.task_id
  const view = await read('resume', { project_id, task_id })
  assert.equal(view.structuredContent.readiness.holder, 'editor')
  assert.equal(view.structuredContent.readiness.continuation, 'inspect')
  assert.ok(!JSON.stringify(view).includes(tokens[0]))
  const denied = await read('task', {
    project_id,
    action: 'create',
    goal: 'change input',
    op_id: 'impersonate',
  })
  assert.equal(denied.structuredContent.error.code, 'ACCESS_DENIED')
  const policy = JSON.parse(fs.readFileSync(access))
  policy.revision++
  policy.principals.reader.disabled = true
  fs.writeFileSync(access, JSON.stringify(policy))
  assert.equal((await request({ Authorization: 'Bearer ' + tokens[1] })).status, 401)
})
test('no HTTP startup with shared local labels or external bind address', async (t) => {
  const { root, state } = sandbox(t)
  await assert.rejects(startHttp({ root, state }), /ACCESS_DENIED/)
  await assert.rejects(startHttp({ root, state, bind: '0.0.0.0' }), /ACCESS_DENIED/)
})
