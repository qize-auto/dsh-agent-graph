import { distinct, digest, ensure, id, page, projectPath, required, utc } from './common.mjs'

const active = (x) => x && !['superseded', 'rejected', 'archived'].includes(x.status)

function sourceFor(state, sourceId) {
  const source = state.sources?.[sourceId]
  ensure(source, 'UNKNOWN_SOURCE', 'Source not found.')
  return source
}

function claimSourceIds(state, claim) {
  return distinct(claim.source_refs || [])
}

function semanticConflict(left, right) {
  const tokenize = (text) => new Set(text.toLowerCase().split(/[\s,.;:!?，。；：！？()（）/\\]+/).filter((x) => x.length > 1))
  const a = tokenize(left.text), b = tokenize(right.text)
  const shared = [...a].filter((x) => b.has(x))
  const negative = (text) => /\b(not|no|without|disabled|false|never)\b|不|无|禁止|禁用|否定/u.test(text.toLowerCase())
  return shared.length >= 2 && negative(left.text) !== negative(right.text)
}

function markSourceDependents(state, sourceId, reason, event = null) {
  const changed = []
  const queue = event?.queue || Object.values(state.claims || {}).filter((x) => claimSourceIds(state, x).includes(sourceId)).map((x) => x.claim_id)
  const seen = new Set(event?.processed || [])
  const limit = event?.limit ?? Number.MAX_SAFE_INTEGER
  while (queue.length && changed.length < limit) {
    const claimId = queue.shift()
    if (seen.has(claimId)) continue
    seen.add(claimId)
    const claim = state.claims?.[claimId]
    if (!claim || !active(claim)) continue
    claim.status = claim.status === 'contradicted' ? claim.status : 'stale'
    claim.invalidated_by = reason
    claim.invalidated_at = utc()
    changed.push(claim.claim_id)
    const page = state.knowledge_pages?.[claim.page_id]
    if (page && !['contradicted', 'archived'].includes(page.status)) page.status = 'stale'
    for (const child of Object.values(state.claims || {}))
      if (child.depends_on_claims?.includes(claim.claim_id) && !seen.has(child.claim_id)) queue.push(child.claim_id)
  }
  if (event) {
    event.processed = [...seen]
    event.queue = queue
    event.status = queue.length ? 'partial' : 'complete'
    event.updated_at = utc()
  }
  return changed
}

function sourceSummary(source) {
  return {
    source_id: source.source_id,
    kind: source.kind,
    locator: source.locator,
    content_hash: source.content_hash,
    snapshot_id: source.snapshot_id,
    status: source.status,
    scope: source.scope,
    completeness: source.completeness,
    created_at: source.created_at,
  }
}

