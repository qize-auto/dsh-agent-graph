import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { canonical } from '../common.mjs'
import { sandbox } from './sandbox.mjs'
import { saveBackup } from '../vault.mjs'
import Ajv from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'

const ajv = new Ajv({ strict: false })
addFormats(ajv)
const valid = ajv.compile(
  JSON.parse(fs.readFileSync(new URL('../contracts/retention-v2.json', import.meta.url)))
)
async function setup(t, max_pending) {
  const box = sandbox(t)
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const directory = path.join(box.dir, 'receipts')
  fs.mkdirSync(directory)
  const witness = path.join(box.dir, 'witness.json')
  fs.writeFileSync(
    witness,
    JSON.stringify({
      version: 1,
      issuer: 'external-review',
      max_pending,
      directory,
      key: publicKey.export({ format: 'pem', type: 'spki' }),
    })
  )
  const a = box.client('A', { witness })
  await a.enroll()
  function attach(envelope, fields = {}, signer = privateKey) {
    const payload = {
      ...envelope,
      issuer: 'external-review',
      checked_at: new Date().toISOString(),
      expires: new Date(Date.now() + 3600000).toISOString(),
      ...fields,
    }
    const signature = sign(null, Buffer.from(canonical(payload)), signer).toString('base64')
    fs.writeFileSync(path.join(directory, envelope.seal_id + '.json'), JSON.stringify({ payload, signature }))
  }
  return { ...box, a, witness, attach }
}
test('external witness binds exact ledger prefix, verifies independently of a client assertion and never becomes WORM', async (t) => {
  const { a, attach } = await setup(t)
  const x = await a.act('seal', { action: 'request', reason: 'witness prefix' })
  const view = () => a.request('seal', { action: 'verify', seal_id: x.seal_id })
  assert.equal((await view()).status, 'pending')
  attach(x.envelope)
  const w = await view()
  assert.equal(w.status, 'witnessed')
  assert.equal(w.through, x.envelope.seq)
  assert.equal(w.locked, false)
  assert.equal(w.production_permitted, false)
  assert.ok(valid(w.projection), JSON.stringify(valid.errors))
  attach(x.envelope, { head: '0'.repeat(64) })
  assert.notEqual((await view()).status, 'witnessed')
  assert.ok((await a.request('gate')).reasons.includes('WITNESS_MISMATCH'))
  attach(x.envelope, { expires: '2001-10-11T00:00:00Z' })
  assert.equal((await view()).status, 'expired')
  attach(x.envelope, {}, generateKeyPairSync('ed25519').privateKey)
  assert.equal((await view()).status, 'invalid')
})
test('older internally consistent backup is rejected against signed external head', async (t) => {
  const { dir, client, a, attach, witness, state } = await setup(t)
  const out = path.join(dir, 'point-one')
  await saveBackup({ state, out })
  await a.create()
  const x = await a.act('seal', { action: 'request', reason: 'head advanced' })
  attach(x.envelope)
  const stale = path.join(dir, 'stale')
  fs.mkdirSync(stale)
  fs.copyFileSync(path.join(out, 'zhibian.sqlite'), path.join(stale, 'zhibian.sqlite'))
  const b = client('A', { witness, state: stale })
  assert.equal((await b.request('audit', { action: 'verify' })).valid, false)
  await assert.rejects(b.create(), /WITNESS_MISMATCH/)
  await assert.rejects(client('A', { state: stale }).request('open'), /POLICY_DRIFT/)
})

test('a pending request never replaces a valid prefix; newer evidence covers the intervening requests without recursion', async (t) => {
  const { a, attach } = await setup(t, 2)
  const status = () => a.request('seal', { action: 'status' })
  const first = await a.act('seal', { action: 'request', reason: 'first' })
  attach(first.envelope)
  assert.equal((await status()).pending_count, 0)
  const t1 = await a.create({ op_id: 'one' })
  const t2 = await a.create({ op_id: 'two' })
  assert.equal((await status()).pending_count, 2)
  await assert.rejects(a.create({ op_id: 'held' }), /BACKPRESSURE/)
  assert.ok((await a.create({ op_id: 'two' })).replayed)
  const next = await a.act('seal', { action: 'request', reason: 'second' })
  const view = await status()
  assert.equal(view.through, first.envelope.seq)
  assert.equal(view.seal_id, next.seal_id)
  assert.equal(view.status, 'pending')
  assert.equal(view.backpressure, true)
  assert.deepEqual(
    view.pending_preview.map((x) => x.op),
    [t1.op_id, t2.op_id]
  )
  attach(next.envelope)
  const complete = await status()
  assert.equal(complete.pending_count, 0)
  assert.equal(complete.through, next.envelope.seq)
  assert.equal(complete.locked, false)
  await a.create({ op_id: 'held' })
  assert.equal((await status()).pending_count, 1)
})
test('multiple channels sharing a ledger respect the same witness backlog limit', async (t) => {
  const { a, client, witness } = await setup(t, 1)
  const b = client('other', { witness })
  await assert.rejects(b.create(), /BACKPRESSURE/)
  const x = await a.request('history')
  assert.equal(x.total, 1)
})
