import { createService } from '../../service.mjs'
import { Ledger } from '../../store.mjs'
import fs from 'node:fs'

const { root, state, identity, sandbox, restore, crash, tool, request, barrier } = JSON.parse(
  fs.readFileSync(0, 'utf8')
)
const at = (point) => {
  if (crash === point) process.exit(91)
}
if (crash === 'transaction') {
  const ledger = new Ledger(state)
  ledger.commit(identity, request.op_id, request, (s) => {
    s.tasks.broken = { invalid: true }
    ledger.put(Buffer.from('uncommitted data'))
    process.exit(91)
  })
}
const api = createService({
  root,
  state,
  identity,
  sandbox,
  restore,
  beforeMaterialize: () => at('before'),
  afterMaterialize: () => at('after'),
})
try {
  if (barrier) {
    process.stdout.write('ready\n')
    const start = Date.now()
    while (!fs.existsSync(barrier) && Date.now() - start < 10000)
      await new Promise((done) => setTimeout(done, 10))
  }
  const result = await api.call(tool, request)
  process.stdout.write(JSON.stringify({ ok: true, result }) + '\n')
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, code: e.code }) + '\n')
} finally {
  api.close()
}
