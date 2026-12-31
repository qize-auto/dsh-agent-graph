import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { canonical, digest, ensure } from './common.mjs'

// Each frame is an immutable projection checkpoint or a typed delta against exactly one predecessor.
const object = (x) => x && typeof x === 'object'
function diff(a, b, keys, out) {
  if (a === b) return
  if (!object(a) || !object(b) || Array.isArray(a) !== Array.isArray(b) || keys.length > 48) {
    out.push([keys, b])
    return
  }
  if (Array.isArray(a)) {
    if (b.length < a.length) out.push([keys, b])
    else {
      for (let i = 0; i < a.length; i++) diff(a[i], b[i], [...keys, i], out)
      if (b.length > a.length) out.push([keys, b.slice(a.length), 'append'])
    }
    return
  }
  for (const key of Object.keys(a)) if (!Object.hasOwn(b, key)) out.push([[...keys, key]])
  for (const key of Object.keys(b)) diff(a[key], b[key], [...keys, key], out)
}
export function encodeFrame(prev, raw, seq) {
  let frame
  if (!prev || seq % 128 === 1) frame = { version: 1, seq, full: JSON.parse(raw) }
  else {
    const delta = []
    diff(JSON.parse(prev), JSON.parse(raw), [], delta)
    frame = { version: 1, seq, previous: digest(prev), delta }
  }
  return deflateRawSync(Buffer.from(JSON.stringify(frame)), { level: 2 })
}
function applyDelta(state, delta) {
  for (const operation of delta) {
    const [path, value, action] = operation
    ensure(Array.isArray(path) && path.length && path.length <= 50, 'INTEGRITY', 'Invalid event path.')
    let parent = state
    for (const key of path.slice(0, -1)) {
      ensure(object(parent) && Object.hasOwn(parent, key), 'INTEGRITY', 'Missing previous state.')
      parent = parent[key]
    }
    const key = path.at(-1)
    ensure(object(parent), 'INTEGRITY', 'State type mismatch.')
    if (action === 'append') {
      ensure(
        Object.hasOwn(parent, key) && Array.isArray(parent[key]) && Array.isArray(value),
        'INTEGRITY',
        'Invalid list position.'
      )
      parent[key] = parent[key].concat(value)
    } else if (operation.length === 1) delete parent[key]
    else Object.defineProperty(parent, key, { value, enumerable: true, writable: true, configurable: true })
  }
}
export function rebuildProjection(ledger) {
  let state,
    raw,
    head = null,
    seq = 0
  for (const row of ledger.db.prepare('SELECT * FROM events ORDER BY seq').iterate()) {
    const e = JSON.parse(row.body)
    seq++
    ensure(
      row.seq === seq &&
        e.seq === seq &&
        row.op === e.op_id &&
        e.previous === head &&
        digest(row.body) === row.hash,
      'INTEGRITY',
      'The event sequence cannot be verified continuously.',
      { seq }
    )
    head = row.hash
    if (!e.projection_ref) {
      ensure(!state, 'INTEGRITY', 'Missing state frame.', { seq })
      continue
    }
    const payload = ledger.get(e.projection_ref)
    const frame = JSON.parse(inflateRawSync(payload, { maxOutputLength: 512 * 1024 * 1024 }))
    ensure(frame.version === 1 && frame.seq === seq, 'INTEGRITY', 'Invalid frame version or sequence.', { seq })
    if (frame.full) state = frame.full
    else {
      ensure(state && frame.previous === digest(raw), 'INTEGRITY', 'Missing previous version for this delta.', { seq })
      applyDelta(state, frame.delta)
    }
    raw = canonical(state)
    ensure(state.seq === seq && digest(raw) === e.state_digest, 'INTEGRITY', 'Reconstructed state differs from the original commit.', { seq })
  }
  ensure(state?.project_id && seq === state.seq, 'INTEGRITY', 'The old store lacks the required frames. Use a complete backup.')
  return { state, head, raw }
}
