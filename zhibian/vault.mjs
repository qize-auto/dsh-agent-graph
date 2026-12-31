import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { backup, DatabaseSync } from 'node:sqlite'
import {
  canonicalPath,
  canonical,
  ensure,
  id,
  inside,
  utc,
  required,
  digest,
  atomicWrite,
} from './common.mjs'
import { Ledger, DATABASE_VERSION, READABLE_VERSIONS } from './store.mjs'
import { authenticate, checkAuthority, bindWrite } from './authority.mjs'
import { restoreCopy, checkpoint } from './archive.mjs'
import { stableScan } from './snapshot.mjs'
import { analyze, changes } from './analysis.mjs'
import { createTask } from './tasks.mjs'
import {
  appendDelta,
  invalidateReviews,
  installRequirements,
  staleEvidence,
  preserveOmittedWork,
  restoreRemovalChecks,
} from './tracking.mjs'
import { refreshRisks } from './risk.mjs'
import { createService } from './service.mjs'
import { assertionsFor } from './assertions.mjs'
import { eventSession, refreshRetirements } from './records.mjs'
import { rebuildProjection } from './projection.mjs'

export function fileDigest(p) {
  const fd = fs.openSync(p, 'r')
  const buf = Buffer.allocUnsafe(1024 * 1024)
  const hash = createHash('sha256')
  try {
    let count
    while ((count = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, count))
    return hash.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}
function distinctDirs(dir, ...others) {
  for (const folder of others) {
    ensure(
      !inside(dir, folder) && !inside(folder, dir),
      'OUT_OF_SCOPE',
      'Keep project, state, archive and restore directories separate.'
    )
  }
}
function newTarget(dest) {
  ensure(!fs.existsSync(dest), 'EXISTS', 'The destination exists. Choose a new directory.')
  return fs.mkdtempSync(path.join(path.dirname(dest), '.zhibian-partial-'))
}
function publish(stage, dest) {
  ensure(!fs.existsSync(dest), 'EXISTS', 'The destination is occupied. The temporary copy was retained.')
  fs.renameSync(stage, dest)
}
export function operator(s, settings, state) {
  const env = { ...settings, state, root: s.root, actor: settings.identity || 'local' }
  authenticate(env)
  ensure(
    env.binding === (s.authority || 'shared-local') &&
      (!env.authenticated || env.roles.includes('archivist')),
    'ACCESS_DENIED',
    'Supply the recovery administrator credentials for this project.'
  )
  checkAuthority(s, env, false)
}
function integrity(l) {
  const a = l.audit()
  ensure(a.valid, 'INTEGRITY', 'Ledger or object verification failed.', a.failures)
  return a
}
export async function saveBackup(settings) {
  const state = canonicalPath(required(settings.state, '--state'))
  const dest = canonicalPath(required(settings.out, '--out'))
  const source = new Ledger(state, false, true, settings.rebuild)
  let stage, recovered
  try {
    if (settings.rebuild) recovered = source.read(() => rebuildProjection(source))
    const s = recovered?.state || source.read(() => source.data())
    ensure(s.project_id, 'NOT_ENROLLED', 'Project not enrolled.')
    operator(s, settings, state)
    distinctDirs(dest, state, s.root)
    stage = newTarget(dest)
    await backup(source.db, path.join(stage, 'zhibian.sqlite'))
  } finally {
    source.close()
  }
  const file = path.join(stage, 'zhibian.sqlite')
  const single = new DatabaseSync(file)
  try {
    single.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE')
    if (recovered) {
      const head = single.prepare('SELECT hash FROM events ORDER BY seq DESC LIMIT 1').get()
      ensure(head?.hash === recovered.head, 'STALE_REVISION', 'History advanced during copying. Restart recovery.')
      single.prepare('INSERT OR REPLACE INTO head(id,value) VALUES(1,?)').run(recovered.raw)
    }
  } finally {
    single.close()
  }
  const copy = new Ledger(stage, false, true)
  try {
    const s = copy.read(() => copy.data())
    operator(s, settings, state)
    const checked = integrity(copy)
    const value = {
      format: 'zhibian.backup/1',
      at: utc(),
      project_id: s.project_id,
      workspace_id: s.workspace_id,
      ...checked,
      projection_rebuilt: !!recovered,
      sha256: fileDigest(file),
      bytes: fs.statSync(file).size,
      checkpoint_id: s.last_checkpoint || null,
      latest_capture: s.latest_capture || s.last_checkpoint || null,
    }
    atomicWrite(path.join(stage, 'manifest.json'), canonical(value) + '\n')
    copy.close()
    publish(stage, dest)
    return { ...value, manifest: digest(value), directory: dest }
  } finally {
    copy.close()
  }
}
function verifyBundle(dir, expected) {
  const file = path.join(dir, 'zhibian.sqlite')
  const record = path.join(dir, 'manifest.json')
  for (const f of [file, record]) {
    const stat = fs.lstatSync(f)
    ensure(
      stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1,
      'STATE_CONFLICT',
      'Archive files cannot be links.'
    )
  }
  ensure(
    fs.readdirSync(dir).every((p) => ['manifest.json', 'zhibian.sqlite'].includes(p)),
    'INTEGRITY',
    'Unexpected files in the archive directory.'
  )
  const value = JSON.parse(fs.readFileSync(record, 'utf8'))
  const manifest = digest(value)
  ensure(
    value.format === 'zhibian.backup/1' &&
      (!expected || manifest === expected) &&
      fs.statSync(file).size === value.bytes &&
      fileDigest(file) === value.sha256,
    'INTEGRITY',
    'Backup manifest or file verification failed.'
  )
  return { ...value, manifest }
}
export function useBackup(action, settings) {
  const dir = canonicalPath(required(settings.archive, '--archive'))
  if (action !== 'verify') required(settings.manifest, '--manifest')
  const data = verifyBundle(dir, settings.manifest)
  const l = new Ledger(dir, false, true)
  try {
    const s = l.read(() => l.data())
    operator(s, settings, dir)
    const check = integrity(l)
    ensure(
      data.head === check.head &&
        data.events === s.seq &&
        data.project_id === s.project_id &&
        data.workspace_id === s.workspace_id,
      'INTEGRITY',
      'Archive sequence or project mismatch.'
    )
    if (action === 'verify') return { ...data, valid: true, matched_external_digest: !!settings.manifest }
    if (action === 'fork') return fork(s, dir, settings, data)
    const restore = canonicalPath(required(settings.restore, '--restore'))
    distinctDirs(restore, dir, s.root)
    const checkpoint_id = settings.checkpoint || s.last_checkpoint
    const cp = s.checkpoints[checkpoint_id]
    ensure(cp, 'UNKNOWN_CHECKPOINT', 'Recovery point not found.')
    return restoreCopy(
      l,
      s,
      { checkpoint_id, manifest: cp.manifest, layer: settings.layer || 'working' },
      { restore, root: s.root, state: dir }
    )
  } finally {
    l.close()
  }
}

function fork(s, dir, settings, data) {
  const dest = canonicalPath(required(settings.state, '--state'))
  const root = canonicalPath(required(settings.root, '--root'))
  distinctDirs(root, s.root, dir, dest)
  distinctDirs(dest, s.root, dir)
  const api = createService({ ...settings, root, state: dest, host: 'recovery' })
  const env = api.env
  ensure(s.policy === env.policyHash, 'POLICY_DRIFT', 'Supply the original access and analysis policies.')
  if (env.authenticated)
    ensure(env.admin && env.roles.includes('archivist'), 'ACCESS_DENIED', 'Re-enrollment requires coordinator and archivist roles.')
  const snap = stableScan(root, { ...env, capture: true })
  const source = new Ledger(dir, false, true)
  const checkpoint_id = settings.checkpoint || s.last_checkpoint
  try {
    const cp = s.checkpoints[checkpoint_id]
    ensure(cp, 'UNKNOWN_CHECKPOINT', 'Checkpoint not found.')
    const wanted = source.json(cp.manifest).layers.working
    const actual = new Map(snap.files.map((f) => [f.rel, f.hash]))
    ensure(
      actual.size === wanted.length &&
        wanted.every((x) => actual.get(x.path) === x.hash) &&
        !snap.gaps.length &&
        !snap.excluded.length,
      'RESTORE_MISMATCH',
      'Restore the selected checkpoint into an empty directory and verify the working files byte for byte.'
    )
  } finally {
    source.close()
  }
  const g = analyze(snap, env)
  g.assertions = assertionsFor(env.assertions, snap.files)
  const stage = newTarget(dest)
  const target = path.join(stage, 'zhibian.sqlite')
  fs.copyFileSync(path.join(dir, 'zhibian.sqlite'), target, fs.constants.COPYFILE_EXCL)
  ensure(fileDigest(target) === data.sha256, 'INTEGRITY', 'The backup changed while being copied.')
  const migration = new DatabaseSync(target)
  try {
    migration.exec('PRAGMA trusted_schema=OFF')
    const version = migration.prepare('PRAGMA user_version').get().user_version
    ensure(READABLE_VERSIONS.includes(version), 'UNSUPPORTED_SCHEMA', 'Unknown archive version.')
    if (version !== DATABASE_VERSION) migration.exec('PRAGMA user_version=' + DATABASE_VERSION)
  } finally {
    migration.close()
  }
  const out = new Ledger(stage)
  try {
    const result = out.commit(
      env.actor,
      id('fork'),
      { tool: 'recover', action: 'fork', manifest: data.manifest, checkpoint_id },
      (q) => {
        bindWrite(q, env, 'recover', {})
        const selected = q.checkpoints[checkpoint_id]
        q.origin = {
          project_id: q.project_id,
          workspace_id: q.workspace_id,
          checkpoint_id,
          backup: data.manifest,
          head: data.head,
          last_event: data.events,
          original_baseline: q.initial_ref,
          prior_graph: q.graph_ref,
          excluded: [...new Set([...(q.origin?.excluded || []), ...selected.excluded])],
          gaps: [...new Set([...(q.origin?.gaps || []), ...selected.gaps])],
        }
        q.lineage ??= []
        q.lineage.push({
          ...q.origin,
          checkpoints: Object.fromEntries(
            Object.values(q.checkpoints).map((x) => [x.checkpoint_id, x.manifest])
          ),
        })
        q.project_id = id('project')
        q.workspace_id = id('workspace')
        q.root = root
        q.identity = snap.identity
        q.archive = { mode: 'local', sealed_seq: 0 }
        q.knowledge_lineage = {
          origin_project_id: q.origin.project_id,
          origin_workspace_id: q.origin.workspace_id,
          checkpoint_id,
          backup: data.manifest,
          original_knowledge_rev: q.knowledge_rev || 0,
          restored_snapshot_id: snap.snapshot_id,
          restored_at: utc(),
        }
        for (const claim of Object.values(q.claims || {})) {
          if (['current', 'unverified'].includes(claim.status)) {
            claim.status = 'stale'
            claim.invalidated_by = 'offline recovery'
            claim.invalidated_at = utc()
          }
        }
        for (const item of Object.values(q.knowledge_pages || {}))
          if (!['archived', 'contradicted'].includes(item.status)) item.status = 'stale'
        q.knowledge_seq = (q.knowledge_seq || 0) + 1
        q.knowledge_rev = q.knowledge_seq
        for (const t of Object.values(q.tasks)) {
          t.epoch = ++q.nextEpoch
          t.until = 0
          t.rev++
          t.ack = []
          t.offer = null
          t.owner = null
          t.reserved = false
          t.assigned = null
          t.previous_checkpoint = t.checkpoint || null
          t.previous_baseline = t.baseline_ref
          if (t.status !== 'cancelled') {
            t.status = 'paused'
            t.notes.push('Forked from an offline backup. Reacquire the task and review permissions and uncaptured work.')
            installRequirements(q, t, t.criteria)
          }
        }
        for (const h of Object.values(q.handoffs)) if (h.status === 'offered') h.status = 'invalidated'
        for (const i of Object.values(q.intents))
          if (['prepared', 'staged'].includes(i.status)) i.status = 'archived'
        for (const e of Object.values(q.evidence)) {
          if (!e.revoked && !e.invalidated && e.result === 'pass')
            staleEvidence(q, q.tasks[e.task], e, 'Offline recovery verification')
        }
        restoreRemovalChecks(q)
        refreshRetirements(q)
        invalidateReviews(q)
        refreshRisks(q)
        const previous = out.json(q.graph_ref)
        const excluded = new Set(selected.excluded)
        const omitted = Object.keys(previous.nodes).filter(
          (k) =>
            !Object.hasOwn(g.nodes, k) &&
            (excluded.has(k) || ['restricted', 'metadata', 'unreadable'].includes(previous.nodes[k].scope))
        )
        for (const k of omitted) delete previous.nodes[k]
        if (omitted.length) {
          const hidden = new Set(omitted)
          previous.edges = previous.edges.filter((e) => !hidden.has(e.from) && !hidden.has(e.to))
          q.origin.excluded = [...new Set([...q.origin.excluded, ...omitted])]
          preserveOmittedWork(q, omitted)
        }
        const diff = changes(previous, g)
        let reconciliation_task = null
        if (diff.roots.length) {
          const assigned = createTask(
            q,
            { goal: 'Review differences between the chosen checkpoint and the latest archive', criteria: ['Check the recovery point, retained files and pending work'] },
            env,
            g
          )
          const task = q.tasks[assigned.task_id]
          task.owner = null
          task.until = 0
          task.status = 'paused'
          task.next = 'Confirm the recovery point and exclusions before reviewing historical changes.'
          reconciliation_task = task.task_id
          q.graph_ref = out.save(previous)
          appendDelta(q, previous, g, task, 'recovery', 'Offline recovery differences', out, { recovery: true })
        }
        q.current = g.snapshot_id
        q.graph_version = g.graph_version
        q.graph_ref = out.save(g)
        const cp = checkpoint(out, snap, q, null, env, { reason: 'Rebuild the workspace after restoring the working files' })
        q.current_checkpoint = cp.checkpoint_id
        q.initial_checkpoint = cp.checkpoint_id
        q.initial = g.snapshot_id
        q.initial_ref = q.graph_ref
        for (const t of Object.values(q.tasks)) {
          t.baseline = g.snapshot_id
          t.baseline_ref = q.graph_ref
          t.checkpoint = cp.checkpoint_id
        }
        q.protected = snap.files.map((f) => f.rel)
        return {
          project_id: q.project_id,
          workspace_id: q.workspace_id,
          origin: q.origin,
          reconciliation_task,
          checkpoint_id: cp.checkpoint_id,
          previous_authorizations: false,
          production_permitted: false,
        }
      },
      eventSession(env)
    )
    integrity(out)
    out.close()
    publish(stage, dest)
    return result
  } finally {
    out.close()
  }
}
