import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const legacy = createRequire(path.resolve(process.argv[2], 'package.json'))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhibian-relay-'))
const root = path.join(dir, 'app'),
  state = path.join(dir, 'state')
const cli = process.argv[3] || fileURLToPath(new URL('../../cli.mjs', import.meta.url))
const py = fileURLToPath(new URL('./relay.py', import.meta.url))
fs.mkdirSync(root)
fs.writeFileSync(path.join(root, 'a.py'), 'def clean(): return True\n')
async function relay(name, ClientClass, Transport, to, previous) {
  const client = new ClientClass({ name, version: '1.0.0' })
  await client.connect(
    new Transport({
      command: process.execPath,
      args: [cli, 'mcp', '--root', root, '--state', state, '--identity', name],
    })
  )
  const call = async (n, fields) => {
    const x = await client.callTool({ name: 'zhibian_' + n, arguments: { ...fields, op_id: randomUUID() } })
    assert.ok(!x.isError, x.content[0].text)
    return JSON.parse(x.content[0].text)
  }
  const tools = await client.listTools()
  try {
    const project_id = previous?.project_id || (await call('open', { mode: 'enroll' })).project_id
    const create = async () =>
      call('task', {
        action: 'create',
        project_id,
        goal: 'remove stale data',
        constraints: ['preserve user input'],
      })
    const accept = async () => {
      const v = await client.callTool({ name: 'zhibian_resume', arguments: { task_id: previous.task_id } })
      const pkt = JSON.parse(v.content[0].text)
      assert.equal(pkt.work.failed_attempts[0], 'do not retry the slow response')
      return call('handoff', {
        action: 'accept',
        project_id,
        task_id: previous.task_id,
        task_rev: previous.task_rev,
        handoff_id: previous.handoff_id,
        basis: pkt.impact_state.basis_id,
        ack: pkt.readiness.must_read,
      })
    }
    const t = await (previous ? accept() : create())
    const refs = (x) => ({ project_id, task_id: x.task_id, task_rev: x.task_rev, lease_epoch: x.lease_epoch })
    const r = await call('task', {
      ...refs(t),
      action: previous ? 'decision' : 'failure',
      text: previous ? 'keep empty results' : 'do not retry the slow response',
    })
    const h = await call('handoff', {
      ...refs(r),
      action: 'offer',
      to,
      next: previous ? 'check stale data' : 'reproduce',
    })
    console.log(
      JSON.stringify({
        client: name,
        tools: tools.tools.length,
        epoch: h.lease_epoch,
        handoff: h.handoff_status,
      })
    )
    return { ...h, project_id }
  } finally {
    await client.close()
  }
}
try {
  const first = await relay('modern', Client, StdioClientTransport, 'legacy')
  const last = await relay(
    'legacy',
    legacy('@modelcontextprotocol/sdk/client/index.js').Client,
    legacy('@modelcontextprotocol/sdk/client/stdio.js').StdioClientTransport,
    'python',
    first
  )
  execFileSync(
    'uv',
    [
      'run',
      '--no-project',
      '--isolated',
      '--offline',
      '--with',
      'mcp==1.30.0',
      'python',
      '-I',
      '-B',
      py,
      process.execPath,
      cli,
      root,
      state,
      last.task_id,
      last.handoff_id,
    ],
    { windowsHide: true, stdio: 'inherit', timeout: 60000 }
  )
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}
