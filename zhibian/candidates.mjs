import fs from 'node:fs'
import path from 'node:path'
import {
  id,
  ensure,
  distinct,
  required,
  utc,
  projectPath,
  digest,
  sensitiveText,
  canonicalPath,
  fileAt,
} from './common.mjs'
import { hasRole, person } from './authority.mjs'
import { matches, evaluate } from './tracking.mjs'
import { ensureWriter, checkScope, active } from './tasks.mjs'
import { assertionsFor } from './assertions.mjs'
import { excludedPath } from './snapshot.mjs'
import { changes, analyze } from './analysis.mjs'
import { makeRecord, eventSession } from './records.mjs'
import { restoreCopy, checkOutput } from './archive.mjs'

function keyOf(a) {
  const key = required(a.effect_key, 'effect_key', 160)
  ensure(/^[\w.:-]+$/.test(key) && !Object.hasOwn(Object.prototype, key), 'INVALID_INPUT', '效果键格式无效')
  return key
}
function scope(t, s, paths, g) {
  ensure(paths.length && t.scope.length, 'OUT_OF_SCOPE', '隔离试作需要明确的任务写入范围')
  checkScope(s, t, paths)
  for (const p of paths) {
    ensure(
      t.scope.some((k) => matches(k, p)),
      'OUT_OF_SCOPE',
      '对象超出工作单范围'
    )
    ensure(
      !excludedPath(p, s.excluded_paths) &&
        (!s.protected.includes(p) ||
          (s.adoptions || []).some(
            (x) =>
              x.task === t.task_id &&
              x.owner === t.owner &&
              x.epoch === t.epoch &&
              x.rev === t.rev &&
              x.authority === s.grantHash &&
              x.snapshot === g.snapshot_id &&
              x.files.some((f) => f.path === p && f.hash === g.nodes[p]?.hash)
          )) &&
        (!Object.hasOwn(g.nodes, p) || g.nodes[p].scope === 'text'),
      'PROTECTED_WRITE',
      '原有工作、受限内容或非文本目标受保护'
    )
  }
  ensure(
    !t.blockedBy.some((k) => s.tasks[k].status !== 'done') && t.status === 'active',
    'NOT_READY',
    '任务尚未就绪'
  )
}
function intentFor(s, t, a, g) {
  const item = s.intents[a.change_id]
  ensure(
    item && item.task === t.task_id && item.effect_key === keyOf(a),
    'EFFECT_CONFLICT',
    '变更号与效果键不对应'
  )
  ensure(
    item.baseline === g.snapshot_id && item.epoch === t.epoch && item.revision === t.rev,
    'STALE_REVISION',
    '基线、要求或持有权已变化'
  )
  scope(t, s, item.paths, g)
  return item
}
function makeOverlay(snap, g, edits, env) {
  const files = new Map(snap.files.map((f) => [f.rel, f]))
  const touched = new Set()
  for (const edit of edits) {
    const p = projectPath(edit.path)
    const key = process.platform === 'win32' ? p.normalize('NFC').toLowerCase() : p
    ensure(!touched.has(key), 'WRITE_CONFLICT', '候选有重叠写入', { path: p })
    touched.add(key)
    if (edit.content === null) {
      ensure(files.delete(p), 'UNKNOWN_PATH', '不能删除不存在的对象')
    } else {
      ensure(
        typeof edit.content === 'string' && !edit.content.includes('\0') && !sensitiveText(edit.content),
        'SENSITIVE_DATA',
        '候选只支持授权文本'
      )
      const hash = digest(edit.content)
      ensure(files.get(p)?.hash !== hash, 'NO_CHANGE', '候选内容与基线相同')
      files.set(p, {
        rel: p,
        hash,
        mode: files.get(p)?.mode || 0o644,
        size: Buffer.byteLength(edit.content),
        content: edit.content,
        scope: 'text',
      })
    }
  }
  const all = new Set(),
    directories = new Set()
  for (const rel of files.keys()) {
    const value = process.platform === 'win32' ? rel.normalize('NFC').toLowerCase() : rel
    ensure(!all.has(value), 'PATH_CONFLICT', '存在同名路径')
    all.add(value)
    let p = path.posix.dirname(value)
    while (p !== '.' && p !== '/' && !directories.has(p)) {
      directories.add(p)
      p = path.posix.dirname(p)
    }
  }
  for (const p of directories) ensure(!all.has(p), 'PATH_CONFLICT', '候选目录与文件冲突')
  const flat = [...files.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const snapshot_id = digest([g.snapshot_id, flat.map((f) => [f.rel, f.hash, f.mode])])
  const combined = analyze({ ...snap, files: flat, snapshot_id }, { ...env, cache: new Map() })
  const delta = changes(g, combined)
  const assertions = assertionsFor(env.assertions, flat)
  const status = assertions.some((x) => x.status === 'incompatible')
    ? 'block'
    : assertions.some((x) => x.status === 'unknown') || delta.incomplete || combined.gaps.length
      ? 'unknown'
      : 'pass'
  return {
    snapshot_id,
    assertions,
    status,
    delta,
    gaps: combined.gaps,
    scope: 'static_candidate',
    production_permitted: false,
  }
}
function prepare(s, t, a, env, g, l) {
  const paths = distinct((a.paths || []).map(projectPath))
  scope(t, s, paths, g)
  const key = keyOf(a)
  ensure(
    !Object.values(s.intents).some((x) => x.effect_key === key) && !s.effects[key],
    'EFFECT_CONFLICT',
    '效果键已保留，请先核对历史'
  )
  const change_id = id('change')
  const origin = s.checkpoints[s.current_checkpoint]
  ensure(origin && origin.snapshot_id === g.snapshot_id, 'NOT_READY', '基线缺少可用检查点')
  const item = {
    change_id,
    task: t.task_id,
    epoch: t.epoch,
    revision: t.rev,
    feature_id: required(a.feature_id, 'feature_id'),
    paths,
    effect_key: key,
    actor: env.actor,
    reason: required(a.reason, 'reason'),
    expected: required(a.expected, 'expected'),
    baseline: g.snapshot_id,
    at: utc(),
    before: origin.checkpoint_id,
    status: 'prepared',
    type: a.change_type || 'modify',
    retirement: a.retirement || null,
  }
  s.intents[change_id] = item
  l.attach(
    makeRecord(s, t, a, env, g, {
      change_id,
      type: item.type,
      stage: 'prepared',
      outcome: 'pending',
      before: origin,
      scope: '隔离候选意图',
    })
  )
  return {
    change_id,
    effect_key: key,
    feature_id: item.feature_id,
    baseline: g.snapshot_id,
    before_checkpoint: item.before,
    status: 'prepared',
  }
}

export function prepareOrStage(s, t, a, env, snap, g, l, basis) {
  ensureWriter(t, a, env)
  if (t.constraints.length && a.action !== 'cancel') {
    const current = t.instructions.filter((x) => x.status === 'active')
    ensure(
      current.every((x) => t.ack.includes(x.id)),
      'CONTEXT_UNREAD',
      '请在准备候选前核实当前约束'
    )
  }
  ensure(a.basis === basis && s.current === g.snapshot_id, 'STALE_REVISION', '请刷新实际变更和工作单依据')
  if (a.action === 'prepare') return prepare(s, t, a, env, g, l)
  const item = intentFor(s, t, a, g)
  if (a.action === 'cancel') {
    ensure(!s.effects[item.effect_key], 'EFFECT_CONFLICT', '已签发效果，先进行对账')
    item.status = 'cancelled'
    return { change_id: item.change_id, status: item.status }
  }
  ensure(a.action === 'stage' && item.status === 'prepared', 'NOT_READY', '需先保留一份新的变更意图')
  ensure(
    Array.isArray(a.files) && a.files.length === item.paths.length,
    'OUT_OF_SCOPE',
    '请逐项提供意图内的完整文本或删除标记'
  )
  const edits = a.files.map((f) => ({ path: projectPath(f.path), content: f.content }))
  ensure(
    edits.every((x) => item.paths.includes(x.path)),
    'OUT_OF_SCOPE',
    '与登记对象不一致'
  )
  if (edits.some((x) => x.content === null)) {
    ensure(
      item.retirement?.consumer_check &&
        item.retirement?.data &&
        item.retirement?.last_good &&
        item.type === 'delete',
      'MISSING_RETIREMENT',
      '请先登记退役理由、原版、消费者和数据处置'
    )
  }
  const result = makeOverlay(snap, g, edits, env)
  const candidate_id = 'candidate-' + digest([item.change_id, result.snapshot_id])
  item.candidate_id = candidate_id
  item.edits = l.save(edits)
  item.status = 'staged'
  item.subject = result.snapshot_id
  item.preflight = result.status
  item.author = env.actor
  item.person = env.person
  t.authorPeople = distinct([...(t.authorPeople || []), env.person])
  t.contributors = distinct([...t.contributors, env.actor])
  const response = { ...result, change_id: item.change_id, candidate_id, feature_id: item.feature_id }
  l.attach(
    makeRecord(s, t, { ...a, ...item }, env, g, {
      type: item.type,
      stage: 'prepared',
      outcome: 'pending',
      objectResult: 'pending',
      change: result.delta,
      change_id: item.change_id,
      before: s.checkpoints[item.before],
      candidate: result.snapshot_id,
      scope: '隔离候选预演',
    })
  )
  return response
}

export function combination(s, a, snap, g, env, l) {
  const ids = distinct(a.candidate_ids || []).sort()
  ensure(ids.length >= 2 && ids.length <= 32, 'INVALID_INPUT', '请指定 2 到 32 个候选')
  const byId = new Map(Object.values(s.intents).map((c) => [c.candidate_id, c]))
  const selected = ids.map((k) => byId.get(k))
  for (const c of selected) {
    ensure(c && ['staged', 'committed'].includes(c.status), 'NOT_READY', '候选无效或已撤回')
    const t = s.tasks[c.task]
    ensure(
      c.baseline === g.snapshot_id &&
        g.snapshot_id === s.current &&
        t.epoch === c.epoch &&
        t.rev === c.revision &&
        active(t),
      'STALE_REVISION',
      '组合前主线或任务已改变'
    )
    scope(t, s, c.paths, g)
  }
  const edits = selected.flatMap((c) => l.json(c.edits))
  const result = makeOverlay(snap, g, edits, env)
  const combination_id =
    'combo-' + digest([g.snapshot_id, ids, result.snapshot_id, env.policyHash, s.knowledge_rev])
  return {
    ...result,
    combination_id,
    baseline: g.snapshot_id,
    candidates: ids,
    tasks: distinct(selected.map((c) => c.task)),
  }
}
function combinedBasis(s, result, env) {
  const bindings = result.tasks.map((k) => {
    const t = s.tasks[k]
    return [
      t.task_id,
      t.rev,
      t.epoch,
      t.owner,
      t.contributors,
      t.criteria,
      t.scope,
      t.resources,
      t.reviewers,
      t.team_id ? s.teams[t.team_id]?.team_rev : 0,
    ]
  })
  return digest([
    result.combination_id,
    result.snapshot_id,
    s.policy,
    s.knowledge_rev,
    s.grantHash,
    env.grant?.hash,
    s.impact_seq,
    s.risk_seq,
    s.review_seq,
    bindings,
  ])
}
function checkedCombination(s, a, snap, g, env, l) {
  const row = s.integrations?.[a.combination_id]
  ensure(row && row.review_basis === a.review_basis, 'STALE_REVISION', '请先核对组合的最新预演回执')
  const result = combination(s, { candidate_ids: row.candidates }, snap, g, env, l)
  ensure(
    result.status === 'pass' &&
      result.combination_id === row.id &&
      combinedBasis(s, result, env) === row.review_basis,
    'STALE_REVISION',
    '组合依据、权限、工作单或契约已变化'
  )
  return row
}
function eligible(s, row, env, who) {
  const identity = person(env, who)
  ensure(
    env.authenticated && identity && hasRole(env, who, 'reviewer'),
    'ACCESS_DENIED',
    '组合复核需要独立凭据和复核角色'
  )
  for (const key of row.tasks) {
    const t = s.tasks[key]
    ensure(
      (!t.team_id || s.teams[t.team_id].members.includes(who)) &&
        (!t.reviewers.length || t.reviewers.includes(who)),
      'ACCESS_DENIED',
      '不在所有关联任务的复核范围内'
    )
    ensure(
      !t.authorPeople?.includes(identity) &&
        ![t.owner, ...t.contributors].some((x) => x === who || person(env, x) === identity),
      'SELF_REVIEW',
      '组合的实现者和共同作者需要回避'
    )
  }
  return identity
}
export function reviewCombined(s, a, snap, g, env, l) {
  const row = checkedCombination(s, a, snap, g, env, l)
  const identity = eligible(s, row, env, env.actor)
  const { domain, verdict } = a
  ensure(
    row.domains.includes(domain) && ['approve', 'reject', 'revoke'].includes(verdict),
    'INVALID_INPUT',
    '须指定审核领域和结论'
  )
  const votes = row.votes.filter((x) => x.status !== 'superseded')
  const prior = votes.find((x) => x.domain === domain && x.person === identity)
  if (verdict === 'revoke') {
    ensure(
      prior?.id === a.review_id && prior?.status === 'approve' && prior.actor === env.actor,
      'ACCESS_DENIED',
      '只能撤销本人已确认的批准'
    )
  } else if (verdict === 'approve') {
    ensure(
      !votes.some((x) => x.person === identity && x.domain !== domain && x.status === 'approve'),
      'DISTINCT_REVIEWER',
      '不同领域需要不同复核人'
    )
    if (prior?.status === 'reject')
      ensure(a.resolves?.includes(prior.id), 'UNRESOLVED_DISPUTE', '请明确已解决的原拒绝项')
  }
  if (prior) prior.status = 'superseded'
  const vote = {
    id: id('opinion'),
    domain,
    status: verdict,
    verdict,
    actor: env.actor,
    person: identity,
    at: utc(),
    seq: s.seq,
    scope: row.id,
    basis: row.review_basis,
    artifact: required(a.artifact_ref, 'artifact_ref'),
    detail: required(a.detail, 'detail'),
    replaces: prior?.id || null,
  }
  row.votes.push(vote)
  return { combination_id: row.id, review_id: vote.id, verdict, domain, production_permitted: false }
}

export function queueCombination(s, a, snap, g, env, l) {
  const result = combination(s, a, snap, g, env, l)
  ensure(a.combination_id === result.combination_id, 'STALE_REVISION', '请先核查同一组合的预演结果')
  s.integrations ??= {}
  const key = result.combination_id
  const basis = combinedBasis(s, result, env)
  if (a.action === 'record') {
    const old = s.integrations[key]
    if (!old || old.review_basis !== basis) {
      const row = {
        id: key,
        seq: s.seq,
        owner: env.actor,
        at: utc(),
        ref: l.save(result),
        status: result.status,
        review_basis: basis,
        tasks: result.tasks,
        candidates: result.candidates,
        domains: ['contract', 'recovery'],
        votes: [],
      }
      if (old) {
        row.previous = l.save(old)
        // A later review cycle preserves the unresolved objections for this exact content.
        row.votes = old.votes.filter((v) => v.status === 'reject')
      }
      s.integrations[key] = row
    }
    if (result.status !== 'pass')
      for (const task of result.tasks) {
        const notices = s.tasks[task].notices
        if (!notices.some((n) => n.id === key)) notices.push({ id: key, path: '组合检查 ' + result.status })
      }
    return { ...result, review_basis: basis, domains: s.integrations[key].domains }
  }
  ensure(a.action === 'assemble' && !env.strict, 'ACCESS_DENIED', '严格保留或正式合入权限未开放')
  required(a.reason, 'reason')
  const row = checkedCombination(s, a, snap, g, env, l)
  const approved = row.votes.filter(
    (v) => v.status === 'approve' && v.basis === basis && eligible(s, row, env, v.actor) === v.person
  )
  ensure(
    !row.votes.some((v) => v.status === 'reject') &&
      row.domains.every((d) => approved.some((v) => v.domain === d)) &&
      distinct(approved.map((v) => v.person)).length >= row.domains.length,
    'REVIEW_REQUIRED',
    '需要独立的契约与恢复复核，且争议已解决'
  )
  const gate = evaluate(s, g, null, { integrity: l.audit().valid })
  ensure(
    gate.status === 'pass' || (gate.status === 'warn' && gate.open_risks.length === 0),
    'BLOCK',
    '组合尚有未结复核',
    gate.reasons
  )
  if (!row.output) {
    const edits = result.candidates.flatMap((k) =>
      l.json(Object.values(s.intents).find((c) => c.candidate_id === k).edits)
    )
    row.output = isolatedManifest(
      s,
      l,
      { subject: result.snapshot_id, before: s.current_checkpoint, task: null },
      edits,
      g
    )
    s.checkpoints[row.output.checkpoint_id].scope = 'isolated_combination'
  }
  return {
    ...row.output,
    combination_id: key,
    snapshot_id: result.snapshot_id,
    approvals: approved.map((v) => v.id),
    scope: 'isolated_combination',
    production_permitted: false,
  }
}

function isolatedManifest(s, l, c, edits, g) {
  const cp = s.checkpoints[c.before]
  const source = l.json(cp.manifest)
  const copy = new Map(source.layers.working.map((row) => [row.path, row]))
  for (const { path: p, content } of edits) {
    if (content === null) copy.delete(p)
    else {
      const bytes = Buffer.from(content)
      copy.set(p, { path: p, hash: l.put(bytes), mode: g.nodes[p]?.mode || 0o644, size: bytes.length })
    }
  }
  const entries = [...copy.values()]
  const manifest = l.save({
    schema: 1,
    project_id: s.project_id,
    snapshot_id: c.subject,
    layers: { working: entries },
  })
  const checkpoint_id = id('candidate-cp')
  s.checkpoints[checkpoint_id] = {
    checkpoint_id,
    seq: s.seq,
    manifest,
    scope: 'isolated_copy',
    task_id: c.task,
    snapshot_id: c.subject,
    files: entries.length,
    bytes: entries.reduce((n, f) => n + f.size, 0),
    at: utc(),
    excluded: cp.excluded,
    gaps: cp.gaps,
    layers: { working: entries.length },
  }
  return { checkpoint_id, manifest }
}
// Store the full intended output before materialization. Only reconcile can resolve a lost reply.
export function applyIsolated(l, env, req, snap, g, validate) {
  const a = req,
    op = a.op_id,
    key = keyOf(a)
  const destFor = (c) => {
    ensure(
      env.sandbox && !env.strict,
      'ACCESS_DENIED',
      '请指定外置隔离试作目录。严格保留策略下不允许未封存试作'
    )
    ensure(canonicalPath(env.sandbox) === env.sandbox, 'OUT_OF_SCOPE', '隔离目录发生变化')
    return fileAt(env.sandbox, c.candidate_id)
  }
  if (a.action === 'apply') {
    const begin = 'internal-intent-' + digest(op)
    const intent = l.commit(
      env.actor,
      begin,
      { ...a, action: 'materialize_intent', op_id: begin, requested_op: op },
      (s) => {
        const t = validate(s)
        ensureWriter(t, a, env)
        const c = intentFor(s, t, a, g)
        ensure(!s.effects[key], 'EFFECT_CONFLICT', '效果已启动，请先核对原操作号')
        ensure(
          c.candidate_id === a.candidate_id && c.status === 'staged' && g.snapshot_id === s.current,
          'STALE_REVISION',
          '候选已失效'
        )
        const dest = destFor(c)
        ensure(!fs.existsSync(dest), 'EXISTS', '隔离目标已存在')
        const edits = l.json(c.edits)
        const result = makeOverlay(snap, g, edits, env)
        ensure(result.snapshot_id === c.subject && result.status === 'pass', 'BLOCK', '候选复算未通过')
        const cp = isolatedManifest(s, l, c, edits, g)
        const effect = {
          ...cp,
          op_id: op,
          request_digest: digest(a),
          effect_key: key,
          effect: 'local',
          state: 'pending',
          change_id: c.change_id,
          candidate_id: c.candidate_id,
          task: c.task,
          description: c.reason,
          destination: digest(dest),
          at: utc(),
        }
        s.effects[key] = effect
        return effect
      },
      eventSession(env)
    )
    if (intent.replayed) {
      const saved = l.replay(op, a)
      if (saved) return saved
      ensure(false, 'EFFECT_UNKNOWN', '效果已签发，请执行 reconcile，禁止盲目重做')
    }
    const s = l.read(() => l.data())
    const c = s.intents[a.change_id]
    const dest = destFor(c)
    if (env.beforeMaterialize) env.beforeMaterialize()
    try {
      restoreCopy(l, s, intent, { ...env, restore: dest })
    } catch {
      /* Read back even if the write failed after the final rename. */
    }
    if (env.afterMaterialize) env.afterMaterialize()
  }
  return l.commit(
    env.actor,
    op,
    a,
    (s) => {
      const task = validate(s)
      const c = s.intents[a.change_id]
      const effect = s.effects[key]
      ensure(
        c &&
          task &&
          c.task === task.task_id &&
          effect?.candidate_id === c.candidate_id &&
          c.effect_key === key &&
          a.candidate_id === c.candidate_id,
        'EFFECT_CONFLICT',
        '与原效果键或任务不符'
      )
      ensure(
        env.actor === c.actor || env.admin || env.actor === task.owner,
        'ACCESS_DENIED',
        '请由任务责任人核对'
      )
      const dest = destFor(c)
      ensure(effect.destination === digest(dest), 'OUT_OF_SCOPE', '隔离路径与既有记录不符')
      effect.state = checkOutput(dest, l, effect.manifest)
      effect.checked_at = utc()
      c.status = effect.state
      const info = { ...a, ...c, op_id: op }
      const record = makeRecord(s, task, info, env, g, {
        type: c.type,
        stage: effect.state === 'unknown' ? 'effect_unknown' : 'reconciled',
        outcome: effect.state === 'unknown' ? 'unknown' : 'verified',
        before: s.checkpoints[c.before],
        after: s.checkpoints[effect.checkpoint_id],
        candidate: c.subject,
        change_id: c.change_id,
        scope: '仅隔离目录副本字节',
      })
      l.attach(record)
      return {
        ...effect,
        feature_id: c.feature_id,
        source_op: effect.op_id,
        scope: 'isolated_copy',
        production_permitted: false,
      }
    },
    eventSession(env)
  )
}
