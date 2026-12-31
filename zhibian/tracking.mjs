import { digest, distinct, ensure, utc, required, id } from './common.mjs'
import { reviewStatus } from './cooperation.mjs'
import { failedCases } from './case-runs.mjs'
import { activeBoundaries, gapList } from './boundaries.mjs'
import { changes } from './analysis.mjs'

export function origin(state, task) {
  return task?.task_id || state.project_id
}

export function decisionBasis(state, graph, task) {
  return digest([
    state.project_id,
    state.workspace_id,
    state.policy,
    graph.snapshot_id,
    graph.graph_version,
    state.impact_seq || 0,
    state.knowledge_rev || 0,
    state.grantHash,
    state.risk_seq || 0,
    task?.task_id,
    task?.rev,
    task?.epoch,
    state.review_seq || 0,
  ])
}

function addReason(s, task, object, claim, causes, change, hard = true, removal) {
  const keys = [task, object, claim]
  if (removal) keys.push(removal)
  const key = 'req-' + digest(keys).slice(0, 32)
  const old = s.obligations[key]
  const existingIds = new Set(old?.causes.map((c) => c.id))
  const incoming = causes.map((c) => {
    // Preserve receipts already stored by an older engine when replaying a partial round.
    const legacy = 'cause-' + digest([change.id, c]).slice(0, 32)
    const scoped = 'cause-' + digest([key, change.id, c]).slice(0, 32)
    return { ...c, hard: c.hard ?? hard, id: existingIds.has(legacy) ? legacy : scoped, change: change.id }
  })
  const prior = old && old.state !== 'closed' ? old.causes : []
  const merge = (rows) => [...new Map([...rows, ...incoming].map((x) => [x.id, x])).values()]
  const all = merge(prior)
  // A hint cannot cancel (or re-impose) the previously verified mandatory work.
  const retained = !hard && old
  const remaining = retained ? merge(old.remaining) : all
  const sameRound = old?.causes.some((c) => c.change === change.id)
  s.obligations[key] = {
    id: key,
    generation: (old?.generation || 0) + (sameRound ? 0 : 1),
    task,
    object,
    claim,
    ...(removal ? { retirement_delta: removal } : {}),
    state: sameRound && old.state !== 'closed' ? old.state : old ? 'reopened' : 'open',
    hard: hard || remaining.some((c) => c.hard ?? old?.hard),
    causes: all,
    remaining,
    proofs: retained ? old.proofs : [],
    mandatory_proofs: retained ? (old.mandatory_proofs ?? (old.hard ? old.proofs : [])) : [],
    previous: old?.proofs || [],
  }
  return key
}
export function installRequirements(s, t, requirements) {
  const e = { id: 'criteria-' + s.seq + '-' + t.task_id }
  for (const criterion of requirements)
    addReason(s, t.task_id, '@task', criterion, [{ root: '@task', type: 'criterion' }], e)
}
export function invalidateReviews(s) {
  for (const r of Object.values(s.reviews)) {
    if (r.status === 'approved' || r.status === 'pending') r.status = 'expired'
  }
  s.review_seq = s.seq
}
export function appendDelta(s, before, after, task, actor, reason, db, options = {}) {
  if (before.snapshot_id === after.snapshot_id && before.graph_version === after.graph_version) return null
  const delta = changes(before, after, options)
  const preExistingGit = []
  const syncedGitCommit = []
  if (options.sync_git_commit && !options.existing) {
    const workingPaths = new Set(delta.initial.filter((x) => !x.layer).map((x) => x.path))
    const candidateSynced = []
    const nonSyncedNonRef = []
    const refEvents = []
    for (const ev of delta.initial) {
      if (ev.layer === 'ref') {
        refEvents.push(ev)
        continue
      }
      if ((ev.layer === 'index' || ev.layer === 'head') && !workingPaths.has(ev.path)) {
        const beforeNode = before.nodes[ev.path]
        const afterNode = after.nodes[ev.path]
        const afterBlob = ev.after ? ev.after.split(':')[1] : null
        const workingUnchanged = Boolean(
          beforeNode &&
            afterNode &&
            beforeNode.hash === afterNode.hash &&
            beforeNode.scope === afterNode.scope
        )
        const matchesWorking = Boolean(
          afterBlob && (afterBlob === afterNode.git_hash || afterBlob === afterNode.git_normalized)
        )
        const deletedSync = ev.type === 'deleted' && !beforeNode && !afterNode
        if ((workingUnchanged && matchesWorking) || deletedSync) {
          candidateSynced.push(ev)
          continue
        }
      }
      nonSyncedNonRef.push(ev)
    }
    if (candidateSynced.length || (refEvents.length && !nonSyncedNonRef.length && !workingPaths.size)) {
      const syncedSet = new Set(candidateSynced)
      if (!nonSyncedNonRef.length && !workingPaths.size) {
        for (const ev of refEvents) syncedSet.add(ev)
      }
      const keptInitial = []
      const syncedRoots = new Set()
      for (const ev of delta.initial) {
        if (syncedSet.has(ev)) {
          syncedGitCommit.push(ev)
          syncedRoots.add(ev.path)
        } else {
          keptInitial.push(ev)
        }
      }
      const stillActiveRoots = new Set(keptInitial.map((x) => x.path))
      delta.initial = keptInitial
      delta.roots = delta.roots.filter((r) => !syncedRoots.has(r) || stillActiveRoots.has(r))
      delta.affected = delta.affected
        .map((item) => {
          const remainingCauses = item.causes.filter(
            (c) => !syncedRoots.has(c.root) || stillActiveRoots.has(c.root)
          )
          if (!remainingCauses.length) return null
          return {
            ...item,
            causes: remainingCauses,
            roots: item.roots.filter((r) => !syncedRoots.has(r) || stillActiveRoots.has(r)),
          }
        })
        .filter(Boolean)
    }
  }
  if (options.isolate_git_drift && task && !options.existing) {
    const workingPaths = new Set(delta.initial.filter((x) => !x.layer).map((x) => x.path))
    const inScope = (p) => !task.scope.length || task.scope.some((k) => matches(k, p))
    const keptInitial = []
    const isolatedRoots = new Set()
    for (const ev of delta.initial) {
      if (ev.layer && !workingPaths.has(ev.path) && !inScope(ev.path)) {
        preExistingGit.push(ev)
        isolatedRoots.add(ev.path)
      } else {
        keptInitial.push(ev)
      }
    }
    if (preExistingGit.length) {
      delta.initial = keptInitial
      delta.roots = delta.roots.filter((r) => !isolatedRoots.has(r) || workingPaths.has(r))
      delta.affected = delta.affected
        .map((item) => {
          const remainingCauses = item.causes.filter((c) => !isolatedRoots.has(c.root) || workingPaths.has(c.root))
          if (!remainingCauses.length) return null
          return {
            ...item,
            causes: remainingCauses,
            roots: item.roots.filter((r) => !isolatedRoots.has(r) || workingPaths.has(r)),
          }
        })
        .filter(Boolean)
    }
  }
  if (options.recovery || options.existing?.recovery) {
    for (const change of delta.initial) if (change.type === 'deleted') change.type = 'recovery_absent'
    for (const item of delta.affected)
      for (const reason of item.causes) {
        if (reason.type === 'deleted') {
          reason.type = 'recovery_absent'
          reason.via = 'checkpoint'
        }
      }
  }
  const own = origin(s, task)
  const change = options.existing || {
    id: 'delta-' + digest([s.workspace_id, s.seq, after.snapshot_id]).slice(0, 32),
    seq: s.seq,
    recovery: !!options.recovery,
    before: before.snapshot_id,
    after: after.snapshot_id,
    actor,
    task: own,
    reason,
    initial: delta.initial,
    pre_existing_git: preExistingGit,
    synced_git_commit: syncedGitCommit,
    roots: delta.roots,
    transitions: delta.transitions,
    affected_count: delta.affected.length,
    incomplete: delta.incomplete,
    at: utc(),
  }
  const opened = []
  const directByPath = new Map(),
    outside = new Set(),
    hardPaths = new Set()
  for (const event of delta.initial) {
    if (!directByPath.has(event.path)) directByPath.set(event.path, [])
    directByPath.get(event.path).push(event)
    const p = event.path
    if (
      task &&
      ((task.scope.length && !task.scope.some((k) => matches(k, p))) ||
        task.protected.some((k) => matches(k, p)) ||
        Object.values(s.tasks).some(
          (t) =>
            t.task_id !== own &&
            (t.until > Date.now() || t.offer || t.reserved) &&
            t.scope.some((k) => matches(k, p))
        ))
    )
      outside.add(p)
  }
  change.incomplete = delta.incomplete || !!options.more
  if (!options.existing) change.outside = [...outside]
  else for (const p of change.outside) outside.add(p)
  const laterRemovals = new Map()
  if (options.existing) {
    for (const entry of s.retirements || [])
      if (entry.seq > change.seq && !laterRemovals.has(entry.path)) laterRemovals.set(entry.path, entry.delta)
  }
  const pureCommitSync =
    syncedGitCommit.length > 0 && !delta.initial.length && !delta.affected.length && !options.existing
  const touchedTasks = new Set(pureCommitSync ? [] : [own])
  const pendingOwners = new Map()
  for (const ob of Object.values(s.obligations)) {
    if (ob.state === 'closed' || !s.tasks[ob.task]) continue
    if (!pendingOwners.has(ob.object)) pendingOwners.set(ob.object, new Set())
    pendingOwners.get(ob.object).add(ob.task)
  }
  for (const x of delta.affected) {
    const directs = directByPath.get(x.path) || []
    const claims = distinct(
      directs.map((d) =>
        d.layer
          ? 'inspect_' + d.layer
          : d.type === 'recovery_absent'
            ? 'inspect_recovery'
            : d.type === 'deleted'
              ? 'confirm_removal'
              : 'inspect'
      )
    )
    if (!claims.length) claims.push('inspect')
    if (outside.has(x.path)) claims.push('scope_exception')
    if (x.hard) hardPaths.add(x.path)
    const peers = Object.values(s.tasks).filter(
      (t) =>
        t.task_id !== own &&
        (t.scope.some((p) => matches(p, x.path)) ||
          t.watch.includes(x.path) ||
          pendingOwners.get(x.path)?.has(t.task_id))
    )
    const owners = distinct([own, ...peers.map((t) => t.task_id)])
    for (const owner of owners) {
      const keys = claims
        .filter((claim) => claim !== 'scope_exception' || owner === own)
        .map((claim) => {
          const removal =
            claim === 'confirm_removal' ? change.id : claim === 'inspect' && laterRemovals.get(x.path)
          const check = removal ? 'confirm_removal' : claim
          return addReason(s, owner, x.path, check, x.causes, change, x.hard, removal)
        })
      const req = keys[0]
      opened.push(...keys)
      if (x.hard) touchedTasks.add(owner)
      if (owner !== own && x.hard) {
        const other = s.tasks[owner]
        if (!options.existing || !other.notices.some((n) => n.id === req && n.change === change.id))
          other.notices.push({ id: req, change: change.id, path: x.path })
        if (other.status === 'done') other.status = 'blocked'
      }
    }
  }
  if (change.incomplete && !s.unsettled.includes(change.id)) s.unsettled.push(change.id)
  const outdated = Object.values(s.evidence).filter(
    (e) =>
      !e.revoked &&
      !e.invalidated &&
      ([...e.paths, ...(e.inputs || [])].some((p) => hardPaths.has(p)) ||
        (e.paths.includes('@task') && touchedTasks.has(e.task)))
  )
  invalidateProofs(s, outdated, change, opened)
  // The retirement check subsumes earlier inspection of a now missing working file.
  // Keep every still-open cause on the new check, including ones reopened by proof invalidation.
  for (const key of opened) {
    const retired = s.obligations[key]
    if (!['confirm_removal', 'inspect_recovery'].includes(retired.claim)) continue
    const old = s.obligations['req-' + digest([retired.task, retired.object, 'inspect']).slice(0, 32)]
    if (!old || !old.remaining.length) continue
    // Older slices must never absorb new checks for a later occupant of this path.
    if (options.existing) continue
    retired.causes = retired.causes.concat(old.remaining)
    retired.remaining = retired.remaining.concat(old.remaining)
    old.state = 'closed'
    old.remaining = []
    old.superseded_by = retired.id
  }
  change.opened = distinct([...(change.opened || []), ...opened])
  if (options.existing)
    change.affected_count = distinct(change.opened.map((k) => s.obligations[k].object)).length
  if (!options.existing) s.changesets.push(change)
  s.impact_seq = s.seq
  if (!pureCommitSync) {
    invalidateReviews(s)
    for (const h of Object.values(s.handoffs)) if (h.status === 'offered') h.status = 'invalidated'
  }
  if (db) {
    change.previous_graph = s.graph_ref
    s.graph_ref = db.save(after)
    change.result_graph = s.graph_ref
    s.current = after.snapshot_id
    s.graph_version = after.graph_version
  }
  return change
}
export function replayPropagation(s, t, l, batchSize = 500) {
  ensure(
    Number.isInteger(batchSize) && batchSize > 0 && batchSize <= 500,
    'INVALID_INPUT',
    'Process 1 to 500 starting points per batch.'
  )
  const jobs = s.changesets.filter((x) => s.unsettled.includes(x.id) && x.task === t.task_id)
  const progress = []
  let count = 0
  let remaining = batchSize
  for (const job of jobs.slice(0, 8)) {
    if (!remaining) break
    ensure(job.previous_graph && job.result_graph, 'MISSING_GRAPH', 'Missing before or after graph. This round cannot be skipped.')
    const before = l.json(job.previous_graph)
    const after = l.json(job.result_graph)
    // Each BFS visits every edge at most once per root, for hard and combined paths separately.
    // Clamp the number of roots, never the middle of a root. Cursor and obligations commit together.
    const cost = Math.max(1, 2 * Math.max(before.edges.length, after.edges.length))
    const size = Math.min(remaining, Math.max(1, Math.floor(4_000_000 / cost)))
    const start = job.replay_cursor || 0
    const total = job.roots.length
    const end = Math.min(start + size, total)
    const more = end < total
    appendDelta(s, before, after, t, job.actor, job.reason, null, {
      existing: job,
      budget: size * cost,
      slice: { start, end, roots: job.roots },
      more,
    })
    ensure(job.incomplete === more, 'INCOMPLETE_ROOT', 'Replay incomplete. Check the impact graph for this round.')
    remaining -= end - start
    job.replay_cursor = end
    progress.push({ delta: job.id, processed: end, total })
    if (job.incomplete) break
    s.unsettled = s.unsettled.filter((x) => x !== job.id)
    job.replayed_at = s.seq
    count++
  }
  return { replayed_count: count, incomplete: s.unsettled.length > 0, remaining: s.unsettled, progress }
}
export function matches(scope, rel) {
  return scope === '*' || scope === rel || rel.startsWith(scope + '/')
}
// A test, requirement or manual observation may depend on another proof with no code edge.
function invalidateProofs(s, seeds, trigger, opened = [], revoke = null) {
  const subscribers = new Map()
  for (const entry of Object.values(s.evidence)) {
    if (entry.invalidated || entry.revoked) continue
    for (const key of entry.depends_on || []) {
      if (!subscribers.has(key)) subscribers.set(key, [])
      subscribers.get(key).push(entry)
    }
  }
  const queue = seeds.slice(),
    seen = new Set()
  for (let i = 0; i < queue.length; i++) {
    const entry = queue[i]
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    if (entry === revoke) entry.revoked = true
    else entry.invalidated = true
    entry.invalidated_by = trigger.id
    queue.push(...(subscribers.get(entry.id) || []))
    if (entry.result !== 'pass') continue
    for (const key of entry.requirements) {
      const old = s.obligations[key]
      if (!old || old.superseded_by || !old.proofs.includes(entry.id)) continue
      const mandatory = old.mandatory_proofs?.includes(entry.id) ?? old.hard
      const cause = { root: '@evidence', type: entry === revoke ? 'withdrawn' : 'invalidated', via: entry.id }
      opened.push(
        addReason(s, old.task, old.object, old.claim, [cause], trigger, mandatory, old.retirement_delta)
      )
      const task = s.tasks[old.task]
      if (task?.status === 'done') task.status = 'blocked'
    }
  }
}
export function staleEvidence(s, task, entry, reason) {
  entry.withdrawal = { reason, at: utc(), by: task.owner }
  invalidateProofs(s, [entry], { id: 'withdraw-' + s.seq }, [], entry)
  invalidateReviews(s)
}

