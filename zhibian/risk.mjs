import { distinct, ensure, id, required, utc } from './common.mjs'
import { invalidateReviews, matches } from './tracking.mjs'

function checkProof(s, r, g, ids) {
  ensure(ids?.length, 'MISSING_EVIDENCE', 'Link retest evidence for the current revision.')
  for (const key of ids) {
    const e = s.evidence[key]
    ensure(
      e &&
        e.task === r.task &&
        e.result === 'pass' &&
        !e.revoked &&
        !e.invalidated &&
        e.snapshot_id === g.snapshot_id &&
        e.environment === r.environment &&
        e.paths.some((p) => matches(r.scope, p)),
      'RETEST_SCOPE',
      'Evidence does not match the target, task, revision or environment.'
    )
  }
}
export function refreshRisks(s) {
  for (const r of Object.values(s.issues)) {
    if (!['verified', 'not_affected'].includes(r.status)) continue
    if (!r.proof_refs.every((k) => s.evidence[k] && !s.evidence[k].revoked && !s.evidence[k].invalidated)) {
      r.status = 'reopened'
      r.treatment = 'reopened'
      r.impact_status = 'investigating'
      r.rev++
      r.timeline.push({ action: 'proof_invalidated', seq: s.seq, proof_refs: r.proof_refs })
      s.risk_seq = s.seq
      invalidateReviews(s)
    }
  }
}
export function riskUpdate(s, t, a, g, env) {
  const reason = required(a.reason, 'reason')
  const evidence_ids = distinct(a.evidence_ids || [])
  let r = s.issues[a.risk_id]
  if (a.action === 'record') {
    const category = a.category || 'unknown',
      severity = a.severity || 'unknown'
    ensure(
      ['security', 'functional', 'compatibility', 'data', 'operational', 'unknown'].includes(category) &&
        ['critical', 'high', 'medium', 'low', 'unknown'].includes(severity),
      'INVALID_INPUT',
      'Invalid issue category or severity.'
    )
    const key = id('risk')
    r = {
      id: key,
      task: t.task_id,
      feature_id: a.feature_id || null,
      category,
      severity,
      rev: 0,
      status: 'open',
      scope: required(a.scope, 'scope'),
      owner: required(a.owner, 'owner'),
      title: required(a.title, 'title'),
      due: a.due || null,
      environment: a.environment || 'local',
      observed_snapshot: g.snapshot_id,
      impact_status: 'investigating',
      treatment: 'open',
      next: required(a.next, 'next'),
      timeline: [],
      proof_refs: [],
      mustResolve: ['critical', 'high', 'unknown'].includes(severity) || category === 'security',
    }
    s.issues[key] = r
  } else {
    ensure(r && r.task === t.task_id, 'UNKNOWN_RISK', 'Issue not found.')
    ensure(a.risk_rev === r.rev, 'STALE_REVISION', 'Issue updated. Refresh before continuing.')
    if (a.action === 'assess') {
      ensure(
        ['affected', 'not_affected', 'investigating', 'unknown'].includes(a.impact_status),
        'INVALID_INPUT',
        'Provide an impact assessment.'
      )
      if (a.impact_status === 'not_affected') checkProof(s, r, g, evidence_ids)
      r.impact_status = a.impact_status
      r.status = a.impact_status === 'not_affected' ? 'not_affected' : 'open'
      r.treatment = r.status === 'not_affected' ? 'not_applicable' : 'open'
    } else if (a.action === 'treat') {
      ensure(['mitigated', 'open', 'accepted_until'].includes(a.treatment), 'INVALID_INPUT', 'Specify a treatment.')
      if (a.treatment === 'accepted_until') {
        ensure(
          !r.mustResolve && a.due && Date.parse(a.due) > Date.now() && env.admin,
          'ACCESS_DENIED',
          'Only a coordinator can accept a noncritical issue for a limited period.'
        )
      }
      r.status = r.treatment = a.treatment
    } else if (a.action === 'retest') {
      checkProof(s, r, g, evidence_ids)
      r.status = r.treatment = 'verified'
      r.impact_status = 'fixed'
      r.verified_snapshot = g.snapshot_id
    } else {
      ensure(a.action === 'reopen', 'INVALID_INPUT', 'Unknown issue action.')
      r.status = r.treatment = 'reopened'
      r.impact_status = 'investigating'
    }
  }
  if (a.due) {
    ensure(Number.isFinite(Date.parse(a.due)), 'INVALID_INPUT', 'Invalid deadline format.')
    r.due = a.due
  }
  if (a.next) r.next = required(a.next, 'next')
  r.proof_refs = evidence_ids
  r.rev++
  r.timeline.push({
    at: utc(),
    seq: s.seq,
    actor: env.actor,
    action: a.action,
    reason,
    snapshot: g.snapshot_id,
    environment: r.environment,
    status: r.status,
    treatment: r.treatment,
    impact_status: r.impact_status,
    evidence_ids,
  })
  s.risk_seq = s.seq
  invalidateReviews(s)
  return { risk_id: r.id, risk_rev: r.rev, status: r.status, feature_id: r.feature_id }
}

const protectedLabel = 'Restricted issue. Ask an authorized risk reviewer to verify it.'
function canReadDetails(env) {
  return env.authenticated && env.roles.includes('risk_reader')
}
export function riskView(r, env, ledger) {
  if (!r.restricted || !canReadDetails(env)) return r
  const { details, timeline } = ledger.json(r.confidential_ref)
  return { ...r, ...details, timeline: r.timeline.map((item, i) => ({ ...item, ...timeline[i] })) }
}
export function submitRisk(s, t, a, g, env, ledger) {
  ensure(a.action !== 'record' || !a.risk_id, 'INVALID_INPUT', 'The service assigns IDs to new issues.')
  const prior = a.action === 'record' ? null : s.issues[a.risk_id]
  if (prior && a.visibility)
    ensure(
      (prior.restricted ? 'restricted' : 'project') === a.visibility,
      'INVALID_INPUT',
      'An update cannot change access to archived material.'
    )
  const restrict = a.action === 'record' ? a.visibility === 'restricted' : !!prior?.restricted
  if (!restrict) return riskUpdate(s, t, a, g, env)
  ensure(canReadDetails(env), 'ACCESS_DENIED', 'Restricted issues require personal credentials and risk review access.')
  if (prior) s.issues[a.risk_id] = riskView(prior, env, ledger)
  const result = riskUpdate(s, t, a, g, env)
  const r = s.issues[result.risk_id]
  const details = { title: r.title, scope: r.scope, owner: r.owner, environment: r.environment, next: r.next }
  const timeline = r.timeline.map((x) => ({ reason: x.reason, environment: x.environment }))
  const ref = ledger.save({ details, timeline })
  Object.assign(r, {
    restricted: true,
    confidential_ref: ref,
    title: protectedLabel,
    scope: 'restricted',
    owner: 'restricted',
    next: 'An authorized reviewer is required.',
    environment: 'restricted',
  })
  for (const item of r.timeline) {
    if (item.reason) item.reason = protectedLabel
    if (item.environment) item.environment = 'restricted'
  }
  return { ...result, restricted: true }
}
