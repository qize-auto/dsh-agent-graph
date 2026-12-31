import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  digest,
  ensure,
  id,
  utc,
  fileAt,
  projectPath,
  sensitiveName,
  sensitiveText,
  required,
  inside,
  canonicalPath,
} from './common.mjs'
import { gitHash, excludedPath } from './snapshot.mjs'

function collectGit(snap, opts, db, excluded) {
  const git = snap.git
  if (!git?.index) return {}
  const versions = { head: [], index: [] }
  const byHash = new Map()
  let left = opts.maxBytes || 384 * 1024 * 1024
  for (const f of snap.files) if (f.bytes && f.gitHash) byHash.set(f.gitHash, f.bytes)
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('GIT_')) delete env[k]
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
  })
  const missing = new Set()
  const restricted = new Set(snap.files.filter((f) => f.scope === 'restricted').map((x) => x.rel))
  const layers = [
    ['index', git.index],
    ['head', git.tree],
  ]
  for (const [layer, list] of layers)
    for (const entry of list) {
      let accepted = false
      try {
        const rel = projectPath(entry.rel)
        accepted =
          !entry.stage &&
          /^100(644|755)$/.test(entry.mode) &&
          !sensitiveName(rel) &&
          !restricted.has(rel) &&
          !snap.excluded.some((dir) => rel.startsWith(dir)) &&
          !excludedPath(rel, opts.exclude)
      } catch {}
      if (!accepted) {
        excluded.push(layer + ':' + entry.rel)
        continue
      }
      versions[layer].push(entry)
      if (!byHash.has(entry.hash)) missing.add(entry.hash)
    }
  for (const hash of missing) {
    if (left <= 0) break
    ensure(/^[a-f0-9]{40,64}$/.test(hash), 'BAD_GIT_OBJECT', 'Invalid Git object ID.')
    try {
      const buf = execFileSync(
        opts.gitBinary || 'git',
        ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', opts.root, 'cat-file', 'blob', hash],
        {
          cwd: path.dirname(process.execPath),
          timeout: 20000,
          env,
          windowsHide: true,
          maxBuffer: Math.min(left, opts.maxFileBytes || 4194304),
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      )
      if (buf.length <= left && gitHash(buf, git.algorithm) === hash && !sensitiveText(buf.toString('utf8'))) {
        byHash.set(hash, buf)
        left -= buf.length
      }
    } catch {}
  }
  const result = {}
  for (const [layer, entries] of Object.entries(versions)) {
    result[layer] = []
    for (const e of entries) {
      const b = byHash.get(e.hash)
      if (!b) {
        excluded.push(layer + ':' + e.rel)
        continue
      }
      result[layer].push({
        path: e.rel,
        hash: db.put(b),
        mode: e.mode === '100755' ? 0o755 : 0o644,
        size: b.length,
      })
    }
  }
  return result
}

export function checkpoint(db, snap, s, task, env, input) {
  const reason = required(input.reason, 'reason')
  const files = [],
    excluded = [...snap.excluded]
  let size = 0
  for (const f of snap.files) {
    if (!f.bytes) {
      excluded.push(f.rel)
      continue
    }
    const hash = db.put(f.bytes)
    ensure(hash === f.hash, 'UNSTABLE_WORKSPACE', 'File contents differ from the snapshot.')
    size += f.size
    files.push({ path: f.rel, hash, size: f.size, mode: f.mode })
  }
  const layers = { working: files, ...collectGit(snap, env, db, excluded) }
  const ref = db.save({
    schema: 1,
    project_id: s.project_id,
    snapshot_id: snap.snapshot_id,
    git: snap.git
      ? {
          head: snap.git.head,
          branch: snap.git.branch,
          index_digest: snap.git.index_digest,
        }
      : null,
    layers,
  })
  const cp = {
    checkpoint_id: id('cp'),
    complete:
      !snap.gaps.length &&
      files.length === snap.files.length &&
      !excluded.some((x) => x.startsWith('head:') || x.startsWith('index:')),
    authorized_files_complete: !snap.gaps.some((x) =>
      [
        'max_files',
        'unreadable_or_unstable',
        'unreadable_directory',
        'depth',
        'link_or_special',
        'hardlink',
        'size_limit',
      ].includes(x.kind)
    ),
    seq: s.seq,
    manifest: ref,
    scope: 'local',
    reason,
    task_id: task?.task_id || null,
    snapshot_id: snap.snapshot_id,
    files: files.length,
    bytes: size,
    at: utc(),
    excluded,
    gaps: snap.gaps.map((g) => g.kind + ' ' + g.path),
    layers: Object.fromEntries(Object.entries(layers).map(([k, x]) => [k, x.length])),
  }
  s.checkpoints[cp.checkpoint_id] = cp
  s.latest_capture = cp.checkpoint_id
  if (cp.authorized_files_complete || !s.last_checkpoint) s.last_checkpoint = cp.checkpoint_id
  if (task && cp.authorized_files_complete) task.checkpoint = cp.checkpoint_id
  return cp
}