export function recordProof(s, t, input, graph, actor) {
  const { action } = input
  const detail = required(input.detail, 'detail')
  if (action === 'revoke') {
    const batch = s.proofBatches?.[input.evidence_id]
    if (batch) {
      const members = batch.map((k) => s.evidence[k])
      ensure(
        members.every((x) => x?.task === t.task_id) && members.some((x) => !x.revoked),
        'UNKNOWN_EVIDENCE',
        'The batch is missing or revoked.'
      )
      for (const x of members) if (!x.revoked) staleEvidence(s, t, x, detail)
      return { revoked: input.evidence_id, evidence_ids: batch }
    }
    const entry = s.evidence[input.evidence_id]
    ensure(entry && entry.task === t.task_id && !entry.revoked, 'UNKNOWN_EVIDENCE', 'No matching evidence to revoke.')
    staleEvidence(s, t, entry, detail)
    return { revoked: entry.id }
  }
  ensure(['pass', 'fail', 'note'].includes(action), 'INVALID_INPUT', 'Invalid evidence action.')
  const ps = distinct(input.paths || [])
  ensure(ps.length && ps.length <= 100, 'INVALID_INPUT', 'Specify the objects you checked.')
  const deps = distinct((input.depends_on || []).flatMap((k) => s.proofBatches?.[k] || [k]))
  for (const k of deps) {
    const src = s.evidence[k]
    ensure(
      src && src.result === 'pass' && !src.revoked && !src.invalidated,
      'STALE_EVIDENCE',
      'An evidence dependency is missing, revoked or stale.'
    )
  }
  const inputs = distinct(input.inputs || [])
  for (const p of inputs) ensure(Object.hasOwn(graph.nodes, p), 'UNKNOWN_PATH', 'Cannot bind the input object.')
  const relevant = Object.values(s.obligations).filter(
    (o) => o.task === t.task_id && ps.includes(o.object) && o.state !== 'closed'
  )
  const selected = []
  for (const p of ps) {
    const objs = relevant.filter((x) => x.object === p)
    ensure(
      p === '@task' ||
        Object.hasOwn(graph.nodes, p) ||
        objs.some(
          (x) =>
            x.claim === 'confirm_removal' ||
            ['inspect_index', 'inspect_head', 'inspect_ref', 'inspect_recovery', 'scope_exception'].includes(
              x.claim
            )
        ),
      'UNKNOWN_PATH',
      'Missing evidence target: ' + p
    )
    if (action !== 'pass') continue
    ensure(
      input.requirement !== 'scope_exception',
      'ACCESS_DENIED',
      'Attribute out-of-scope changes separately. Ordinary verification cannot clear them.'
    )
    let obligations = objs.filter((o) =>
      input.requirement ? o.claim === input.requirement : o.claim === 'inspect'
    )
    if (input.requirement === 'confirm_removal' && obligations.length) {
      const identifier = input.retirement?.id
      ensure(
        identifier || obligations.length === 1,
        'AMBIGUOUS_RETIREMENT',
        'Multiple removals share this path. Supply retirement.id.'
      )
      if (identifier) {
        const receipt = s.retirements?.find((x) => x.id === identifier && x.path === p)
        obligations = obligations.filter((o) => receipt && o.retirement_delta === receipt.delta)
        ensure(obligations.length === 1, 'WRONG_BASELINE', 'The selected original does not match the pending removal.')
      }
    }
    ensure(obligations.length, 'UNKNOWN_REQUIREMENT', 'Specify an open requirement or use note to record observations.', {
      path: p,
      requirements: objs.map((r) => r.claim),
    })
    if (ps.length > 1) ensure(input.details?.[p]?.trim(), 'MISSING_EVIDENCE', 'Provide details for every object.')
    for (const ob of obligations) {
      if (ob.claim === 'inspect_recovery')
        ensure(
          s.origin?.checkpoint_id && input.checkpoint_id === s.origin.checkpoint_id,
          'WRONG_BASELINE',
          'Reference the original recovery point and verify the time difference.'
        )
      if (ob.claim === 'confirm_removal') {
        ensure(
          input.retirement?.last_good &&
            input.retirement?.reason &&
            input.retirement?.consumer_check &&
            input.retirement?.data,
          'MISSING_RETIREMENT',
          'For removal, provide the last version, reason, consumers and data disposition.'
        )
      }
      selected.push(ob)
    }
  }
  const evidence = {
    id: id('evidence'),
    task: t.task_id,
    actor,
    at: utc(),
    result: action,
    paths: ps,
    detail,
    method: input.method || 'manual',
    details: input.details || {},
    retirement: input.retirement || null,
    snapshot_id: graph.snapshot_id,
    basis: input.basis,
    claim: input.requirement || 'inspect',
    depends_on: deps,
    inputs,
    environment: input.environment || 'local',
    retests: distinct(input.retests || []),
    input_hashes: distinct([...ps, ...inputs]).map((p) => [p, graph.nodes[p]?.hash ?? null]),
    requirements: [],
    cause_ids: [],
  }
  if (action === 'fail') {
    const broken = distinct([...(input.violates || []), ...t.criteria.filter((c) => c === evidence.claim)])
    for (const q of broken) ensure(t.criteria.includes(q), 'UNKNOWN_REQUIREMENT', 'The original commitment for this failure was not found.')
    const impacted = Object.values(s.evidence).filter(
      (e) =>
        e.task === t.task_id &&
        e.result === 'pass' &&
        !e.invalidated &&
        !e.revoked &&
        ((e.paths.includes('@task') && broken.includes(e.claim)) ||
          (e.claim === evidence.claim && e.paths.some((p) => ps.includes(p))))
    )
    invalidateProofs(s, impacted, { id: evidence.id })
    for (const q of broken)
      addReason(s, t.task_id, '@task', q, [{ type: 'criterion_failure', root: ps[0], via: evidence.id }], {
        id: evidence.id,
      })
    for (const p of ps) {
      const k = addReason(s, t.task_id, p, evidence.claim, [{ type: 'failure', root: p, via: evidence.id }], {
        id: evidence.id,
      })
      evidence.requirements.push(k)
    }
    t.failures.push(detail)
  }
  if (action === 'pass') {
    const failures = Object.values(s.evidence).filter(
      (e) =>
        e.task === t.task_id &&
        e.result === 'fail' &&
        !e.revoked &&
        !e.resolved &&
        e.claim === evidence.claim &&
        e.paths.some((p) => ps.includes(p))
    )
    for (const k of evidence.retests) {
      const prev = failures.find((e) => e.id === k)
      ensure(
        prev &&
          prev.method === evidence.method &&
          (prev.environment || 'local') === evidence.environment &&
          prev.paths.every((p) => ps.includes(p)),
        'RETEST_SCOPE',
        'Retest the same object with the original method and environment.'
      )
      prev.resolved = evidence.id
    }
    ensure(
      failures.every((x) => x.resolved),
      'RETEST_REQUIRED',
      'Specify the failed evidence ID to retest.',
      { failures: failures.map((x) => x.id) }
    )
    const requested = new Set(input.cause_ids || [])
    if (requested.size) {
      const owners = new Set()
      for (const ob of Object.values(s.obligations)) {
        for (const cause of ob.remaining) {
          if (!requested.has(cause.id)) continue
          ensure(!owners.has(cause.id), 'AMBIGUOUS_CAUSE', 'The old cause ID covers multiple objects. Verify each object separately.')
          owners.add(cause.id)
        }
      }
    }
    ensure(
      [...requested].every((c) => selected.some((o) => o.remaining.some((x) => x.id === c))),
      'UNKNOWN_CAUSE',
      'The cause is outside the current obligation.'
    )
    for (const ob of selected) {
      const cover = ob.remaining.filter((c) => !requested.size || requested.has(c.id))
      ensure(cover.length, 'UNKNOWN_CAUSE', 'Evidence does not cover the selected object.')
      evidence.cause_ids.push(...cover.map((c) => c.id))
      evidence.requirements.push(ob.id)
      ob.remaining = ob.remaining.filter((c) => !cover.includes(c))
      ob.mandatory_proofs ??= ob.hard ? [...ob.proofs] : []
      if (cover.some((c) => c.hard ?? ob.hard)) ob.mandatory_proofs.push(evidence.id)
      ob.proofs.push(evidence.id)
      if (!ob.remaining.length) ob.state = 'closed'
      else ob.hard = ob.remaining.some((c) => c.hard ?? ob.hard)
    }
  }
  if (action === 'pass' && ps.length > 1) {
    const ids = []
    const coverage = new Set(evidence.cause_ids)
    for (const p of ps) {
      const obligations = selected.filter((ob) => ob.object === p)
      const member = {
        ...evidence,
        id: id('evidence'),
        batch_id: evidence.id,
        paths: [p],
        detail: input.details[p],
        details: { [p]: input.details[p] },
        batch_summary: detail,
        requirements: obligations.map((x) => x.id),
        cause_ids: obligations.flatMap((x) => x.causes.filter((c) => coverage.has(c.id)).map((c) => c.id)),
        input_hashes: evidence.input_hashes.filter(([key]) => key === p || inputs.includes(key)),
      }
      for (const ob of obligations) {
        const resolveBatch = (k) => (k === evidence.id ? member.id : k)
        ob.proofs = ob.proofs.map(resolveBatch)
        ob.mandatory_proofs = ob.mandatory_proofs.map(resolveBatch)
      }
      ids.push(member.id)
      s.evidence[member.id] = member
    }
    s.proofBatches ??= {}
    s.proofBatches[evidence.id] = ids
    invalidateReviews(s)
    return { evidence_id: evidence.id, evidence_ids: ids, covered: evidence.cause_ids }
  }
  s.evidence[evidence.id] = evidence
  invalidateReviews(s)
  return { evidence_id: evidence.id, covered: evidence.cause_ids }
}

