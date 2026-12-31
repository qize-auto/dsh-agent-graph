import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { canonical, canonicalPath, digest, ensure, inside, required, Problem } from './common.mjs'
import { useBackup, operator } from './vault.mjs'
import { Ledger } from './store.mjs'

const blockSize = 128 * 1024
const format = 'zhibian.replica/1'

export function createKey(file) {
  required(file, '--out')
  ensure(file.toLowerCase().endsWith('.key') && !fs.existsSync(file), 'EXISTS', 'Choose an unused .key filename.')
  fs.writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx', flush: true })
  return { file: path.resolve(file), scope: 'replica_decryption_key' }
}
function disjoint(a, b) {
  ensure(!inside(a, b) && !inside(b, a), 'OUT_OF_SCOPE', 'Keep the key, media, project, backup and output locations separate.')
}
function keyMaterial(settings, dir) {
  const file = canonicalPath(required(settings.key, '--key'))
  disjoint(dir, file)
  const st = fs.lstatSync(file)
  ensure(st.isFile() && st.nlink === 1 && st.size === 32, 'UNLOCK_FAILED', 'The original replica key is required.')
  return fs.readFileSync(file)
}
function protect(key, aad, bytes) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  cipher.setAAD(Buffer.from(format + ' ' + aad))
  return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()])
}
function unprotect(key, aad, bytes) {
  try {
    const raw = Buffer.from(bytes)
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 })
    decipher.setAAD(Buffer.from(format + ' ' + aad))
    decipher.setAuthTag(raw.subarray(-16))
    return Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()])
  } catch {
    throw new Problem('UNLOCK_FAILED', 'The replica key is unavailable or the encrypted data differs from the manifest.')
  }
}
function store(settings, initial, fn) {
  const dir = canonicalPath(required(settings.replica, '--replica'))
  const key = keyMaterial(settings, dir)
  if (initial) {
    disjoint(dir, canonicalPath(settings.archive))
    disjoint(dir, initial.root)
    disjoint(canonicalPath(settings.key), initial.root)
  }
  const file = path.join(dir, 'replica.sqlite')
  const exists = fs.existsSync(file)
  if (!exists) {
    ensure(initial, 'MISSING_REPLICA', 'Replica not found.')
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 })
    ensure(fs.readdirSync(dir).length === 0, 'EXISTS', 'Use an empty directory for a new replica.')
  }
  for (const suffix of ['', '-journal', '-shm', '-wal']) {
    try {
      const st = fs.lstatSync(file + suffix)
      ensure(st.isFile() && st.nlink === 1, 'OUT_OF_SCOPE', 'Replica links and irregular files are not supported.')
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
  }
  const db = new DatabaseSync(file, { readOnly: !initial })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=8000')
    if (initial) db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL')
    if (!exists) {
      db.exec('BEGIN IMMEDIATE')
      db.exec(
        'CREATE TABLE meta(id INTEGER PRIMARY KEY,body BLOB NOT NULL);CREATE TABLE copies(snapshot TEXT PRIMARY KEY,body BLOB NOT NULL);CREATE TABLE parts(snapshot TEXT,ordinal INTEGER,body BLOB NOT NULL,PRIMARY KEY(snapshot,ordinal)) WITHOUT ROWID'
      )
      db.prepare('INSERT INTO meta VALUES(1,?)').run(
        protect(key, 'lineage', Buffer.from(JSON.stringify(initial)))
      )
      db.exec('COMMIT')
    }
    const header = JSON.parse(
      unprotect(key, 'lineage', db.prepare('SELECT body FROM meta WHERE id=1').get().body)
    )
    ensure(header.format === format, 'INTEGRITY', 'Unknown replica format.')
    if (initial)
      ensure(
        header.project_id === initial.project_id &&
          header.workspace_id === initial.workspace_id &&
          header.authority === initial.authority,
        'WRONG_PROJECT',
        'Backups from different projects, workspaces or access domains cannot share a replica.'
      )
    operator(header, settings, dir)
    if (initial)
      db.exec(
        'CREATE TABLE IF NOT EXISTS repairs(seq INTEGER PRIMARY KEY,snapshot TEXT,ordinal INTEGER,body BLOB NOT NULL)'
      )
    const hasRepairs = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='repairs'").get()
    const alternatives = hasRepairs
      ? db.prepare('SELECT body FROM repairs WHERE snapshot=? AND ordinal=? ORDER BY seq DESC')
      : null
    const load = db.prepare('SELECT body FROM parts WHERE snapshot=? AND ordinal=?')
    return fn({ dir, db, key, header, load, alternatives })
  } finally {
    key.fill(0)
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
}
function manifest(ctx, id, bytes) {
  const raw = unprotect(ctx.key, 'snapshot ' + id, bytes)
  const value = JSON.parse(raw)
  ensure(
    digest(value.backup) === id &&
      value.backup.project_id === ctx.header.project_id &&
      value.backup.workspace_id === ctx.header.workspace_id &&
      value.blocks.length === Math.ceil(value.backup.bytes / blockSize),
    'INTEGRITY',
    'The backup directory differs from the original digest.'
  )
  return value
}
function verifyPart(ctx, id, i, expected, visitor) {
  function verified(row) {
    const chunk = unprotect(ctx.key, 'block ' + id + ' ' + i, row.body)
    ensure(digest(chunk) === expected, 'INTEGRITY', 'Replica content digest mismatch.', { block: i })
    return chunk
  }
  const primary = ctx.load.get(id, i)
  let chunk
  try {
    if (primary) chunk = verified(primary)
  } catch (error) {
    for (const row of ctx.alternatives?.iterate(id, i) || []) {
      try {
        chunk = verified(row)
        break
      } catch {}
    }
    if (!chunk) throw error
  }
  if (!chunk) return false
  visitor(chunk)
  return true
}
function checkAll(ctx, id, index, visitor = () => {}) {
  const hash = createHash('sha256')
  let size = 0,
    missing = 0
  const processChunk = (chunk) => {
    hash.update(chunk)
    size += chunk.length
    visitor(chunk)
  }
  for (let i = 0; i < index.blocks.length; i++) {
    if (!verifyPart(ctx, id, i, index.blocks[i], processChunk)) missing++
  }
  if (!missing)
    ensure(
      hash.digest('hex') === index.backup.sha256 && size === index.backup.bytes,
      'INTEGRITY',
      'The replica could not restore the original database.'
    )
  return missing
}
function status(ctx) {
  let verified_through = 0,
    latest_announced = 0
  const damaged = [],
    snapshots = []
  for (const row of ctx.db.prepare('SELECT * FROM copies').iterate()) {
    const id = row.snapshot
    try {
      const index = manifest(ctx, id, row.body)
      const seq = index.backup.events
      latest_announced = Math.max(latest_announced, seq)
      const missing = checkAll(ctx, id, index)
      if (!missing) verified_through = Math.max(verified_through, seq)
      snapshots.push({ manifest: id, events: seq, missing, complete: !missing })
    } catch {
      damaged.push(id)
    }
  }
  return {
    verified_through,
    latest_announced,
    damaged,
    snapshots,
    scope: 'offline_copy',
    locked: false,
    online_failover: false,
  }
}
export const replicaStatus = (settings) => store(settings, null, (ctx) => status(ctx))
function readBlock(fd, size, i) {
  const start = i * blockSize
  const bytes = Buffer.alloc(Math.min(size - start, blockSize))
  ensure(fs.readSync(fd, bytes, 0, bytes.length, start) === bytes.length, 'INTEGRITY', 'The source archive changed.')
  return bytes
}
export function replicate(settings) {
  const id = required(settings.manifest, '--manifest')
  const checked = useBackup('verify', settings)
  const limit = Number(settings.maxChunks ?? settings['max-chunks'] ?? 128)
  ensure(Number.isSafeInteger(limit) && limit > 0 && limit <= 4096, 'INVALID_INPUT', 'Transfer between 1 and 4,096 chunks at a time.')
  const dir = canonicalPath(settings.archive)
  const backup = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
  ensure(digest(backup) === id, 'INTEGRITY', 'Inconsistent backup manifest.')
  const source = new Ledger(dir, false, true)
  const fd = fs.openSync(path.join(dir, 'zhibian.sqlite'), 'r')
  try {
    const { root, project_id, workspace_id, authority, grantRevision, grantHash } = source.read(() =>
      source.data()
    )
    const header = { root, project_id, workspace_id, authority, grantRevision, grantHash, format }
    return store(settings, header, (ctx) => {
      const { db, key } = ctx
      db.exec('BEGIN IMMEDIATE')
      const existing = db.prepare('SELECT body FROM copies WHERE snapshot=?').get(id)
      let index
      if (existing) index = manifest(ctx, id, existing.body)
      else {
        for (const prior of db.prepare('SELECT * FROM copies').iterate()) {
          const ancestor = manifest(ctx, prior.snapshot, prior.body).backup
          const row = source.db.prepare('SELECT hash FROM events WHERE seq=?').get(ancestor.events)
          ensure(
            ancestor.events <= checked.events && row?.hash === ancestor.head,
            'DIVERGENT_HISTORY',
            'Stale or divergent event history.'
          )
        }
        const blocks = []
        for (let i = 0; i < Math.ceil(backup.bytes / blockSize); i++)
          blocks.push(digest(readBlock(fd, backup.bytes, i)))
        index = { backup, blocks }
        db.prepare('INSERT INTO copies VALUES(?,?)').run(
          id,
          protect(key, 'snapshot ' + id, Buffer.from(JSON.stringify(index)))
        )
      }
      db.exec('COMMIT')
      let written = 0,
        repaired = 0
      const ordinals = index.blocks.map((_, i) => i)
      if (settings.reverse) ordinals.reverse()
      const insert = db.prepare('INSERT OR IGNORE INTO parts VALUES (?,?,?)')
      for (const i of ordinals) {
        if (written >= limit) break
        let repair = false
        try {
          if (verifyPart(ctx, id, i, index.blocks[i], () => {})) continue
        } catch (error) {
          if (!settings.repair || !['INTEGRITY', 'UNLOCK_FAILED'].includes(error.code)) throw error
          repair = true
        }
        const bytes = readBlock(fd, backup.bytes, i)
        ensure(digest(bytes) === index.blocks[i], 'INTEGRITY', 'The source changed during readback.')
        const sealed = protect(key, 'block ' + id + ' ' + i, bytes)
        if (repair) {
          db.prepare('INSERT INTO repairs(snapshot,ordinal,body) VALUES (?,?,?)').run(id, i, sealed)
          repaired++
          written++
        } else written += Number(insert.run(id, i, sealed).changes)
      }
      const result = status(ctx)
      const current = result.snapshots.find((x) => x.manifest === id)
      ensure(current, 'INTEGRITY', 'Replica verification failed.')
      return { ...result, manifest: id, written, repaired, remaining: current.missing }
    })
  } finally {
    source.close()
    fs.closeSync(fd)
  }
}

