import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { digest, ensure, canonicalPath, fileAt, inside, required, sensitiveText, page, utc } from './common.mjs'

const allowed = ['project.json', 'graph.json', 'events.jsonl', 'evidence.jsonl', 'version-lock.json']
function collect(env) {
  ensure(env.legacy, 'NOT_CONFIGURED', 'Specify the legacy project archive with --legacy at startup.')
  const base = canonicalPath(env.legacy)
  for (const dir of [env.state, env.root, env.restore, env.sandbox].filter(Boolean)) {
    ensure(!inside(base, dir) && !inside(dir, base), 'OUT_OF_SCOPE', 'Keep legacy archives separate from the workspace and new state.')
  }
  const blobs = new Map()
  for (const key of allowed) {
    const where = fileAt(base, key)
    if (!fs.existsSync(where)) continue
    const st = fs.lstatSync(where)
    ensure(
      st.isFile() && st.nlink === 1 && st.size <= 64 * 1024 * 1024,
      'OUT_OF_SCOPE',
      'Only regular legacy files within size limits are accepted.'
    )
    const bytes = fs.readFileSync(where)
    ensure(
      !sensitiveText(bytes.toString('utf8')),
      'SENSITIVE_DATA',
      'The archive may contain sensitive data. Supply an authorized redacted copy.'
    )
    blobs.set(key, bytes)
  }
  const manifest = digest([...blobs].map(([name, buf]) => [name, digest(buf)]))
  return { blobs, manifest }
}
function readOld(env, snap) {
  const { blobs, manifest } = collect(env)
  function read(k) {
    ensure(blobs.has(k), 'INCOMPLETE_LEGACY', 'Missing legacy file ' + k)
    try {
      return JSON.parse(
        blobs
          .get(k)
          .toString('utf8')
          .replace(/^\uFEFF/, '')
      )
    } catch {
      ensure(false, 'INCOMPLETE_LEGACY', 'Incomplete legacy data in ' + k)
    }
  }
  const project = read('project.json')
  ensure(
    typeof project.root === 'string' &&
      path.isAbsolute(project.root) &&
      canonicalPath(project.root) === env.root,
    'WRONG_PROJECT',
    'The archived project differs from the authorized root.'
  )
  const graph = read('graph.json')
  ensure(
    graph.nodes && typeof graph.nodes === 'object' && !Array.isArray(graph.nodes),
    'INCOMPLETE_LEGACY',
    'Invalid legacy node directory.'
  )
  const errors = []
  function lines(k) {
    const parsed = []
    const content = blobs.get(k)?.toString('utf8') || ''
    for (const [i, line] of content.split(/\r?\n/).entries()) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line)
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Error()
        parsed.push({ ...obj, original_line: i + 1, accepted: false })
      } catch {
        errors.push({ file: k, line: i + 1, digest: digest(line) })
      }
    }
    return parsed
  }
  const evidence = lines('evidence.jsonl'),
    events = lines('events.jsonl')
  const byName = new Map()
  for (const row of evidence) {
    if (!byName.has(row.path)) byName.set(row.path, [])
    byName.get(row.path).push(row)
  }
  const tail = new Set(evidence.slice(-500).map((x) => x.path))
  const hashes = new Map(
    snap.files
      .filter((x) => x.scope === 'text')
      .map((f) => [f.rel, createHash('sha1').update(f.content).digest('hex')])
  )
  const nodes = []
  for (const [p, n] of Object.entries(graph.nodes)) {
    const rows = byName.get(p) || []
    const subject = n.verifiedHash || n.hash
    const candidates = rows.filter((r) => subject && r.hash === subject && r.status === 'pass')
    const batches = [...new Set(candidates.map((x) => x.batch).filter(Boolean))]
    const current = hashes.has(p) ? hashes.get(p) === n.hash : null
    const association = n.verificationBatch
      ? batches.includes(n.verificationBatch)
        ? 'explicit'
        : 'missing_proof'
      : n.state !== 'verified'
        ? 'not_verified'
        : batches.length > 1
          ? 'ambiguous'
          : batches.length === 1
            ? 'possible'
            : 'unlinked'
    nodes.push({
      path: p,
      association,
      accepted: false,
      old_state: n.state || 'unknown',
      old_hash: n.hash || null,
      same_content: current,
      explicit_batch: n.verificationBatch || null,
      candidate_batches: batches,
      records: rows.length,
    })
  }
  const summary = {
    manifest,
    source_project: project.project_id,
    revision: graph.revision || 0,
    nodes: nodes.length,
    evidence: evidence.length,
    events: events.length,
    invalid_rows: errors.length,
    missing_batches: nodes.filter((x) => x.old_state === 'verified' && !x.explicit_batch).length,
    ambiguous: nodes.filter((x) => x.association === 'ambiguous').length,
    older_than_tail: [...byName.keys()].filter((p) => !tail.has(p)).length,
    missing_files: allowed.filter((k) => !blobs.has(k)),
    files: [...blobs.keys()],
    history_only: true,
  }
  return {
    blobs,
    summary,
    projection: {
      evidence,
      events,
      nodes,
      errors,
      edges: graph.edges || [],
      locks: blobs.has('version-lock.json') ? [read('version-lock.json')] : [],
    },
  }
}
export function previewLegacy(env, snap) {
  return readOld(env, snap).summary
}
export function importLegacy(s, a, env, snap, l) {
  required(a.reason, 'reason')
  const { blobs, summary, projection } = readOld(env, snap)
  const key = summary.manifest
  ensure(key === a.manifest && collect(env).manifest === key, 'STALE_REVISION', 'The archive changed. Preview it again.')
  if (s.legacy?.[key]) return { ...s.legacy[key], already_imported: true }
  const sources = Object.fromEntries([...blobs].map(([name, data]) => [name, l.put(data)]))
  const parts = Object.fromEntries(Object.entries(projection).map(([k, v]) => [k, l.save(v)]))
  const record = {
    ...summary,
    sources,
    parts,
    at: utc(),
    seq: s.seq,
    actor: env.actor,
    imported: summary.evidence,
    import_id: key,
  }
  s.legacy ??= {}
  s.legacy[key] = record
  s.latest_legacy = key
  s.historical ??= []
  for (const x of projection.nodes) {
    if (x.old_state !== 'verified' || x.association !== 'explicit' || !x.same_content) {
      s.historical.push(key.slice(0, 12) + ' ' + x.path + ' ' + x.association)
    }
  }
  for (const err of projection.errors)
    s.historical.push(key.slice(0, 12) + ' ' + err.file + ' line ' + err.line)
  s.knowledge_rev++
  return record
}
export function queryLegacy(l, s, a) {
  const key = a.import_id || s.latest_legacy
  const record = s.legacy?.[key]
  ensure(record, 'NO_IMPORT', 'No legacy archive has been imported.')
  const kind = a.section || 'nodes'
  ensure(Object.hasOwn(record.parts, kind), 'INVALID_INPUT', 'Unknown legacy section.')
  const rows = l.json(record.parts[kind])
  return {
    import_id: key,
    history_only: true,
    ...page(
      a.path ? rows.filter((x) => x.path === a.path || x.from === a.path || x.to === a.path) : rows,
      a.offset,
      a.limit
    ),
  }
}