function lint(state, graph) {
  const findings = []
  const sources = state.sources || {}
  const pages = state.knowledge_pages || {}
  const claims = state.claims || {}
  const push = (kind, severity, object_id, detail, refs = []) =>
    findings.push({
      finding_id: id('lint'),
      kind,
      severity,
      object_id,
      detail,
      source_refs: refs,
      status: 'open',
      first_seen: utc(),
      last_seen: utc(),
    })
  for (const claim of Object.values(claims)) {
    if (!active(claim)) continue
    if (!claim.source_refs?.length) push('missing_source', 'error', claim.claim_id, 'Knowledge claim lacks a source.')
    for (const sourceId of claim.source_refs || []) {
      const source = sources[sourceId]
      if (!source) push('broken_source', 'block', claim.claim_id, 'Referenced source missing.', [sourceId])
      else if (source.status !== 'current')
        push('stale_source', source.status === 'invalidated' ? 'block' : 'error', claim.claim_id, 'Referenced source is stale.', [sourceId])
    }
    if (claim.status === 'stale') push('stale_claim', 'error', claim.claim_id, 'Recheck the knowledge claim.')
    if (claim.status === 'contradicted')
      push('contradiction', 'block', claim.claim_id, 'The knowledge claim has an unresolved conflict.', claim.contradiction_set || [])
  }
  const byTopic = new Map()
  for (const claim of Object.values(claims)) {
    if (!active(claim) || claim.status !== 'current') continue
    if (!byTopic.has(claim.topic)) byTopic.set(claim.topic, [])
    byTopic.get(claim.topic).push(claim)
  }
  for (const [topic, rows] of byTopic) {
    const texts = distinct(rows.map((x) => x.text))
    if (texts.length > 1)
      push('conflict', 'block', topic, 'Multiple current conclusions for one topic.', rows.map((x) => x.claim_id))
    for (let i = 0; i < rows.length; i++)
      for (let j = i + 1; j < rows.length; j++)
        if (semanticConflict(rows[i], rows[j]))
          push('semantic_conflict', 'block', topic, 'Conflicting conclusions for the same topic.', [rows[i].claim_id, rows[j].claim_id])
  }
  const semanticGroups = new Map()
  for (const claim of Object.values(claims)) {
    if (!active(claim)) continue
    if (!semanticGroups.has(claim.topic)) semanticGroups.set(claim.topic, [])
    semanticGroups.get(claim.topic).push(claim)
  }
  for (const [topic, rows] of semanticGroups) {
    for (let i = 0; i < rows.length; i++)
      for (let j = i + 1; j < rows.length; j++)
        if (semanticConflict(rows[i], rows[j]))
          push('semantic_conflict', 'block', topic, 'Historical or current claims contradict one another.', [rows[i].claim_id, rows[j].claim_id])
  }
  for (const item of Object.values(pages)) {
    if (active(item) && !(item.claim_ids || []).length)
      push('orphan_page', 'warn', item.page_id, 'Knowledge page contains no claims.')
  }
  for (const gap of graph?.gaps || [])
    if (['missing_export', 'missing_contract_endpoint', 'unresolved', 'unreadable_directory', 'unreadable_or_unstable', 'max_files'].includes(gap.kind))
      push('graph_gap', 'block', gap.path || gap.kind, 'Project coverage gaps remain.')
  for (const change of state.unsettled || []) push('unreplayed_change', 'block', change, 'Knowledge or impact replay is pending.')
  return findings
}

export function knowledgeQuery(state, action, input = {}) {
  if (action === 'list')
    return page(Object.values(state.knowledge_pages || {}).filter((x) => !input.status || x.status === input.status), input.offset, input.limit)
  if (action === 'claims')
    return page(Object.values(state.claims || {}).filter((x) => !input.status || x.status === input.status), input.offset, input.limit)
  if (action === 'sources')
    return page(Object.values(state.sources || {}).map(sourceSummary), input.offset, input.limit)
  if (action === 'lint')
    return page(state.lint_findings || [], input.offset, input.limit)
  if (action === 'causality')
    return page(state.knowledge_causality || [], input.offset, input.limit)
  if (action === 'read') {
    const item = state.knowledge_pages?.[input.page_id]
    ensure(item, 'UNKNOWN_KNOWLEDGE', 'Knowledge page not found.')
    return {
      page: item,
      claims: (item.claim_ids || []).map((x) => state.claims[x]).filter(Boolean),
      sources: (item.claim_ids || [])
        .flatMap((x) => state.claims[x]?.source_refs || [])
        .map((x) => state.sources?.[x])
        .filter(Boolean)
        .map(sourceSummary),
    }
  }
  if (action === 'source') return sourceSummary(sourceFor(state, input.source_id))
  ensure(false, 'INVALID_INPUT', 'Unknown knowledge query.')
}

