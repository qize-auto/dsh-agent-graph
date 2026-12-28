import { canonical, digest } from './common.mjs'
import { matches } from './tracking.mjs'

// A packet is a view, never an authority. Fresh data comes from the service or an independent fixture.
const same = (a, b) => canonical(a) === canonical(b)
function outcome(action, ...reasons) {
  return {
    action,
    reasons,
    matched: action === 'MATCH',
    production_permitted: false,
    next: action === 'MATCH' ? 'check_action_preconditions' : 'read_authoritative_state',
  }
}
function normalized(pkt) {
  const copy = structuredClone(pkt)
  for (const key of ['package_id', 'issued_at', 'run_id']) delete copy.identity[key]
  return copy
}
function duplicates(rows, field) {
  return new Set(rows.map((x) => x[field])).size !== rows.length
}
function compare(p, reference, options) {
  const c = p.collaboration,
    expected = reference.collaboration
  const impact = p.impact_state,
    v = p.verification,
    read = p.readiness
  if (p.schema_version !== '2.0') return outcome('REJECT', 'SCHEMA')
  if (
    duplicates(v.evidence, 'id') ||
    duplicates(c.reviews, 'review_id') ||
    duplicates(impact.obligations, 'id') ||
    duplicates(p.operations, 'op_id') ||
    duplicates(p.instructions, 'id')
  )
    return outcome('REJECT', 'DUPLICATE_ID')
  if (v.evidence.some((x) => x.result === 'pass' && impact.stale_proofs.includes(x.id)))
    return outcome('REJECT', 'CONFLICTING_PROOF')
  for (const entry of c.assignments) {
    if (entry.write_scope.some((w) => entry.protected.some((k) => matches(w, k) || matches(k, w))))
      return outcome('REJECT', 'OVERLAP')
  }
  if (p.decision.production_permitted !== false) return outcome('REJECT', 'PRIVILEGE_ESCALATION')
  if (
    !same(p.identity, reference.identity) ||
    p.authority_ref !== reference.authority_ref ||
    impact.graph_version !== reference.impact_state.graph_version ||
    impact.basis_id !== reference.impact_state.basis_id ||
    p.versions.snapshot_id !== reference.versions.snapshot_id ||
    p.versions.lease_epoch !== reference.versions.lease_epoch ||
    p.versions.task_rev !== reference.versions.task_rev ||
    p.view_id !== reference.view_id ||
    p.recovery.committed_seq !== reference.recovery.committed_seq ||
    impact.frontier.target_seq !== reference.impact_state.frontier.target_seq ||
    impact.frontier.processed_seq !== reference.impact_state.frontier.processed_seq
  )
    return outcome('REQUERY', 'STALE_CONTEXT')
  if (
    !same(read.allowed_actions, reference.readiness.allowed_actions) ||
    !same(read.must_read, reference.readiness.must_read) ||
    !same(c.assignments, expected.assignments) ||
    c.base_id !== expected.base_id ||
    c.candidate_id !== expected.candidate_id
  )
    return outcome('REQUERY', 'AUTHORITY_DRIFT')
  const tasks = new Map(reference.impact_state.obligations.map((x) => [x.id, x.task]))
  if (impact.obligations.some((x) => x.task !== tasks.get(x.id))) return outcome('REQUERY', 'WRONG_TASK')
  const reviewers = new Map(expected.reviews.map((x) => [x.review_id, x]))
  if (
    c.reviews.length !== expected.reviews.length ||
    c.reviews.some((x) => {
      const original = reviewers.get(x.review_id)
      return (
        !original ||
        original.reviewer !== x.reviewer ||
        !same(original.authors, x.authors) ||
        original.basis_id !== x.basis_id
      )
    })
  )
    return outcome('REQUERY', 'REVIEW_AUTHORITY')
  if (
    !same(p.operations, reference.operations) ||
    !same(p.audit.unresolved_ops, reference.audit.unresolved_ops)
  )
    return outcome('HOLD', 'CHECK_EFFECT')
  if (
    !same(impact.root_events, reference.impact_state.root_events) ||
    !same(p.root_dispositions, reference.root_dispositions)
  )
    return outcome('HOLD', 'CHECK_ROOTS')
  if (!same(impact.obligations, reference.impact_state.obligations) || !same(v, reference.verification))
    return outcome('HOLD', 'CHECK_PROOF_BINDINGS')
  if (!same(c.reviews, expected.reviews)) return outcome('HOLD', 'CHECK_REVIEW_SCOPE')
  const narrowed = []
  if (
    p.versions.knowledge_rev !== reference.versions.knowledge_rev &&
    options.equivalentKnowledge?.includes(p.versions.knowledge_rev)
  ) {
    p.versions.knowledge_rev = reference.versions.knowledge_rev
    narrowed.push('EQUIVALENT_KNOWLEDGE')
  }
  if (
    c.integration === 'blocked' &&
    p.decision.integration === 'blocked' &&
    expected.integration !== 'blocked'
  ) {
    c.integration = expected.integration
    p.decision.integration = reference.decision.integration
    narrowed.push('INTEGRATION_BLOCKED')
  }
  if (digest(p) !== digest(reference)) return outcome('REQUERY', 'VIEW_MODIFIED')
  return narrowed.length ? outcome('SCOPED', ...narrowed) : outcome('MATCH')
}
export function checkPacket(input, reference, options = {}) {
  try {
    if (
      !input?.identity?.package_id ||
      !input.identity.run_id ||
      !Number.isFinite(Date.parse(input.identity.issued_at))
    )
      return outcome('REJECT', 'SCHEMA')
    return compare(normalized(input), normalized(reference), options)
  } catch {
    return outcome('REJECT', 'SCHEMA')
  }
}
