import { distinct, digest, ensure, id, required, utc, VERSION } from './common.mjs'
import { invalidateReviews, matches } from './tracking.mjs'
import { active, checkScope } from './tasks.mjs'
import { person } from './authority.mjs'

export function eventSession(env) {
  return {
    run_id: env.run,
    authority: env.binding,
    identity: env.authenticated ? 'credential' : 'label',
    person: env.person,
    host: env.host || 'service',
    version: VERSION,
    policy_revision: env.grant?.revision || null,
  }
}
export function updateFeature(s, t, a, type, objectPaths) {
  const key = a.feature_id || 'feature-' + t.task_id
  const f = (s.features[key] ??= {
    id: key,
    display_name: a.feature_name || t.goal,
    former_names: [],
    lifecycle: 'unknown',
    entries: [],
    paths: [],
  })
  if (a.feature_name && f.display_name !== a.feature_name) {
    f.former_names = distinct([...f.former_names, f.display_name])
    f.display_name = a.feature_name
  }
  f.lifecycle =
    { delete: 'removed', restore: 'restored', add: 'active', disable: 'disabled', deprecate: 'deprecated' }[
      type
    ] || (f.lifecycle === 'unknown' ? 'active' : f.lifecycle)
  f.paths = distinct([...f.paths, ...objectPaths])
  f.entries.push({
    seq: s.seq,
    task_id: t.task_id,
    op_id: a.op_id,
    type,
    name: f.display_name,
    lifecycle: f.lifecycle,
  })
  return f
}
export function makeRecord(s, t, a, env, g, options = {}) {
  const { change, feature, prior, stage } = options
  const type = options.type || 'modify'
  const fid = feature?.id || prior?.feature_id || a.feature_id || 'feature-' + t.task_id
  const featureInfo = feature || s.features[fid]
  const entries = change?.initial || []
  const now = utc()
  const evidence = Object.values(s.evidence).filter((e) => e.task === t.task_id)
  const risks = Object.values(s.issues).filter((r) => r.task === t.task_id)
  const known = risks
    .filter((r) => r.category === 'security' && !['not_affected', 'verified'].includes(r.status))
    .map((r) => r.id)
  const opened = (change?.opened || []).map((k) => s.obligations[k]).filter(Boolean)
  const retire = a.retirement || {}
  const who = env.authenticated ? 'verified' : 'unverified'
  const cp = options.before,
    after = options.after
  const parties = Object.values(s.reviews).filter((r) => r.task === t.task_id)
  const candidate = options.candidate
  return {
    schema_version: '1.0',
    record_kind: 'imported',
    project_id: s.project_id,
    workspace_id: s.workspace_id,
    task_id: t.task_id,
    feature_id: fid,
    change_id: options.change_id || change?.id || prior?.change_id || a.change_id || id('change'),
    parent_change_id: options.parent || null,
    op_id: a.op_id,
    seq: s.seq,
    event_id: id('event'),
    previous_event_digest: null,
    occurred_at: options.observed ? null : now,
    observed_at: now,
    recorded_at: now,
    event_type: stage || 'imported',
    change_type: type,
    feature: {
      display_name: featureInfo?.display_name || a.feature_name || t.goal,
      former_names: featureInfo?.former_names || [],
      lifecycle: featureInfo?.lifecycle || 'planned',
    },
    who: {
      requester: a.requirement_ref || t.instructions[0].id,
      authorization_ref: env.binding,
      principal: env.actor,
      run_id: env.run,
      host: env.host || 'service',
      tool_version: VERSION,
      identity_level: who,
      contributors: t.contributors,
      reviewers: distinct(parties.map((x) => x.reviewer)),
      integrator: null,
    },
    why: {
      requirement_ref: a.requirement_ref || t.instructions[0].id,
      reason: a.reason || a.detail || t.goal,
      expected: a.expected || t.goal,
      limits: distinct([
        ...t.constraints,
        options.observed ? 'Verify the observer and the editor independently' : 'Local external records and isolated candidates only',
      ]),
    },
    target: {
      subject_id: candidate || g.snapshot_id,
      kind: candidate ? 'candidate' : 'workspace',
      environment: 'local',
    },
    objects: entries.map((x) => ({
      object_id: digest([s.workspace_id, x.path, x.before, x.layer || 'working']),
      action: { added: 'create', deleted: 'delete', modified: 'modify' }[x.type] || 'external',
      old_path: x.type === 'added' ? null : x.path,
      new_path: x.type === 'deleted' ? null : x.path,
      before_ref: x.before || null,
      after_ref: x.after || null,
      delta: (x.layer || 'working') + ' ' + x.type + ' ' + x.path,
      result: options.objectResult || 'applied',
    })),
    operational_outcome: options.outcome || 'recorded',
    confirmation_scope: options.scope || 'Local observation. Authorship has not been independently verified.',
    impact: {
      root_refs: change?.roots || [],
      dependents: distinct(opened.map((x) => x.object)),
      open_causes: distinct(opened.flatMap((x) => x.remaining.map((c) => c.id))),
      coverage_gaps: distinct(g.gaps.map((x) => x.kind + ' ' + x.path)),
    },
    evidence: evidence.map((e) => ({
      id: e.id,
      subject_id: e.snapshot_id,
      claim: e.claim,
      method: e.method,
      result: e.revoked || e.invalidated ? 'invalidated' : e.result === 'note' ? 'unknown' : e.result,
      artifact_ref: e.id,
      limit: 'Recorded evidence ' + e.environment,
    })),
    security: {
      assessment: known.length ? 'findings' : 'not_checked',
      scope: 'Registered task and environment',
      method: 'Associated issue',
      limits: 'No comprehensive security review performed',
      evidence_ids: [],
      finding_ids: known,
    },
    residual: risks.map((r) => ({
      risk_id: r.id,
      category: r.category,
      impact_status: r.impact_status,
      treatment: r.treatment,
      severity: r.severity,
      scope: r.scope,
      owner: r.owner,
      due_or_trigger: r.due || 'Before the next delivery',
      next_action: r.next,
      proof_refs: r.proof_refs,
    })),
    retirement:
      type === 'delete'
        ? {
            last_good_ref: cp?.manifest || retire.last_good || 'unknown',
            previous_feature_version: change?.before || 'unknown',
            replacement: retire.replacement || 'unknown',
            consumer_check: retire.consumer_check || 'pending',
            residual_data: retire.data || 'unknown',
            approved_by: 'unknown',
            effective_scope: retire.scope || 'Local workspace',
            restore_conditions: retire.restore_conditions || 'Verify the original manifest and rehearse in an isolated directory',
          }
        : null,
    recovery: {
      before_manifest: cp?.manifest || null,
      after_manifest: after?.manifest || null,
      data_checkpoint: a.data_checkpoint || 'unknown',
      prerequisites: ['External ledger and authorized objects'],
      procedure: a.rollback || 'Preview with recover before restoring an isolated copy',
      stop_if: 'Missing manifest, mismatched content or unverified scope',
      drill_ref: null,
      classification: cp ? 'available_unverified' : 'reference_only',
    },
    supersedes: prior ? [prior.event_id] : [],
    correction_reason: prior ? a.reason : null,
    protection: {
      required: 'import_only',
      policy_version: s.policy,
      sensitivity: 'internal',
      receipt_lookup: a.op_id,
    },
  }
}