export function recoverView(db, s, input) {
  const cp = s.checkpoints[input.checkpoint_id || s.last_checkpoint]
  ensure(cp, 'UNKNOWN_CHECKPOINT', 'No checkpoint is available.')
  const manifest = db.json(cp.manifest)
  const inherited =
    manifest.project_id !== s.project_id &&
    (s.lineage || []).some(
      (x) =>
        x.project_id === manifest.project_id &&
        cp.seq <= x.last_event &&
        x.checkpoints[cp.checkpoint_id] === cp.manifest
    )
  ensure(
    (manifest.project_id === s.project_id || inherited) && manifest.snapshot_id === cp.snapshot_id,
    'INTEGRITY',
    'The checkpoint belongs to another project.'
  )
  const layer = input.layer || 'working'
  const entries = manifest.layers[layer]
  ensure(Array.isArray(entries), 'UNKNOWN_LAYER', 'This checkpoint does not contain the requested layer.')
  const seen = new Set()
  for (const entry of entries) {
    const rel = projectPath(entry.path)
    const key = process.platform === 'win32' ? rel.normalize('NFC').toLowerCase() : rel
    ensure(!seen.has(key), 'PATH_CONFLICT', 'Restore path collision.')
    seen.add(key)
    const b = db.get(entry.hash)
    ensure(b.length === entry.size, 'INTEGRITY', 'Content length mismatch.')
  }
  return {
    cp: {
      ...cp,
      inherited,
      source_project_id: manifest.project_id,
      latest_capture: s.latest_capture || s.last_checkpoint,
      selected_fallback: !input.checkpoint_id && !!s.latest_capture && s.latest_capture !== cp.checkpoint_id,
    },
    entries,
    layer,
  }
}

export function restoreCopy(db, s, input, env) {
  const { cp, entries, layer } = recoverView(db, s, input)
  const dest = env.restore
  ensure(
    dest && canonicalPath(dest) === dest && !inside(env.root, dest) && !inside(env.state, dest),
    'OUT_OF_SCOPE',
    'Set --restore to a new isolated directory at startup.'
  )
  ensure(!fs.existsSync(dest), 'EXISTS', 'The restore directory already exists. Existing files are unchanged.')
  ensure(input.manifest === cp.manifest, 'STALE_REVISION', 'Verify the recovery manifest first.')
  const parent = path.dirname(dest)
  ensure(fs.statSync(parent).isDirectory(), 'INVALID_PATH', 'The parent of the restore directory does not exist.')
  const stage = fs.mkdtempSync(path.join(parent, '.zhibian-recovery-'))
  for (const f of entries) {
    const file = fileAt(stage, f.path)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, db.get(f.hash), { flag: 'wx', mode: f.mode & 0o777 })
    ensure(digest(fs.readFileSync(file)) === f.hash, 'INTEGRITY', 'Restored content failed verification.')
  }
  ensure(!fs.existsSync(dest), 'EXISTS', 'The destination changed during recovery. Recovery stopped.')
  fs.renameSync(stage, dest)
  return {
    checkpoint_id: cp.checkpoint_id,
    manifest: cp.manifest,
    layer,
    files: entries.length,
    verified: true,
    scope: 'Restored only regular files in the manifest. No active Git metadata was created and the project was not started.',
    excluded: cp.excluded,
    gaps: cp.gaps,
  }
}