export function knowledgeMutate(state, action, input, env, graph) {
  state.sources ??= {}
  state.knowledge_pages ??= {}
  state.claims ??= {}
  state.conflicts ??= {}
  state.lint_findings ??= []
  state.knowledge_candidates ??= {}
  state.knowledge_reviews ??= {}
  state.knowledge_combinations ??= {}
  state.knowledge_causality ??= []
  state.knowledge_seq = (state.knowledge_seq || 0) + 1
  state.knowledge_rev = state.knowledge_seq
  if (action === 'register') {
    const rel = projectPath(input.path)
    const node = graph.nodes[rel]
    ensure(node, 'UNKNOWN_PATH', 'Source path missing or unauthorized.')
    const source_id = id('source')
    state.sources[source_id] = {
      source_id,
      kind: input.kind || 'file',
      locator: rel,
      content_hash: node.hash,
      snapshot_id: graph.snapshot_id,
      status: 'current',
      scope: input.scope || 'project',
      completeness: graph.gaps.some((x) => x.path === rel) ? 'partial' : 'complete',
      created_by: env.actor,
      created_at: utc(),
      event_seq: state.seq,
    }
    return sourceSummary(state.sources[source_id])
  }
  if (action === 'invalidate') {
    const source = sourceFor(state, input.source_id)
    source.status = 'invalidated'
    source.invalidated_at = utc()
    const event = { invalidation_id: id('knowledge-invalidation'), source_id: source.source_id, reason: input.reason || 'source invalidated', at: utc(), processed: [], queue: Object.values(state.claims || {}).filter((x) => claimSourceIds(state, x).includes(source.source_id)).map((x) => x.claim_id), limit: input.batch_size || Number.MAX_SAFE_INTEGER }
    state.knowledge_causality.push(event)
    const claims = markSourceDependents(state, source.source_id, event.reason, event)
    return { source_id: source.source_id, status: source.status, invalidated_claims: claims, invalidation_id: event.invalidation_id, status_detail: event.status }
  }
  if (action === 'replay') {
    const event = state.knowledge_causality.find((x) => x.invalidation_id === input.invalidation_id)
    ensure(event, 'UNKNOWN_INVALIDATION', 'Invalidation event not found.')
    const batch = Math.max(1, Math.min(input.batch_size || 500, 500))
    const pending = event.queue.length ? event.queue : Object.values(state.claims || {}).filter((x) => claimSourceIds(state, x).includes(event.source_id)).map((x) => x.claim_id)
    event.queue = pending.slice(0, batch)
    event.limit = batch
    const before = event.processed.length
    const claims = markSourceDependents(state, event.source_id, event.reason, event)
    return { invalidation_id: event.invalidation_id, processed: event.processed.length - before, total: event.processed.length, remaining: event.queue.length, status: event.status, invalidated_claims: claims }
  }
  if (action === 'propose') {
    const source_ids = distinct(input.source_ids || [])
    ensure(source_ids.length, 'MISSING_SOURCE', 'A proposed claim needs at least one source.')
    for (const sourceId of source_ids) ensure(sourceFor(state, sourceId).status === 'current', 'STALE_SOURCE', 'Only current sources can be cited.')
    const candidate_id = id('knowledge-candidate')
    state.knowledge_candidates[candidate_id] = {
      candidate_id,
      topic: required(input.topic, 'topic'),
      title: required(input.title || input.topic, 'title'),
      text: required(input.text, 'text'),
      source_refs: source_ids,
      created_by: env.actor,
      model: input.model || null,
      created_at: utc(),
      snapshot_id: graph.snapshot_id,
      task_id: input.task_id || null,
      status: 'proposed',
      review_domains: distinct(input.review_domains || []),
      review_ids: [],
      depends_on_claims: distinct(input.depends_on_claims || []),
      code_candidate_ids: distinct(input.code_candidate_ids || []),
    }
    return state.knowledge_candidates[candidate_id]
  }
  if (action === 'review_request') {
    ensure(env.authenticated, 'ACCESS_DENIED', 'Independent knowledge review requires personal credentials.')
    const candidate = state.knowledge_candidates[input.candidate_id]
    ensure(candidate?.status === 'proposed', 'UNKNOWN_KNOWLEDGE', 'Candidate missing or already committed.')
    const reviewer = required(input.reviewer, 'reviewer')
    ensure(reviewer !== env.actor, 'SELF_REVIEW', 'Authors cannot review their own proposals.')
    const domain = required(input.domain, 'domain')
    ensure(candidate.review_domains.includes(domain), 'INVALID_INPUT', 'Undeclared review domain.')
    const basis = digest([candidate.candidate_id, candidate.snapshot_id, candidate.source_refs, candidate.text, candidate.review_domains])
    ensure(
      !Object.values(state.knowledge_reviews).some(
        (x) => x.candidate_id === candidate.candidate_id && x.reviewer === reviewer && x.domain === domain && x.status === 'pending' && x.basis === basis
      ),
      'DUPLICATE_REVIEW',
      'This knowledge review has already been requested.'
    )
    const review = {
      review_id: id('knowledge-review'),
      candidate_id: candidate.candidate_id,
      reviewer,
      requester: env.actor,
      domain,
      basis,
      status: 'pending',
      at: utc(),
      opinions: [],
    }
    state.knowledge_reviews[review.review_id] = review
    candidate.review_ids.push(review.review_id)
    return review
  }
  if (action === 'review') {
    ensure(env.authenticated, 'ACCESS_DENIED', 'Independent knowledge review requires personal credentials.')
    const review = state.knowledge_reviews[input.review_id]
    ensure(review && review.reviewer === env.actor, 'ACCESS_DENIED', 'Only the assigned reviewer can submit a decision.')
    const candidate = state.knowledge_candidates[review.candidate_id]
    const basis = digest([candidate.candidate_id, candidate.snapshot_id, candidate.source_refs, candidate.text, candidate.review_domains])
    ensure(review.status === 'pending' && input.review_basis === basis, 'STALE_REVISION', 'The candidate or review basis changed.')
    ensure(['approve', 'reject', 'revoke'].includes(input.verdict), 'INVALID_INPUT', 'Invalid verdict.')
    if (input.verdict === 'revoke') {
      ensure(review.status === 'approved', 'NOT_READY', 'Only approvals can be revoked.')
      review.status = 'revoked'
    } else review.status = input.verdict === 'approve' ? 'approved' : 'rejected'
    review.opinions.push({ at: utc(), actor: env.actor, verdict: input.verdict, detail: required(input.detail, 'detail'), artifact_ref: required(input.artifact_ref, 'artifact_ref') })
    return { review_id: review.review_id, candidate_id: review.candidate_id, verdict: review.status, domain: review.domain, review_basis: basis }
  }
  if (action === 'combine') {
    const ids = distinct(input.candidate_ids || []).sort()
    ensure(ids.length >= 2, 'INVALID_INPUT', 'Combine at least two proposed claims.')
    const candidates = ids.map((x) => state.knowledge_candidates[x])
    ensure(candidates.every((x) => x?.status === 'proposed'), 'UNKNOWN_KNOWLEDGE', 'All candidates must have proposed status.')
    ensure(new Set(candidates.map((x) => x.snapshot_id)).size === 1, 'STALE_REVISION', 'Candidates belong to different snapshots.')
    const conflicts = []
    for (let i = 0; i < candidates.length; i++)
      for (let j = i + 1; j < candidates.length; j++)
        if (candidates[i].topic === candidates[j].topic && candidates[i].text !== candidates[j].text)
          conflicts.push({ left: candidates[i].candidate_id, right: candidates[j].candidate_id, topic: candidates[i].topic })
    const combination_id = id('knowledge-combination')
    const row = { combination_id, candidate_ids: ids, status: conflicts.length ? 'blocked' : 'pending_review', conflicts, created_by: env.actor, created_at: utc(), reviews: [] }
    state.knowledge_combinations[combination_id] = row
    if (conflicts.length) return row
    const approvals = []
    for (const candidate of candidates) {
      const reviews = candidate.review_ids.map((x) => state.knowledge_reviews[x]).filter((x) => x?.status === 'approved')
      for (const review of reviews) approvals.push(review)
      const domains = new Set(reviews.map((x) => x.domain))
      ensure(candidate.review_domains.every((x) => domains.has(x)), 'REVIEW_REQUIRED', 'The combination lacks independent knowledge review.')
    }
    ensure(new Set(approvals.map((x) => x.reviewer)).size >= 2, 'DISTINCT_REVIEWER', 'At least two independent reviewers are required.')
    row.status = 'ready'
    row.reviews = approvals.map((x) => x.review_id)
    return row
  }
  if (['commit', 'correct'].includes(action)) {
    const candidate = state.knowledge_candidates[input.candidate_id]
    ensure(candidate, 'UNKNOWN_KNOWLEDGE', 'Knowledge candidate not found.')
    ensure(candidate.snapshot_id === graph.snapshot_id, 'STALE_REVISION', 'The knowledge basis changed.')
    for (const candidateId of candidate.code_candidate_ids || []) {
      const code = Object.values(state.intents || {}).find((x) => x.candidate_id === candidateId)
      ensure(code && ['staged', 'committed'].includes(code.status) && code.task === candidate.task_id && code.baseline === graph.snapshot_id, 'STALE_REVISION', 'The knowledge and code candidates no longer share a task and snapshot.')
    }
    if (candidate.review_domains?.length) {
      const approved = candidate.review_ids
        .map((x) => state.knowledge_reviews[x])
        .filter((x) => x?.status === 'approved')
      ensure(candidate.review_domains.every((x) => approved.some((r) => r.domain === x)), 'REVIEW_REQUIRED', 'Independent domain review is missing.')
      ensure(new Set(approved.map((x) => x.reviewer)).size >= candidate.review_domains.length, 'DISTINCT_REVIEWER', 'The knowledge candidate needs independent reviewers.')
    }
    const page_id = input.page_id || id('knowledge-page')
    const existing = Object.values(state.claims).filter((x) => active(x) && x.topic === candidate.topic && x.text !== candidate.text)
    const claim_id = id('claim')
    const conflict_ids = []
    for (const prior of existing) {
      const conflict_id = id('conflict')
      state.conflicts[conflict_id] = {
        conflict_id,
        kind: existing.some((x) => semanticConflict(x, candidate)) ? 'semantic_conflict' : 'same_topic_different_claim',
        severity: 'block',
        left_claim: prior.claim_id,
        right_claim: claim_id,
        source_refs: distinct([...(prior.source_refs || []), ...candidate.source_refs]),
        status: 'open',
        created_at: utc(),
      }
      prior.status = 'contradicted'
      prior.contradiction_set = distinct([...(prior.contradiction_set || []), conflict_id])
      conflict_ids.push(conflict_id)
    }
    const claim = {
      claim_id,
      page_id,
      topic: candidate.topic,
      text: candidate.text,
      status: conflict_ids.length ? 'contradicted' : 'current',
      source_refs: candidate.source_refs,
      depends_on_claims: candidate.depends_on_claims || [],
      code_candidate_ids: candidate.code_candidate_ids || [],
      contradiction_set: conflict_ids,
      created_by: env.actor,
      model: candidate.model,
      snapshot_id: graph.snapshot_id,
      event_seq: state.seq,
    }
    state.claims[claim_id] = claim
    const target = state.knowledge_pages[page_id] || {
      page_id,
      topic: candidate.topic,
      title: candidate.title,
      claim_ids: [],
      status: 'current',
      created_at: utc(),
    }
    target.claim_ids = distinct([...target.claim_ids, claim_id])
    target.status = conflict_ids.length ? 'contradicted' : 'current'
    target.updated_at = utc()
    target.updated_by = env.actor
    target.snapshot_id = graph.snapshot_id
    state.knowledge_pages[page_id] = target
    candidate.status = 'committed'
    candidate.committed_claim = claim_id
    return { page: target, claim, conflicts: conflict_ids }
  }
  ensure(false, 'INVALID_INPUT', 'Unknown knowledge write action.')
}