export function trace(l, a) {
  const events = l.history({
    op_id: a.lookup_op,
    task_id: a.task_id,
    feature_id: a.feature_id,
    after: a.after,
    through: a.through,
    limit: a.limit,
    records: true,
  })
  const records = events.items.map((e) => {
    const r = l.json(e.record_ref)
    ensure(
      r.seq === e.seq && e.op_id === r.op_id && r.previous_event_digest === e.previous,
      'INTEGRITY',
      'The standard record differs from the original event.'
    )
    return r
  })
  return { records, next: events.next, total: events.total }
}
export function amend(l, s, t, a, env, g) {
  required(a.reason, 'reason')
  ensure(t, 'UNKNOWN_TASK', 'Select the owning task.')
  if (a.action === 'adopt') {
    ensure(
      env.admin && env.authenticated && person(env, t.owner) && person(env, t.owner) !== env.person,
      'ACCESS_DENIED',
      'Protected originals require authorization from an independent coordinator.'
    )
    const cp = s.checkpoints[a.checkpoint_id]
    ensure(
      cp &&
        a.basis &&
        cp.snapshot_id === s.current &&
        s.current === g.snapshot_id &&
        a.manifest === cp.manifest &&
        a.task_rev === t.rev &&
        a.lease_epoch === t.epoch &&
        active(t),
      'STALE_REVISION',
      'Check the current holder and latest manifest.'
    )
    const paths = distinct(a.paths || [])
    ensure(paths.length, 'INVALID_INPUT', 'Select regular files to use.')
    checkScope(s, t, paths)
    const saved = new Map(l.json(cp.manifest).layers.working.map((x) => [x.path, x.hash]))
    const files = paths.map((p) => {
      ensure(
        s.protected.includes(p) &&
          t.scope.some((k) => matches(k, p)) &&
          g.nodes[p]?.scope === 'text' &&
          saved.get(p) === g.nodes[p].hash,
        'PROTECTED_WRITE',
        'The original is missing from the task manifest.'
      )
      l.get(saved.get(p))
      return { path: p, hash: saved.get(p) }
    })
    const grant = {
      id: id('adoption'),
      actor: env.actor,
      at: utc(),
      op_id: a.op_id,
      task: t.task_id,
      owner: t.owner,
      epoch: t.epoch,
      rev: t.rev,
      authority: s.grantHash,
      snapshot: g.snapshot_id,
      manifest: cp.manifest,
      scope: 'isolated_copy',
      reason: a.reason,
      files,
    }
    s.adoptions ??= []
    s.adoptions.push(grant)
    return grant
  }
  if (a.action === 'attribute') {
    const c = s.changesets.find((x) => x.id === a.change_id && x.task === t.task_id)
    ensure(
      c && a.paths?.length && a.basis && s.current === g.snapshot_id,
      'STALE_REVISION',
      'Verify the current revision and original changes.'
    )
    ensure(['pre_existing', 'shared', 'current'].includes(a.origin), 'INVALID_INPUT', 'Specify the origin of this change.')
    for (const path of distinct(a.paths)) {
      const req = Object.values(s.obligations).find(
        (x) => x.task === t.task_id && x.object === path && x.claim === 'scope_exception'
      )
      ensure(
        req?.remaining.some((x) => x.change === c.id),
        'UNKNOWN_REQUIREMENT',
        'No scope exception matches this change.'
      )
      req.remaining = req.remaining.filter((x) => x.change !== c.id)
      req.proofs.push(a.op_id)
      if (!req.remaining.length) req.state = 'closed'
      ;(c.attributions ??= []).push({ path, origin: a.origin, reason: a.reason, by: env.actor, seq: s.seq })
    }
    s.impact_seq = s.seq
    invalidateReviews(s)
    return { attributed: a.paths, origin: a.origin, delta: c.id }
  }
  ensure(a.action === 'correct', 'INVALID_INPUT', 'Unknown audit action.')
  required(a.lookup_op, 'lookup_op')
  const prior = trace(l, { lookup_op: a.lookup_op, task_id: t.task_id }).records[0]
  ensure(prior, 'UNKNOWN_EVENT', 'Change record not found.')
  const record = makeRecord(s, t, a, env, g, {
    prior,
    type: 'correction',
    stage: 'correction',
    scope: required(a.text, 'text'),
  })
  l.attach(record)
  return { feature_id: prior.feature_id, event_id: record.event_id, supersedes: prior.event_id }
}

