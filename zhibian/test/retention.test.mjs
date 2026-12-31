import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { sandbox } from './sandbox.mjs'
import { saveBackup } from '../vault.mjs'
import { verifyStorage } from '../retention.mjs'

async function setup(t) {
  const { dir, client, state } = sandbox(t)
  const a = client()
  await a.enroll()
  const archive = path.join(dir, 'archive')
  const backup = await saveBackup({ state, out: archive })
  const storage = path.join(dir, 'inventory.json')
  const storageManifest = {
    version: 1,
    provider: 's3',
    bucket: 'fixture-bucket',
    account: '000000000000',
    region: 'us-east-1',
    profile: 'offline',
    require_until: '2034-01-01T00:00:00Z',
    objects: ['manifest.json', 'zhibian.sqlite'].map((name, i) => ({
      name,
      key: 'stable/' + name,
      version_id: 'v' + i,
    })),
  }
  const save = () => fs.writeFileSync(storage, JSON.stringify(storageManifest))
  save()
  const calls = []
  let mode = 'ok'
  function reader(method, spec, dest) {
    calls.push([method, spec.name])
    if (mode === 'offline') throw Error('credential detail must not be emitted')
    const reference = path.join(archive, spec.name)
    const meta = {
      ObjectLockMode: mode === 'governance' ? 'GOVERNANCE' : 'COMPLIANCE',
      ObjectLockRetainUntilDate: mode === 'old' ? '2001-01-01T00:00:00Z' : '2035-01-01T00:00:00Z',
      VersionId: mode === 'wrong' ? 'wrong' : spec.version_id,
      ContentLength: fs.statSync(reference).size,
    }
    if (method === 'head-object') return meta
    if (method === 'get-object-retention')
      return { Retention: { Mode: meta.ObjectLockMode, RetainUntilDate: meta.ObjectLockRetainUntilDate } }
    assert.equal(method, 'get-object')
    fs.copyFileSync(reference, dest)
    if (mode === 'mismatch' && spec.name === 'zhibian.sqlite') fs.appendFileSync(dest, 'bad')
    return meta
  }
  const verify = () => verifyStorage({ archive, storage, manifest: backup.manifest }, reader)
  return { verify, calls, storageManifest, save, set: (x) => (mode = x) }
}
test('two version-specific locked objects and exact readback are mandatory, a fixture cannot assert independent custody', async (t) => {
  const { verify, calls } = await setup(t)
  const result = verify()
  assert.equal(result.checked.length, 2)
  assert.equal(result.status, 'fixture_verified')
  assert.equal(result.production_permitted, false)
  assert.equal(result.independent_lock, false)
  assert.equal(calls.length, 6)
})
test('wrong version, bypassable mode, expiry, changed body and credential failure all fail closed', async (t) => {
  const { set, verify } = await setup(t)
  for (const mode of ['wrong', 'governance', 'old', 'mismatch', 'offline']) {
    set(mode)
    assert.throws(
      verify,
      (e) => !e.message.includes('credential detail') && /RETENTION_|INTEGRITY/.test(e.message),
      mode
    )
  }
})
test('partial manifests, duplicate names and empty version ids are rejected before any network call', async (t) => {
  const { storageManifest, save, verify, calls } = await setup(t)
  const old = structuredClone(storageManifest.objects)
  for (const objects of [[old[0]], [old[1], old[1]], [old[0], { ...old[1], version_id: 'null' }]]) {
    storageManifest.objects = objects
    save()
    assert.throws(verify, /BAD_POLICY/)
  }
  assert.equal(calls.length, 0)
})