export function runKnowledgeLint(state, graph) {
  state.lint_findings = lint(state, graph)
  state.last_lint = { at: utc(), count: state.lint_findings.length }
  return { count: state.lint_findings.length, findings: state.lint_findings }
}

export function releasePreflight(state, graph) {
  const lint = runKnowledgeLint(state, graph)
  const blockers = lint.findings.filter((x) => x.status === 'open' && ['block', 'error'].includes(x.severity))
  const stale = Object.values(state.claims || {}).filter((x) => ['stale', 'contradicted'].includes(x.status))
  const pendingReviews = Object.values(state.knowledge_reviews || {}).filter((x) => x.status === 'pending')
  return {
    release_permitted: blockers.length === 0 && stale.length === 0 && pendingReviews.length === 0,
    blockers: blockers.map((x) => x.finding_id),
    stale_claims: stale.map((x) => x.claim_id),
    pending_reviews: pendingReviews.map((x) => x.review_id),
    lint_count: lint.count,
    production_permitted: false,
  }
}

export function knowledgeSummary(state) {
  const pages = Object.values(state.knowledge_pages || {}).map((x) => ({
    page_id: x.page_id,
    topic: x.topic,
    title: x.title,
    status: x.status,
    revision: x.revision || 1,
    snapshot_id: x.snapshot_id || null,
    claim_ids: x.claim_ids || [],
  }))
  const claims = Object.values(state.claims || {})
  const stale = claims.filter((x) => x.status === 'stale').map((x) => x.claim_id)
  const contradicted = claims.filter((x) => x.status === 'contradicted').map((x) => x.claim_id)
  const lint_blockers = (state.lint_findings || [])
    .filter((x) => x.status === 'open' && ['block', 'error'].includes(x.severity))
    .map((x) => x.finding_id)
  const source_gaps = (state.lint_findings || [])
    .filter((x) => x.status === 'open' && ['missing_source', 'broken_source', 'stale_source'].includes(x.kind))
    .map((x) => x.finding_id)
  return {
    revision: state.knowledge_rev || 0,
    lineage: state.knowledge_lineage || null,
    pages,
    stale,
    contradicted,
    lint_blockers,
    source_gaps,
    counts: {
      pages: pages.length,
      claims: claims.length,
      stale: stale.length,
      contradicted: contradicted.length,
      lint_blockers: lint_blockers.length,
      source_gaps: source_gaps.length,
    },
  }
}

