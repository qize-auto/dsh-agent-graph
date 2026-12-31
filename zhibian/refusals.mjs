import { canonical, digest, ensure, utc } from './common.mjs'

const create = [
  'CREATE TABLE IF NOT EXISTS rejections(seq INTEGER PRIMARY KEY,body TEXT NOT NULL,hash TEXT NOT NULL)',
  "CREATE TRIGGER IF NOT EXISTS denial_no_update BEFORE UPDATE ON rejections BEGIN SELECT RAISE(ABORT,'immutable refusal'); END",
  "CREATE TRIGGER IF NOT EXISTS denial_no_delete BEFORE DELETE ON rejections BEGIN SELECT RAISE(ABORT,'immutable refusal'); END",
]
function present(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rejections'").get()
}
export function appendRefusal(ledger, env, tool, input, code, validate) {
  const db = ledger.db
  db.exec('BEGIN IMMEDIATE')
  try {
    const s = ledger.data()
    validate(s)
    for (const sql of create) db.exec(sql)
    const prev = db.prepare('SELECT seq,hash FROM rejections ORDER BY seq DESC LIMIT 1').get()
    const seq = (prev?.seq || 0) + 1
    const body = canonical({
      seq,
      at: utc(),
      previous: prev?.hash || null,
      project_id: s.project_id,
      workspace_id: s.workspace_id,
      actor: env.actor,
      run: env.run,
      tool,
      task_id: input.task_id || null,
      op_id: input.op_id,
      reason_code: code,
      business_seq: s.seq,
    })
    db.prepare('INSERT INTO rejections VALUES(?,?,?)').run(seq, body, digest(body))
    db.exec('COMMIT')
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  }
}
export function refusals(db, a) {
  const { after = 0, limit = 40 } = a
  ensure(Number.isSafeInteger(limit) && limit > 0 && limit <= 500, 'INVALID_INPUT', 'Specify the page size.')
  if (!present(db)) return { items: [], next: null, total: 0 }
  const params = [after]
  let clause = ' FROM rejections WHERE seq>?'
  if (a.lookup_op) {
    clause += " AND json_extract(body,'$.op_id')=?"
    params.push(a.lookup_op)
  }
  const items = db
    .prepare('SELECT *' + clause + ' ORDER BY seq LIMIT ?')
    .all(...params, limit)
    .map((row) => ({ ...JSON.parse(row.body), event_digest: row.hash }))
  return {
    items,
    next: items.at(-1)?.seq ?? null,
    total: db.prepare('SELECT count(*) n' + clause).get(...params).n,
  }
}
export function auditRefusals(db, errors) {
  if (!present(db)) return { rejections: 0, refusal_head: null }
  let seq = 0,
    previous = null
  for (const row of db.prepare('SELECT * FROM rejections ORDER BY seq').iterate()) {
    seq++
    const event = JSON.parse(row.body)
    if (row.seq !== seq || event.seq !== seq || digest(row.body) !== row.hash || event.previous !== previous)
      errors.push('refusal:' + seq)
    previous = row.hash
  }
  return { rejections: seq, refusal_head: previous }
}