export function refreshParents(s) {
  const active = Object.values(s.tasks).filter((x) => x.status !== 'done')
  for (let i = 0; i < active.length; i++) {
    const parent = s.tasks[active[i].parent]
    if (!parent || parent.status !== 'done') continue
    parent.status = 'blocked'
    parent.disposition = null
    parent.notes.push('Subtask reopened: ' + active[i].task_id)
    parent.rev++
    installRequirements(s, parent, parent.criteria)
    active.push(parent)
  }
}
// Legacy projections grouped removals by name. Split their reviews only inside a new fork.
// Original events, evidence and content remain available under their historical identifiers.
export function restoreRemovalChecks(state) {
  const byPath = new Map()
  for (const r of state.retirements || []) {
    if (!byPath.has(r.path)) byPath.set(r.path, [])
    byPath.get(r.path).push(r)
  }
  for (const old of Object.values(state.obligations)) {
    if (old.claim !== 'confirm_removal' || old.retirement_delta || old.superseded_by) continue
    const records = (byPath.get(old.object) || []).filter(
      (r) => r.task === old.task || old.causes.some((cause) => cause.change === r.delta)
    )
    if (!records.length) continue
    old.superseded_by = records.map((r) =>
      addReason(
        state,
        old.task,
        old.object,
        old.claim,
        [{ root: old.object, via: r.id, type: 'legacy_retirement', hard: true }],
        { id: r.delta },
        true,
        r.delta
      )
    )
    old.state = 'closed'
    old.remaining = []
  }
}
export function preserveOmittedWork(state, omitted) {
  const hidden = new Set(omitted)
  for (const previous of Object.values(state.obligations)) {
    if (previous.state === 'closed' || previous.claim !== 'inspect' || !hidden.has(previous.object)) continue
    const claim = 'inspect_recovery'
    const key = 'req-' + digest([previous.task, previous.object, claim]).slice(0, 32)
    const active = state.obligations[key]
    const remaining = distinct([...(active?.remaining || []), ...previous.remaining])
    state.obligations[key] = {
      id: key,
      task: previous.task,
      object: previous.object,
      claim,
      hard: previous.hard || !!active?.hard,
      state: 'reopened',
      generation: Math.max(previous.generation, active?.generation || 0) + 1,
      causes: remaining,
      remaining,
      proofs: [],
      previous: distinct([...previous.proofs, ...(active?.proofs || [])]),
    }
    previous.superseded_by = key
    previous.remaining = []
    previous.state = 'closed'
  }
}
function openDescendants(s, task) {
  if (!task) return []
  const tree = new Map()
  for (const x of Object.values(s.tasks)) {
    if (!x.parent) continue
    if (!tree.has(x.parent)) tree.set(x.parent, [])
    tree.get(x.parent).push(x.task_id)
  }
  const required = [],
    seen = new Set([task.task_id])
  for (const p of seen) {
    for (const key of tree.get(p) || []) {
      if (seen.has(key)) continue
      seen.add(key)
      if (s.tasks[key].status !== 'done') required.push(key)
    }
  }
  return required
}
export function evaluate(
  s,
  g,
  task,
  { dirty = false, strict = false, integrity = true, witness = null } = {}
) {
  const inScope = (entry) => !task || entry.task === task.task_id || entry.task === s.project_id
  const obligations = Object.values(s.obligations).filter(inScope)
  const pending = obligations.filter((o) => o.state !== 'closed')
  const requiredItems = pending.filter((o) => o.hard)
  const hints = pending.filter((o) => !o.hard)
  const openIssues = Object.values(s.issues).filter(
    (i) => i.status !== 'verified' && i.status !== 'not_affected'
  )
  const criticalIssues = openIssues.filter((i) => i.mustResolve || (i.due && Date.parse(i.due) < Date.now()))
  const effects = Object.values(s.effects).filter((x) => ['pending', 'unknown', 'partial'].includes(x.state))
  const knowledgeClaims = Object.values(s.claims || {})
  const staleKnowledge = knowledgeClaims.filter((x) => ['stale', 'contradicted'].includes(x.status))
  const knowledgeBlockers = (s.lint_findings || []).filter(
    (x) => x.status === 'open' && ['block', 'error'].includes(x.severity)
  )
  const reviews = reviewStatus(s, task)
  const gaps = gapList(g)
  const waivers = activeBoundaries(s, g, task)
  const accepted = new Set(waivers.flatMap((x) => x.gaps))
  const uncovered = gaps.filter((x) => !accepted.has(x.gap_id))
  const failures = Object.values(s.evidence).filter(
    (e) => inScope(e) && e.result === 'fail' && !e.resolved && !e.revoked
  )
  const reasons = []
  const failed_tests = failedCases(s, g, task)
  if (failed_tests.length) reasons.push('FAILED_TEST_CASE')
  const open_subtasks = openDescendants(s, task)
  if (open_subtasks.length) reasons.push('OPEN_SUBTASK')
  const in_flight = Object.values(s.jobs || {})
    .filter((x) => inScope(x) && x.status === 'pending')
    .map((x) => x.id)
  if (in_flight.length) reasons.push('WORK_IN_FLIGHT')
  if (failures.length) reasons.push('FAILED_CHECK')
  const assertions = g.assertions || []
  if (assertions.some((x) => x.status === 'incompatible')) reasons.push('CONTRACT_MISMATCH')
  if (witness?.status === 'invalid') reasons.push('WITNESS_MISMATCH')
  if (witness?.backpressure) reasons.push('BACKPRESSURE')
  if (!integrity) reasons.push('INTEGRITY')
  if (dirty) reasons.push('UNRECORDED_CHANGE')
  if (requiredItems.length) reasons.push('PENDING_IMPACT')
  if (criticalIssues.length) reasons.push('OPEN_RISK')
  if (effects.length) reasons.push('EFFECT_UNKNOWN')
  if (staleKnowledge.length) reasons.push('KNOWLEDGE_STALE')
  if (knowledgeBlockers.some((x) => x.severity === 'block')) reasons.push('KNOWLEDGE_CONFLICT')
  if (!reviews.ready) reasons.push('REVIEW_REQUIRED')
  if (s.unsettled.length) reasons.push('PENDING_REPLAY')
  if (!Object.keys(g.nodes).length) reasons.push('EMPTY')
  if (task?.blockedBy?.some((x) => s.tasks[x]?.status !== 'done')) reasons.push('BLOCKED_BY_TASK')
  const retiredClients = new Set((s.retirements || []).flatMap((x) => x.consumers))
  if (
    gaps.some(
      (x) =>
        ['missing_export', 'missing_contract_endpoint'].includes(x.kind) ||
        (x.kind === 'unresolved' && retiredClients.has(x.path))
    )
  )
    reasons.push('BROKEN_CONTRACT')
  const blocked = reasons.length > 0
  const unknown = assertions.some((x) => x.status === 'unknown')
  if (unknown) reasons.push('CONTRACT_UNKNOWN')
  if (uncovered.length) reasons.push('SCOPE_INCOMPLETE')
  if (waivers.length) reasons.push('APPROVED_BOUNDARY')
  if (strict) reasons.push('INDEPENDENT_RETENTION_REQUIRED')
  const history = task ? 0 : s.historical?.length || 0
  if (history) reasons.push('HISTORICAL_UNREVIEWED')
  const status = blocked
    ? 'block'
    : unknown || uncovered.length || strict
      ? 'unknown'
      : history || hints.length || openIssues.length || waivers.length
        ? 'warn'
        : 'pass'
  const recent = s.changesets.filter((x) => !task || x.task === task.task_id).slice(-8)
  const versions = recent.map((x) => x.after)
  const period = [2, 3, 4].find(
    (n) =>
      versions.length >= 2 * n &&
      versions.slice(-n).every((v, i) => v === versions[versions.length - 2 * n + i])
  )
  const oscillation = {
    detected: !!period && requiredItems.length > 0,
    period: period || null,
    changes: period ? recent.slice(-2 * period).map((x) => x.id) : [],
  }
  if (oscillation.detected) reasons.push('OSCILLATION')
  const completion_allowed =
    !!task &&
    task.status === 'active' &&
    task.criteria.length > 0 &&
    !task.offer &&
    task.until > Date.now() &&
    (!task.constraints.length ||
      task.instructions.filter((x) => x.status === 'active').every((x) => task.ack.includes(x.id))) &&
    (status === 'pass' ||
      (status === 'warn' && (hints.length > 0 || waivers.length > 0) && !openIssues.length))
  return {
    status,
    assertions,
    completion_allowed,
    waivers,
    open_subtasks,
    oscillation,
    basis_id: decisionBasis(s, g, task),
    snapshot_id: g.snapshot_id,
    reasons,
    dirty,
    reviews,
    in_flight,
    failed_checks: failures.map((e) => e.id),
    failed_tests,
    outside_scope: requiredItems.filter((x) => x.claim === 'scope_exception').map((x) => x.object),
    scope: task ? 'local_task_review' : 'local_review',
    production_permitted: false,
    required: requiredItems,
    hints,
    gaps,
    open_risks: openIssues,
    effects,
    knowledge: {
      stale: staleKnowledge.map((x) => x.claim_id),
      blockers: knowledgeBlockers.map((x) => x.finding_id),
    },
    counts: {
      required: requiredItems.length,
      hints: hints.length,
      gaps: gaps.length,
      uncovered: uncovered.length,
      risks: openIssues.length,
      conflicts: reviews.conflicts.length,
      closed: obligations.length - pending.length,
    },
    unsettled: s.unsettled,
  }
}

