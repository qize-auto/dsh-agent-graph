import { createPublicKey, verify } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { canonical, canonicalPath, digest, ensure, id, inside, required, utc } from './common.mjs'

export function configureWitness(settings, folders) {
  if (!settings.witness) return null
  const file = canonicalPath(settings.witness)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  const directory = canonicalPath(raw.directory)
  const key = createPublicKey(raw.key)
  ensure(
    key.asymmetricKeyType === 'ed25519' && raw.version === 1 && fs.statSync(directory).isDirectory(),
    'BAD_POLICY',
    'Invalid witness configuration.'
  )
  for (const p of folders.filter(Boolean))
    ensure(
      !inside(p, file) && !inside(p, directory) && !inside(directory, p),
      'OUT_OF_SCOPE',
      'Keep witness material in a separate directory.'
    )
  const maxPending = raw.max_pending ?? null
  ensure(
    maxPending === null || (Number.isSafeInteger(maxPending) && maxPending > 0),
    'BAD_POLICY',
    'The pending limit must be a positive integer.'
  )
  return { issuer: required(raw.issuer, 'issuer'), key, directory, maxPending, hash: digest([raw, directory]) }
}
function head(l, seq) {
  return l.db.prepare('SELECT hash FROM events WHERE seq=?').get(seq)?.hash
}
export function requestWitness(s, a, env, l) {
  ensure(env.verifier, 'RETENTION_NOT_CONFIGURED', 'Configure the external witness public key and receipt directory first.')
  const cp = s.checkpoints[a.checkpoint_id || s.current_checkpoint]
  ensure(cp, 'UNKNOWN_CHECKPOINT', 'Missing checkpoint.')
  const integrity = l.audit()
  ensure(integrity.valid, 'INTEGRITY', 'Original material incomplete.')
  const envelope = {
    version: 1,
    seal_id: id('seal'),
    op_id: a.op_id,
    project_id: s.project_id,
    workspace_id: s.workspace_id,
    seq: s.seq - 1,
    head: head(l, s.seq - 1),
    checkpoint_id: cp.checkpoint_id,
    manifest: cp.manifest,
    snapshot: cp.snapshot_id,
    issued_at: utc(),
    scope: 'ledger_prefix',
    issuer: env.verifier.issuer,
  }
  s.witnesses ??= {}
  s.witnesses[envelope.seal_id] = envelope
  return { seal_id: envelope.seal_id, envelope, locked: false, status: 'pending', production_permitted: false }
}
function receipt(file, env, s, l) {
  const verifier = env.verifier
  const stat = fs.lstatSync(file)
  ensure(stat.isFile() && stat.nlink === 1 && stat.size <= 16384, 'BAD_RECEIPT', 'Expected a small regular file for the witness receipt.')
  const { payload, signature } = JSON.parse(fs.readFileSync(file, 'utf8'))
  const ok = verify(null, Buffer.from(canonical(payload)), verifier.key, Buffer.from(signature, 'base64'))
  ensure(
    ok && payload.issuer === verifier.issuer && path.basename(file) === payload.seal_id + '.json',
    'BAD_RECEIPT',
    'Signature, ID or issuer mismatch.'
  )
  if (payload.project_id !== s.project_id || payload.workspace_id !== s.workspace_id) return null
  const entry = s.witnesses?.[payload.seal_id]
  ensure(
    entry && Object.keys(entry).every((k) => payload[k] === entry[k]) && head(l, payload.seq) === payload.head,
    'WITNESS_MISMATCH',
    'The local ledger differs from the external witness.'
  )
  ensure(
    Date.parse(payload.checked_at) >= Date.parse(entry.issued_at) &&
      Date.parse(payload.checked_at) <= Date.now() &&
      Number.isFinite(Date.parse(payload.expires)),
    'BAD_RECEIPT',
    'Invalid witness timestamp.'
  )
  return {
    status: Date.parse(payload.expires) > Date.now() ? 'witnessed' : 'expired',
    seq: payload.seq,
    payload,
  }
}
export function inspectWitness(l, s, env, seal_id) {
  const common = { locked: false, production_permitted: false, through: 0, available: !!env.verifier }
  if (!env.verifier) return { ...common, status: 'unconfigured', reason: 'No independent witness configured.' }
  const entries = new Map(),
    errors = []
  try {
    const dir = env.verifier.directory
    ensure(canonicalPath(dir) === dir, 'OUT_OF_SCOPE', 'The witness directory binding changed.')
    const files = fs
      .readdirSync(dir)
      .filter((x) => /^seal-[a-f0-9-]+\.json$/.test(x))
      .sort()
    ensure(files.length <= 4096, 'BAD_RECEIPT', 'Too many witness receipts. Check the retention policy.')
    for (const f of files) {
      try {
        const row = receipt(path.join(dir, f), env, s, l)
        if (row) entries.set(row.payload.seal_id, row)
      } catch (e) {
        errors.push({ file: f, code: e.code || 'BAD_RECEIPT' })
      }
    }
  } catch {
    errors.push({ code: 'WITNESS_UNAVAILABLE' })
  }
  if (errors.length) return { ...common, status: 'invalid', errors }
  const requests = Object.values(s.witnesses || {}).sort((a, b) => b.seq - a.seq)
  const selected = seal_id || requests[0]?.seal_id
  const high = Math.max(0, ...Array.from(entries.values(), (e) => (e.status === 'witnessed' ? e.seq : 0)))
  const pendingSql = " FROM events WHERE seq>? AND json_extract(body,'$.tool')!='seal'"
  const count = l.db.prepare('SELECT COUNT(*) n' + pendingSql).get(high).n
  Object.assign(common, {
    through: high,
    pending_count: count,
    backpressure: env.verifier.maxPending !== null && count >= env.verifier.maxPending,
    pending_preview: l.db.prepare('SELECT seq,op' + pendingSql + ' ORDER BY seq LIMIT 50').all(high),
    missing_receipts: requests.filter((x) => x.seq > high && !entries.has(x.seal_id)).map((x) => x.seal_id),
  })
  const x = s.witnesses?.[selected]
  if (!x) return { ...common, status: 'unwitnessed' }
  const rec = entries.get(selected),
    cp = s.checkpoints[x.checkpoint_id],
    p = rec?.payload
  const status = rec?.status || 'pending'
  const projection = {
    schema_version: '2.0',
    profile: 'imported',
    project_id: s.project_id,
    workspace_id: s.workspace_id,
    op_id: x.op_id,
    effect_key: x.seal_id,
    attempts: [x.op_id],
    stage: 'reconciled',
    event_ids: [x.head],
    subject: {
      kind: 'workspace',
      subject_id: x.snapshot,
      prior: null,
      planned: null,
      actual: x.snapshot,
      environment: 'local',
    },
    permissions: {
      authority_ref: s.policy,
      action: 'verify',
      principal_ref: env.actor,
      grant_ref: null,
      resource_ref: x.seal_id,
      epoch: 0,
      recorded_basis: x.head,
    },
    content_manifest: {
      manifest_id: cp.checkpoint_id,
      digest: x.manifest,
      first_seq: 1,
      last_seq: x.seq,
      object_refs: [x.manifest],
      unavailable_refs: cp.gaps,
      omitted: cp.excluded,
      prior_anchor: null,
    },
    protection: {
      requested: 'import_only',
      local_seq: s.seq,
      replicated_seq: 0,
      locked_seq: 0,
      lock_state: 'unverified',
      drill_state: 'unverified',
      recovery_scope: 'Only the event sequence and local manifest were compared.',
      drill_ref: null,
      policy_ref: s.policy,
    },
    receipt_refs: p
      ? [
          {
            id: x.seal_id,
            scope: 'witness',
            subject_id: x.snapshot,
            manifest_id: cp.checkpoint_id,
            manifest_digest: x.manifest,
            object_version: x.head,
            issuer_domain: p.issuer,
            check_ref: digest(p),
            checked_at: p.checked_at,
            retain_until: p.expires,
            verdict: status === 'witnessed' ? 'verified' : 'expired',
          },
        ]
      : [],
    external_effect: { operation_key: x.seal_id, state: 'not_started', last_receipt: null },
    risk_ids: Object.keys(s.issues),
    remaining: ['independent_retention', 'recovery_drill'],
    history_only: true,
    claimed_complete: false,
  }
  return {
    ...common,
    status,
    seal_id: selected,
    selected_through: status === 'witnessed' ? x.seq : 0,
    scope: 'ledger_prefix',
    projection,
  }
}
