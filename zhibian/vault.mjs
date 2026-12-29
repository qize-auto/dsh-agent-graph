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
      '请提供互相独立的工程、状态、归档和恢复目录'
    )
  }
}
function newTarget(dest) {
  ensure(!fs.existsSync(dest), 'EXISTS', '目标已存在，请指定新目录')
  return fs.mkdtempSync(path.join(path.dirname(dest), '.zhibian-partial-'))
}
function publish(stage, dest) {
  ensure(!fs.existsSync(dest), 'EXISTS', '目标已有其他内容，临时副本保留')
  fs.renameSync(stage, dest)
}
export function operator(s, settings, state) {
  const env = { ...settings, state, root: s.root, actor: settings.identity || 'local' }
  authenticate(env)
  ensure(
    env.binding === (s.authority || 'shared-local') &&
      (!env.authenticated || env.roles.includes('archivist')),
    'ACCESS_DENIED',
    '请使用该项目的恢复管理凭据'
  )
  checkAuthority(s, env, false)
}
function integrity(l) {
  const a = l.audit()
  ensure(a.valid, 'INTEGRITY', '账本或原件校验失败', a.failures)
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
    ensure(s.project_id, 'NOT_ENROLLED', '项目尚未登记')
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
      ensure(head?.hash === recovered.head, 'STALE_REVISION', '复制过程中历史已前进，请重新执行恢复')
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
      '归档文件不能为链接'
    )
  }
  ensure(
    fs.readdirSync(dir).every((p) => ['manifest.json', 'zhibian.sqlite'].includes(p)),
    'INTEGRITY',
    '归档目录含不明附加文件'
  )
  const value = JSON.parse(fs.readFileSync(record, 'utf8'))
  const manifest = digest(value)
  ensure(
    value.format === 'zhibian.backup/1' &&
      (!expected || manifest === expected) &&
      fs.statSync(file).size === value.bytes &&
      fileDigest(file) === value.sha256,
    'INTEGRITY',
    '备份清单或文件校验未通过'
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
      '归档序号或项目不一致'
    )
    if (action === 'verify') return { ...data, valid: true, matched_external_digest: !!settings.manifest }
    if (action === 'fork') return fork(s, dir, settings, data)
    const restore = canonicalPath(required(settings.restore, '--restore'))
    distinctDirs(restore, dir, s.root)
    const checkpoint_id = settings.checkpoint || s.last_checkpoint
    const cp = s.checkpoints[checkpoint_id]
    ensure(cp, 'UNKNOWN_CHECKPOINT', '未找到恢复点')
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
  ensure(s.policy === env.policyHash, 'POLICY_DRIFT', '请提供原权限和分析规则')
  if (env.authenticated)
    ensure(env.admin && env.roles.includes('archivist'), 'ACCESS_DENIED', '重新登记需要协调者和恢复角色')
  const snap = stableScan(root, { ...env, capture: true })
  const source = new Ledger(dir, false, true)
  const checkpoint_id = settings.checkpoint || s.last_checkpoint
  try {
    const cp = s.checkpoints[checkpoint_id]
    ensure(cp, 'UNKNOWN_CHECKPOINT', '找不到检查点')
    const wanted = source.json(cp.manifest).layers.working
    const actual = new Map(snap.files.map((f) => [f.rel, f.hash]))
    ensure(
      actual.size === wanted.length &&
        wanted.every((x) => actual.get(x.path) === x.hash) &&
        !snap.gaps.length &&
        !snap.excluded.length,
      'RESTORE_MISMATCH',
      '请先将指定检查点恢复到空目录，核对工作层每一个字节'
    )
  } finally {
    source.close()
  }
  const g = analyze(snap, env)
  g.assertions = assertionsFor(env.assertions, snap.files)
  const stage = newTarget(dest)
  const target = path.join(stage, 'zhibian.sqlite')
  fs.copyFileSync(path.join(dir, 'zhibian.sqlite'), target, fs.constants.COPYFILE_EXCL)
  ensure(fileDigest(target) === data.sha256, 'INTEGRITY', '复制备份时发生变化')
  const migration = new DatabaseSync(target)
  try {
    migration.exec('PRAGMA trusted_schema=OFF')
    const version = migration.prepare('PRAGMA user_version').get().user_version
    ensure(READABLE_VERSIONS.includes(version), 'UNSUPPORTED_SCHEMA', '未知归档版本')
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
            t.notes.push('由离线备份另建现场。需重新领取并复核授权和未捕获工作。')
            installRequirements(q, t, t.criteria)
          }
        }
        for (const h of Object.values(q.handoffs)) if (h.status === 'offered') h.status = 'invalidated'
        for (const i of Object.values(q.intents))
          if (['prepared', 'staged'].includes(i.status)) i.status = 'archived'
        for (const e of Object.values(q.evidence)) {
          if (!e.revoked && !e.invalidated && e.result === 'pass')
            staleEvidence(q, q.tasks[e.task], e, '离线恢复重验')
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
            { goal: '复核所选恢复点与最新归档之间的差异', criteria: ['核对恢复时点、保留内容和未完成事项'] },
            env,
            g
          )
          const task = q.tasks[assigned.task_id]
          task.owner = null
          task.until = 0
          task.status = 'paused'
          task.next = '先确认恢复时点及未包含的内容，再复核历史差异。'
          reconciliation_task = task.task_id
          q.graph_ref = out.save(previous)
          appendDelta(q, previous, g, task, 'recovery', '离线恢复差异', out, { recovery: true })
        }
        q.current = g.snapshot_id
        q.graph_version = g.graph_version
        q.graph_ref = out.save(g)
        const cp = checkpoint(out, snap, q, null, env, { reason: '恢复工作层后重建现场' })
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
