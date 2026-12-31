import { DatabaseSync } from 'node:sqlite'
import { encodeFrame } from './projection.mjs'
import { auditRefusals } from './refusals.mjs'
import path from 'node:path'
import fs from 'node:fs'
import { digest, ensure, utc, required, canonical } from './common.mjs'

const DDL = [
  'CREATE TABLE IF NOT EXISTS head(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS objects(hash TEXT PRIMARY KEY, bytes BLOB NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, op TEXT NOT NULL UNIQUE, body TEXT NOT NULL, hash TEXT NOT NULL)',
  "CREATE TRIGGER IF NOT EXISTS event_lock BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'immutable event'); END",
  "CREATE TRIGGER IF NOT EXISTS event_nodelete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'immutable event'); END",
]

function initial() {
  return {
    version: 1,
    seq: 0,
    tasks: {},
    leases: {},
    assignments: {},
    checkpoints: {},
    issues: {},
    plans: {},
    obligations: {},
    evidence: {},
    reviews: {},
    handoffs: {},
    features: {},
    intents: {},
    teams: {},
    effects: {},
    changesets: [],
    pending: [],
    unsettled: [],
    coverage: [],
    sources: {},
    knowledge_pages: {},
    claims: {},
    knowledge_candidates: {},
    knowledge_reviews: {},
    knowledge_combinations: {},
    conflicts: {},
    lint_findings: [],
    knowledge_seq: 0,
    nextEpoch: 0,
    archive: { mode: 'local', sealed_seq: 0 },
  }
}
const hashObject = (bytes) => digest(Buffer.from(bytes))
const checksum = (row) => digest(row.body)
export const DATABASE_VERSION = 3
export const READABLE_VERSIONS = [1, 2, DATABASE_VERSION]
export function writableVersion(version) {
  const [major, minor, patch] = version.split('.').map(Number)
  return major > 3 || (major === 3 && (minor > 51 || (minor === 51 && patch >= 3)))
}
export class Ledger {
  constructor(state, create = false, readonly = false, ignoreHead = false) {
    ensure(!ignoreHead || (readonly && !create), 'ACCESS_DENIED', 'Damaged views support offline reads only.')
    const file = path.join(state, 'zhibian.sqlite')
    const exists = fs.existsSync(file)
    ensure(exists || create, 'NOT_ENROLLED', 'Check scope and enroll the project with open first.')
    if (!exists) {
      fs.mkdirSync(state, { recursive: true, mode: 0o700 })
      ensure(!fs.readdirSync(state).length, 'STATE_CONFLICT', 'Choose an empty state directory separate from historical records.')
    }
    ensure(!fs.lstatSync(state).isSymbolicLink(), 'STATE_CONFLICT', 'The state directory cannot be a link.')
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        const st = fs.lstatSync(file + suffix)
        ensure(
          st.isFile() && !st.isSymbolicLink() && st.nlink === 1,
          'STATE_CONFLICT',
          'State must be a regular file without links.'
        )
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
    }
    this.file = file
    const db = (this.db = new DatabaseSync(file, { readOnly: readonly, allowExtension: false }))
    try {
      db.exec(
        'PRAGMA busy_timeout=8000; PRAGMA cache_size=-65536; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF'
      )
      this.schema = exists ? db.prepare('PRAGMA user_version').get().user_version : DATABASE_VERSION
      ensure(READABLE_VERSIONS.includes(this.schema), 'UNSUPPORTED_SCHEMA', 'Unknown database version. Preserve the original.')
      this.compatibility = this.schema !== DATABASE_VERSION
      if (this.compatibility) db.exec('PRAGMA query_only=ON')
      if (!readonly && !this.compatibility) {
        const ver = db.prepare('SELECT sqlite_version() AS v').get().v
        ensure(
          writableVersion(ver),
          'SQLITE_VERSION',
          `Writes require SQLite 3.51.3 or newer. Found ${ver}. Upgrade Node.js to 24.15.0 or newer, or use read-only inspect mode.`
        )
        db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
      }
      if (!exists) {
        db.exec('BEGIN IMMEDIATE')
        for (const statement of DDL) db.exec(statement)
        db.exec('PRAGMA user_version=' + DATABASE_VERSION)
        db.prepare('INSERT INTO head VALUES (1,?)').run(canonical(initial()))
        db.exec('COMMIT')
      }
      ensure(
        db.prepare('PRAGMA user_version').get().user_version === this.schema,
        'UNSUPPORTED_SCHEMA',
        'Unknown database version. Preserve the original.'
      )
      if (!ignoreHead) this.read(() => this.data())
    } catch (error) {
      db.close()
      throw error
    }
  }
  close() {
    if (this.db?.isOpen) this.db.close()
  }
  read(fn) {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw e
    }
  }
  data() {
    const row = this.db.prepare('SELECT value FROM head WHERE id=1').get()
    const tip = this.db.prepare('SELECT * FROM events ORDER BY seq DESC LIMIT 1').get()
    ensure(row, 'INTEGRITY', 'Current view missing.')
    if (tip) {
      ensure(
        tip.hash === checksum(tip) && JSON.parse(tip.body).state_digest === digest(row.value),
        'INTEGRITY',
        'The ledger differs from the current state.'
      )
    } else ensure(row.value === canonical(initial()), 'INTEGRITY', 'Original event missing.')
    const state = JSON.parse(row.value)
    ensure(state.version === 1 && state.seq === (tip?.seq || 0), 'INTEGRITY', 'Version or event sequence mismatch.')
    return state
  }
  put(bytes) {
    ensure(this.db.isTransaction, 'TRANSACTION_REQUIRED', 'Commit content and state together.')
    const hash = hashObject(bytes)
    this.insertBlob ??= this.db.prepare('INSERT OR IGNORE INTO objects VALUES (?,?)')
    this.insertBlob.run(hash, bytes)
    if (this.written) this.written.add(hash)
    return hash
  }
  get(hash) {
    this.getBlob ??= this.db.prepare('SELECT bytes FROM objects WHERE hash=?')
    const row = this.getBlob.get(hash)
    ensure(row && hashObject(row.bytes) === hash, 'OBJECT_MISSING', 'Original content is missing or inconsistent.', { hash })
    return Buffer.from(row.bytes)
  }
  json(hash) {
    return JSON.parse(this.get(hash).toString('utf8'))
  }
  save(value) {
    return this.put(Buffer.from(JSON.stringify(value)))
  }
  replay(op, input) {
    const row = this.db.prepare('SELECT * FROM events WHERE op=?').get(op)
    if (!row) return null
    const e = JSON.parse(row.body)
    ensure(row.hash === checksum(row) && e.op_id === op, 'INTEGRITY', 'Invalid operation receipt.')
    ensure(e.request_digest === digest(input), 'IDEMPOTENCY_CONFLICT', 'This operation ID is bound to other input. Check its original receipt.')
    return { ...e.result, replayed: true, original_seq: row.seq }
  }

  attach(record) {
    ensure(this.written && !this.attached, 'TRANSACTION_REQUIRED', 'Save the standard change record once within its transaction.')
    const previous = this.db.prepare('SELECT hash FROM events ORDER BY seq DESC LIMIT 1').get()
    this.attached = this.save({ ...record, previous_event_digest: previous?.hash || null })
  }
  commit(actor, op, input, fn, session = {}) {
    ensure(!this.compatibility, 'UPGRADE_REQUIRED', 'Older stores support reads and backups only. Restore and upgrade in a new directory.')
    ensure(
      this.db.prepare('PRAGMA user_version').get().user_version === DATABASE_VERSION,
      'UNSUPPORTED_SCHEMA',
      'Database version changed. Reconnect.'
    )
    required(op, 'op_id', 160)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const state = this.data()
      const saved = this.replay(op, input)
      if (saved) {
        this.db.exec('COMMIT')
        return saved
      }
      const reservation = Object.values(state.effects).find((e) => e.op_id === op && e.request_digest)
      ensure(
        !reservation || reservation.request_digest === digest(input),
        'IDEMPOTENCY_CONFLICT',
        'The operation ID already refers to a pending or historical effect.'
      )
      this.admit?.(state, input, !!reservation)
      this.written = new Set()
      const seq = ++state.seq
      const prev = this.db
        .prepare("SELECT hash,json_extract(body,'$.projection_ref') AS frame FROM events WHERE seq=?")
        .get(seq - 1)
      const result = { ...fn(state), op_id: op, event_seq: seq, committed: true }
      const raw = canonical(state)
      const publicInput = result.restricted
        ? {
            tool: input.tool,
            action: input.action,
            op_id: op,
            reason: 'Restricted issue status changed',
            risk_id: result.risk_id,
          }
        : input
      const { files, ...facts } = publicInput
      if (files) facts.file_digests = files.map((f) => ({ path: f.path, digest: digest(f) }))
      const refs = [...this.written]
      const object_index = refs.length > 128 ? this.save(refs) : null
      const before = prev?.frame ? this.db.prepare('SELECT value FROM head WHERE id=1').get().value : null
      const projection_ref = this.put(encodeFrame(before, raw, seq))
      const body = canonical({
        seq,
        object_index,
        object_count: refs.length,
        projection_ref,
        record_ref: this.attached || null,
        session,
        facts,
        op_id: op,
        previous: prev?.hash ?? null,
        at: utc(),
        actor,
        tool: input.tool || 'local',
        action: input.action || input.mode || null,
        task_id: input.task_id || result.task_id || null,
        feature_id: result.feature_id || input.feature_id || null,
        reason: publicInput.reason || publicInput.goal || publicInput.text || publicInput.detail || null,
        request_digest: digest(input),
        state_digest: digest(raw),
        objects: object_index ? [object_index] : refs,
        result,
      })
      this.db.prepare('INSERT INTO events VALUES(?,?,?,?)').run(seq, op, body, digest(body))
      this.db.prepare('UPDATE head SET value=? WHERE id=1').run(raw)
      this.db.exec('COMMIT')
      return JSON.parse(JSON.stringify(result))
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    } finally {
      this.written = null
      this.attached = null
    }
  }
  history({
    op_id,
    task_id,
    feature_id,
    after = 0,
    through = Number.MAX_SAFE_INTEGER,
    limit = 40,
    records = false,
  } = {}) {
    ensure(
      Number.isSafeInteger(limit) && limit >= 1 && limit <= 500,
      'INVALID_INPUT',
      'Request 1 to 500 records per page.'
    )
    const filters = ['seq>?', 'seq<=?'],
      params = [after, through]
    if (records) filters.push("json_extract(body,'$.record_ref') IS NOT NULL")
    if (op_id) {
      filters.push('op=?')
      params.push(op_id)
    }
    if (task_id) {
      filters.push("json_extract(body,'$.task_id')=?")
      params.push(task_id)
    }
    if (feature_id) {
      filters.push("json_extract(body,'$.feature_id')=?")
      params.push(feature_id)
    }
    const from = ' FROM events WHERE ' + filters.join(' AND ')
    const items = this.db
      .prepare('SELECT body,hash' + from + ' ORDER BY seq LIMIT ?')
      .all(...params, limit)
      .map((r) => ({ ...JSON.parse(r.body), event_digest: r.hash }))
    return {
      items,
      total: this.db.prepare('SELECT count(*) n' + from).get(...params).n,
      next: items.at(-1)?.seq ?? null,
    }
  }
  checkedView(seq) {
    return this.read(() => {
      const version = this.db.prepare('PRAGMA data_version').get().data_version
      const changes = this.db.prepare('SELECT total_changes() n').get().n
      const key = [seq, version, changes].join('.')
      if (this.viewIntegrity?.key !== key) this.viewIntegrity = { key, valid: this.audit().valid }
      return this.viewIntegrity.valid
    })
  }
  audit() {
    return this.read(() => {
      const failures = []
      const check = this.db.prepare('PRAGMA quick_check').all()
      if (check.length !== 1 || check[0].quick_check !== 'ok') failures.push('sqlite_check')
      const refs = new Set()
      let prev = null,
        n = 0
      for (const row of this.db.prepare('SELECT * FROM events ORDER BY seq').iterate()) {
        const entry = JSON.parse(row.body)
        n++
        if (
          row.hash !== checksum(row) ||
          n !== row.seq ||
          entry.seq !== row.seq ||
          entry.previous !== prev ||
          entry.op_id !== row.op
        )
          failures.push('event:' + row.seq)
        prev = row.hash
        for (const h of entry.objects) refs.add(h)
        if (entry.projection_ref) refs.add(entry.projection_ref)
        if (entry.object_index) {
          try {
            const keys = this.json(entry.object_index)
            if (!Array.isArray(keys) || keys.length !== entry.object_count) failures.push('catalogue:' + n)
            else for (const h of keys) refs.add(h)
          } catch {
            failures.push('catalogue:' + n)
          }
        }
      }
      let objects = 0
      for (const row of this.db.prepare('SELECT * FROM objects').iterate()) {
        objects++
        if (hashObject(row.bytes) !== row.hash) failures.push('content:' + row.hash)
        refs.delete(row.hash)
      }
      for (const h of refs) failures.push('missing:' + h)
      try {
        this.data()
      } catch {
        failures.push('state')
      }
      const governance = auditRefusals(this.db, failures)
      return {
        ...governance,
        valid: failures.length === 0,
        failures,
        events: n,
        objects,
        head: prev,
        assurance: 'local_integrity_only',
      }
    })
  }
}

export { initial as emptyState }
