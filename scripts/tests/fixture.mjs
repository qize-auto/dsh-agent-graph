import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProjectStore } from '../../lib/core/graph.js'

export function fixture(t, contents = {}, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-check-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const root = path.join(dir, 'src')
  const data = path.join(dir, 'data')
  fs.mkdirSync(root)
  const write = (rel, value) => {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (value === null) fs.unlinkSync(file)
    else fs.writeFileSync(file, value)
  }
  for (const [rel, content] of Object.entries(contents)) write(rel, content)
  const open = () => new ProjectStore(root, data, {
    autoIndex: true, maxFiles: 900, maxEdges: 20000, maxFileBytes: 262144,
    maxTotalBytes: 32 * 1024 * 1024, ...options,
  })
  const store = open()
  store.reindex()
  if (!store.verify(Object.keys(store.graph.nodes)).ok) throw Error('fixture initialization failed')
  return { root, data, store, open, write }
}

export const chain = {
  'base.js': 'export const v = 1',
  'middle.js': "import { v } from './base.js'",
  'end.js': "import './middle.js'",
  'control.js': 'export const unrelated = 1',
}