export function checkOutput(dest, l, manifest, layer = 'working') {
  const layers = l.json(manifest).layers
  const entries = layers[layer]
  try {
    if (!fs.existsSync(dest) || canonicalPath(dest) !== dest) return 'unknown'
    const expected = new Map(entries.map((x) => [x.path, x.hash]))
    function visit(dir, prefix = '') {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix + item.name
        const abs = fileAt(dest, rel)
        if (item.isDirectory()) {
          visit(abs, rel + '/')
          continue
        }
        ensure(
          item.isFile() && expected.has(rel) && digest(fs.readFileSync(abs)) === expected.get(rel),
          'INTEGRITY',
          'Output verification failed.'
        )
        expected.delete(rel)
      }
    }
    visit(dest)
    return expected.size ? 'unknown' : 'committed'
  } catch {
    return 'unknown'
  }
}

export function restoreOperation(l, env, req, validate, session) {
  const op = req.op_id
  ensure(['restore', 'reconcile'].includes(req.action), 'INVALID_INPUT', 'Invalid recovery action.')
  const dest = env.restore
  ensure(
    dest && canonicalPath(dest) === dest && !inside(env.root, dest) && !inside(env.state, dest),
    'OUT_OF_SCOPE',
    'Choose an isolated output directory.'
  )
  const original = req.action === 'reconcile' ? required(req.lookup_op, 'lookup_op') : op
  const key = 'restore-' + digest([env.state, original])
  if (req.action === 'restore') {
    const journal = 'internal-intent-' + digest(op)
    const first = l.commit(
      env.actor,
      journal,
      { ...req, op_id: journal, action: 'restore_intent', requested_op: op },
      (s) => {
        validate(s)
        ensure(!fs.existsSync(dest), 'EXISTS', 'The restore directory already exists.')
        ensure(fs.statSync(path.dirname(dest)).isDirectory(), 'INVALID_PATH', 'The parent of the restore directory does not exist.')
        const { cp, layer } = recoverView(l, s, req)
        ensure(req.manifest === cp.manifest, 'STALE_REVISION', 'Verify the manifest first.')
        ensure(
          !s.effects[key] &&
            !Object.values(s.effects).some((e) => e.destination === digest(dest) && e.state !== 'failed'),
          'EFFECT_CONFLICT',
          'A restore was already issued for this destination. Check the original receipt.'
        )
        const effect = {
          op_id: op,
          effect_key: key,
          actor: env.actor,
          kind: 'restore',
          effect: 'local',
          at: utc(),
          state: 'pending',
          destination: digest(dest),
          checkpoint_id: cp.checkpoint_id,
          manifest: cp.manifest,
          layer,
          request_digest: digest(req),
          description: 'Restore the ' + layer + ' layer to a new directory',
        }
        s.effects[key] = effect
        return effect
      },
      session
    )
    if (first.replayed) {
      const done = l.replay(op, req)
      if (done) return done
      ensure(false, 'EFFECT_UNKNOWN', 'Restore intent recorded. Reconcile using the original operation ID.')
    }
    const s = l.read(() => l.data())
    env.beforeMaterialize?.()
    try {
      restoreCopy(l, s, first, env)
    } catch {
      /* Verify the actual output before reporting success, even after a late filesystem error. */
    }
    env.afterMaterialize?.()
  }
  return l.commit(
    env.actor,
    op,
    req,
    (s) => {
      validate(s)
      const effect = s.effects[key]
      ensure(
        effect?.kind === 'restore' && effect.destination === digest(dest),
        'EFFECT_CONFLICT',
        'No restore intent matches this directory.'
      )
      const cp = s.checkpoints[effect.checkpoint_id]
      effect.state = checkOutput(dest, l, effect.manifest, effect.layer)
      effect.checked_at = utc()
      effect.checked_by = env.actor
      return {
        checkpoint_id: cp.checkpoint_id,
        manifest: cp.manifest,
        files: cp.layers[effect.layer],
        layer: effect.layer,
        state: effect.state,
        verified: effect.state === 'committed',
        effect_key: key,
        source_op: original,
        excluded: cp.excluded,
        gaps: cp.gaps,
        scope: 'Only file contents listed in the manifest under the isolated directory',
      }
    },
    session
  )
}