export function compileProjectKnowledge(state, project, sources, graph, env) {
  state.sources ??= {}
  state.knowledge_pages ??= {}
  state.claims ??= {}
  state.knowledge_seq = (state.knowledge_seq || 0) + 1
  state.knowledge_rev = state.knowledge_seq
  const sourceIds = new Map()
  for (const source of sources) {
    const existing = Object.values(state.sources).find(
      (x) => x.locator === source.locator && x.content_hash === source.version && x.status === 'current'
    )
    const sourceId = existing?.source_id || id('source')
    if (!existing)
      state.sources[sourceId] = {
        source_id: sourceId,
        kind: source.kind,
        locator: source.locator,
        content_hash: source.version,
        snapshot_id: graph.snapshot_id,
        status: 'current',
        scope: source.scope,
        completeness: 'complete',
        created_by: env.actor,
        created_at: utc(),
        event_seq: state.seq,
      }
    sourceIds.set(source.id, sourceId)
  }
  const compiled = []
  for (const chapter of project.chapters) {
    const pageId = 'page-' + digest([state.project_id, chapter.id]).slice(0, 24)
    const refs = distinct(chapter.source_ids.map((x) => sourceIds.get(x)).filter(Boolean))
    const oldPage = state.knowledge_pages[pageId]
    const oldClaim = oldPage?.claim_ids?.map((x) => state.claims[x]).find((x) => x?.status === 'current')
    if (oldClaim && oldClaim.text === chapter.summary && digest(refs) === digest(oldClaim.source_refs || [])) {
      compiled.push(oldPage)
      continue
    }
    if (oldClaim) {
      oldClaim.status = 'superseded'
      oldClaim.superseded_at = utc()
    }
    const claimId = id('claim')
    state.claims[claimId] = {
      claim_id: claimId,
      page_id: pageId,
      topic: chapter.topic,
      text: chapter.summary,
      status: chapter.state === 'unknown' ? 'unverified' : 'current',
      source_refs: refs,
      created_by: env.actor,
      model: env.model || null,
      snapshot_id: graph.snapshot_id,
      event_seq: state.seq,
    }
    const pageItem = {
      page_id: pageId,
      topic: chapter.topic,
      title: chapter.topic,
      claim_ids: [...(oldPage?.claim_ids || []), claimId],
      status: chapter.state === 'unknown' ? 'unverified' : 'current',
      revision: (oldPage?.revision || 0) + 1,
      snapshot_id: graph.snapshot_id,
      updated_at: utc(),
      updated_by: env.actor,
      generated: true,
    }
    state.knowledge_pages[pageId] = pageItem
    compiled.push(pageItem)
  }
  return { compiled: compiled.length, revision: state.knowledge_rev, pages: compiled.map((x) => x.page_id) }
}
