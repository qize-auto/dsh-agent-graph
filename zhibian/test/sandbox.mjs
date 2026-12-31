import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createService } from '../service.mjs'

export function sandbox(
  t,
  files = {
    'a.ts': 'export const a=1',
    'b.ts': "import './a'",
    'c.ts': "import './b'",
    'd.ts': 'export const d=4',
  }
) {
  // Match the CLI when the runner uses a symlink or a Windows short name for its temp directory.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'z-integration-')))
  const root = path.join(dir, 'source'),
    state = path.join(dir, 'store')
  fs.mkdirSync(root)
  const write = (p, v) => {
    const dst = path.join(root, p)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    if (v === null) fs.unlinkSync(dst)
    else fs.writeFileSync(dst, v)
  }
  for (const [p, v] of Object.entries(files)) write(p, v)
  const services = []
  let project_id
  function client(identity = 'A', options = {}) {
    const api = createService({ root, state, identity, ...options })
    services.push(api)
    const request = async (tool, args = {}) =>
      api.call(tool, { ...(project_id ? { project_id } : {}), ...args })
    const act = (tool, args) => request(tool, { op_id: randomUUID(), ...args })
    const enroll = async () => {
      const result = await act('open', { mode: 'enroll' })
      project_id = result.project_id
      return result
    }
    const create = async (fields = {}) => act('task', { action: 'create', goal: 'validate', ...fields })
    const version = async (task_id) => {
      const p = await request('resume', { task_id })
      return {
        task_id,
        task_rev: p.versions.task_rev,
        lease_epoch: p.versions.lease_epoch,
        basis: p.impact_state.basis_id,
      }
    }
    const next = async (task_id, tool, args) => act(tool, { ...(await version(task_id)), ...args })
    return { api, request, act, enroll, create, version, next, close: () => api.close() }
  }
  t.after(() => {
    services.forEach((s) => s.close())
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, root, state, client, write }
}