export function receive(settings) {
  const id = required(settings.manifest, '--manifest')
  const target = canonicalPath(required(settings.out, '--out'))
  ensure(!fs.existsSync(target), 'EXISTS', 'Choose a new restore directory.')
  return store(settings, null, (ctx) => {
    disjoint(target, ctx.dir)
    disjoint(target, ctx.header.root)
    disjoint(target, canonicalPath(settings.key))
    const entry = ctx.db.prepare('SELECT body FROM copies WHERE snapshot=?').get(id)
    ensure(entry, 'MISSING_REPLICA', 'Snapshot not found.')
    const index = manifest(ctx, id, entry.body)
    ensure(!checkAll(ctx, id, index), 'INCOMPLETE', 'Some replica chunks still need to be transferred.')
    const stage = fs.mkdtempSync(path.join(path.dirname(target), '.zhibian-restore-'))
    try {
      const file = path.join(stage, 'zhibian.sqlite')
      const fd = fs.openSync(file, 'wx', 0o600)
      try {
        ensure(
          !checkAll(ctx, id, index, (chunk) => fs.writeFileSync(fd, chunk)),
          'INCOMPLETE',
          'Chunks are missing from the output.'
        )
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.writeFileSync(path.join(stage, 'manifest.json'), canonical(index.backup) + '\n', {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      })
      const verified = useBackup('verify', { ...settings, archive: stage })
      ensure(!fs.existsSync(target), 'EXISTS', 'The destination was occupied during recovery.')
      fs.renameSync(stage, target)
      return { ...verified, out: target }
    } catch (e) {
      if (
        path.dirname(stage) === path.dirname(target) &&
        path.basename(stage).startsWith('.zhibian-restore-')
      ) {
        for (const file of ['manifest.json', 'zhibian.sqlite']) {
          try {
            fs.unlinkSync(path.join(stage, file))
          } catch {}
        }
        try {
          fs.rmdirSync(stage)
        } catch {}
      }
      throw e
    }
  })
}