export function registerRetirements(s, t, delta, beforeGraph, checkpoint, feature, l) {
  const removed = delta.initial.filter((x) => x.type === 'deleted' && !x.layer)
  if (!removed.length) return
  const bytes = new Map(
    (checkpoint ? l.json(checkpoint.manifest).layers.working : []).map((x) => [x.path, x.hash])
  )
  const clients = new Map()
  for (const edge of beforeGraph.edges) {
    if (edge.provenance === 'inferred') continue
    if (!clients.has(edge.to)) clients.set(edge.to, new Set())
    clients.get(edge.to).add(edge.from)
  }
  s.retirements ??= []
  for (const entry of removed) {
    s.retirements.push({
      id: id('retirement'),
      project_id: s.project_id,
      task: t.task_id,
      path: entry.path,
      feature_id: feature.id,
      status: 'pending',
      seq: s.seq,
      delta: delta.id,
      reason: delta.reason,
      before: delta.before,
      after: delta.after,
      last_good: bytes.get(entry.path) === entry.before ? entry.before : null,
      before_checkpoint: checkpoint?.checkpoint_id || null,
      consumers: [...(clients.get(entry.path) || [])],
      history: [],
    })
  }
}
export function confirmRetirement(s, t, a, answer, env, g, l) {
  if (a.action !== 'pass' || a.requirement !== 'confirm_removal') return
  ensure(a.paths.length === 1, 'MISSING_RETIREMENT', 'Verify each removal separately, including version, consumers and data handling.')
  const path = a.paths[0]
  const evidence = s.evidence[answer.evidence_id]
  const requirement = s.obligations[evidence.requirements[0]]
  const r = s.retirements?.findLast(
    (x) =>
      x.path === path &&
      (requirement.retirement_delta ? x.delta === requirement.retirement_delta : x.task === t.task_id)
  )
  ensure(
    r?.last_good && a.retirement.last_good === r.last_good,
    'WRONG_BASELINE',
    'Check the saved original digest using read with section retirements.'
  )
  ensure(l.get(r.last_good).length >= 0, 'INTEGRITY', 'Original content missing')
  const cp = s.checkpoints[r.before_checkpoint]
  r.confirmation = answer.evidence_id
  r.retirement = a.retirement
  r.status = Object.values(s.obligations).some(
    (o) =>
      o.object === path &&
      o.claim === 'confirm_removal' &&
      o.remaining.length &&
      (o.retirement_delta === r.delta || (!o.retirement_delta && o.task === r.task))
  )
    ? 'partial'
    : 'reviewed'
  r.history.push({
    seq: s.seq,
    by: env.actor,
    task: t.task_id,
    status: r.status,
    evidence_id: answer.evidence_id,
    details: a.retirement,
  })
  const record = makeRecord(s, t, { ...a, feature_id: r.feature_id, reason: a.retirement.reason }, env, g, {
    feature: s.features[r.feature_id],
    type: 'delete',
    stage: 'verified',
    before: cp,
    change_id: r.delta,
    change: {
      initial: [{ path, type: 'deleted', before: r.last_good, after: null }],
      roots: [path],
      before: r.before,
    },
    scope: 'Local removal review. Verify approval and actual retirement separately.',
  })
  l.attach(record)
  answer.feature_id = r.feature_id
}
export function refreshRetirements(s) {
  for (const r of s.retirements || []) {
    if (!r.confirmation || r.status === 'reopened') continue
    const proof = s.evidence[r.confirmation]
    const reopened =
      r.status === 'reviewed' &&
      Object.values(s.obligations).some(
        (o) => o.retirement_delta === r.delta && o.object === r.path && o.remaining.length
      )
    if (!proof || proof.revoked || proof.invalidated || reopened) {
      r.status = 'reopened'
      r.history.push({ seq: s.seq, status: r.status, evidence_id: r.confirmation })
    }
  }
}
export function featureLookup(s, l, a) {
  const q = a.query?.toLowerCase()
  const features = Object.values(s.features).filter(
    (f) =>
      (!a.feature_id || a.feature_id === f.id) &&
      (!q || [f.display_name, ...f.former_names, f.id, ...f.paths].some((x) => x.toLowerCase().includes(q)))
  )
  const ids = new Set(features.map((f) => f.id))
  const feature_id = a.feature_id || (q && ids.size === 1 ? features[0].id : undefined)
  const events =
    q && ids.size !== 1
      ? null
      : l.history({
          op_id: a.lookup_op,
          task_id: a.task_id,
          feature_id,
          after: a.after,
          through: a.through,
          limit: a.limit,
        })
  const retirements = (s.retirements || []).filter(
    (x) => ids.has(x.feature_id) && (!a.task_id || a.task_id === x.task)
  )
  return { events, features, retirements }
}