export function verificationJob(s, t, a, g, env) {
  s.jobs ??= {}
  let job = s.jobs[a.job_id]
  if (a.action === 'start') {
    ensure(
      !['confirm_removal', 'scope_exception', 'inspect_recovery'].includes(a.requirement),
      'INVALID_INPUT',
      'Use dedicated reviews for removal, attribution and recovery.'
    )
    const paths = distinct(a.paths || [])
    ensure(
      paths.length && paths.length <= 100 && paths.every((p) => Object.hasOwn(g.nodes, p)),
      'UNKNOWN_PATH',
      'Select objects to verify.'
    )
    job = {
      id: id('job'),
      task: t.task_id,
      paths,
      method: required(a.method, 'method'),
      environment: a.environment || 'local',
      requirement: required(a.requirement, 'requirement'),
      purpose: required(a.detail, 'detail'),
      attempts: [],
      status: 'pending',
    }
    s.jobs[job.id] = job
  } else {
    ensure(job && job.task === t.task_id && job.status === 'pending', 'UNKNOWN_JOB', 'No verification job is running for this task.')
  }
  if (a.action === 'finish') {
    ensure(
      a.result !== 'pass' ||
        !['confirm_removal', 'scope_exception', 'inspect_recovery'].includes(job.requirement),
      'INVALID_INPUT',
      'Ordinary tests cannot replace a specialized review.'
    )
    const attempt = job.attempts.at(-1)
    ensure(
      attempt.ticket === a.ticket &&
        attempt.snapshot === g.snapshot_id &&
        attempt.epoch === t.epoch &&
        attempt.task_rev === t.rev &&
        attempt.policy === s.policy &&
        attempt.knowledge === s.knowledge_rev &&
        attempt.actor === env.actor &&
        attempt.impact_seq === s.impact_seq,
      'STALE_JOB',
      'The basis, actor or task changed after verification started. Restart against the current revision.'
    )
    ensure(['pass', 'fail'].includes(a.result), 'INVALID_INPUT', 'Specify the result of this check.')
    if (a.result === 'pass') {
      for (const p of job.paths) {
        const pending = Object.values(s.obligations).some(
          (o) => o.task === job.task && o.object === p && o.claim === job.requirement && o.remaining.length
        )
        if (!pending)
          addReason(s, t.task_id, p, job.requirement, [{ root: p, type: 'job_check', via: job.id }], {
            id: job.id,
          })
      }
    }
    const result = recordProof(
      s,
      t,
      {
        ...a,
        action: a.result,
        method: job.method,
        paths: job.paths,
        environment: job.environment,
        requirement: job.requirement,
      },
      g,
      env.actor
    )
    job.status = a.result
    job.evidence_id = result.evidence_id
    attempt.finished_at = utc()
    return { ...result, job_id: job.id, status: job.status }
  }
  if (a.action === 'reissue') {
    const previous = job.attempts.at(-1)
    previous.cancelled_at = utc()
    previous.reason = required(a.reason, 'reason')
  }
  const attempt = {
    ticket: id('attempt'),
    epoch: t.epoch,
    task_rev: t.rev,
    actor: env.actor,
    at: utc(),
    snapshot: g.snapshot_id,
    impact_seq: s.impact_seq,
    policy: s.policy,
    knowledge: s.knowledge_rev,
  }
  job.attempts.push(attempt)
  invalidateReviews(s)
  return { job_id: job.id, ticket: attempt.ticket, status: job.status }
}
