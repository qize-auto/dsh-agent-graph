import path from 'node:path'
import { facts } from './intelligence.mjs'
import { knowledgeSummary } from './wiki.mjs'
import { distinct, digest, safeLabel, id, ensure, page } from './common.mjs'

// Citation IDs in existing handoff packets include these original scope keys.
// Keep the persisted keys stable when changing the labels shown to readers.
const scopeLabels = {
  静态读取: 'Static inspection',
  本轮授权盘点: 'Authorized inventory',
  项目声明: 'Project documentation',
  显式登记: 'Explicit record',
}

export function describe(snap, graph, state, t) {
  const sourceMap = new Map()
  const cite = (locator, kind = 'code', scopeKey = '静态读取') => {
    const version = graph.nodes[locator]?.hash || snap.snapshot_id
    const id = 'src-' + digest([locator, version, scopeKey]).slice(0, 16)
    sourceMap.set(id, { id, kind, locator, version, scope: scopeLabels[scopeKey] })
    return id
  }
  const chapters = []
  function chapter(topic, summary, refs = [], level = 'inferred') {
    const id = 'K' + String(chapters.length + 1).padStart(2, '0')
    chapters.push({
      id,
      topic,
      state: summary ? level : 'unknown',
      summary: summary || 'No verified material yet.',
      source_ids: distinct(refs),
    })
  }
  const fileNames = Object.keys(graph.nodes)
  const select = (regex) => fileNames.filter((p) => regex.test(p))
  const refs = (list, kind) => list.slice(0, 8).map((p) => cite(p, kind))
  const describePaths = (a, n = 6) => a.slice(0, n).join(', ') + (a.length > n ? ' and others (' + a.length + ' total)' : '')
  const intro = graph.docs.find((d) => /^readme\.md$/i.test(d.path)) || graph.docs.find((d) => d.purpose)
  const about = Object.fromEntries(
    facts(state, graph)
      .filter((x) => x.status === 'current')
      .map((x) => [x.topic, x])
  )
  let manifest
  try {
    manifest = JSON.parse(snap.files.find((f) => f.rel === 'package.json')?.content)
  } catch {}
  const purpose =
    about.purpose?.text || intro?.purpose || safeLabel(manifest?.description) || intro?.title || 'Purpose unverified'
  const src = cite('inventory:' + snap.snapshot_id, 'derived', '本轮授权盘点')
  const primary = intro
    ? [cite(intro.path, 'document', '项目声明')]
    : manifest
      ? [cite('package.json', 'config')]
      : [src]
  const approved = (key) => cite('decision:' + about[key].id, 'user', '显式登记')
  chapter(
    'Purpose and scope',
    purpose,
    about.purpose ? [approved('purpose')] : primary,
    about.purpose ? 'confirmed' : purpose === 'Purpose unverified' ? 'unknown' : 'inferred'
  )
  const domain = select(/(schema|models?|types?|validation|rules?|specs?|terms?)[./\\]/i)
  chapter(
    'Terminology and rules',
    about.rules?.text || describePaths(domain),
    about.rules ? [approved('rules')] : refs(domain)
  )
  const modules = distinct(fileNames.filter((p) => p.includes('/')).map((p) => p.split('/')[0]))
  const architecture =
    about.architecture?.text ||
    'Modules include ' + (describePaths(modules, 10) || 'repository root') + ', ' + graph.edges.length + ' recorded relationships'
  chapter(
    'Architecture',
    architecture,
    about.architecture ? [approved('architecture')] : [src],
    about.architecture ? 'confirmed' : 'partial'
  )
  const inputs = select(
    /(^|\/)(main|app|cli|start|run|server|index|manage|__main__)\.[a-z0-9]+$|(^|\/)(dockerfile|makefile|package.json|pyproject.toml|compose.ya?ml)$/i
  )
  const scripts = Object.keys(manifest?.scripts || {}).filter((k) => /^[a-z:-]+$/i.test(k))
  chapter(
    'Build and startup',
    describePaths(inputs) + (scripts.length ? '. Declared scripts include ' + describePaths(scripts) : ''),
    refs(inputs)
  )

  const chains = []
  const outgoing = new Map()
  for (const e of graph.edges)
    if (e.provenance !== 'inferred') {
      if (!outgoing.has(e.from)) outgoing.set(e.from, [])
      outgoing.get(e.from).push(e.to)
    }
  const seeds = distinct([
    ...inputs,
    ...graph.symbols.filter((x) => x.type === 'route').map((s) => s.path),
    ...outgoing.keys(),
  ])
  const chainRefs = []
  for (const start of seeds) {
    const trail = [start]
    while (trail.length < 6) {
      const next = outgoing.get(trail.at(-1))?.find((p) => !trail.includes(p))
      if (!next) break
      trail.push(next)
    }
    if (trail.length > 1) {
      chains.push(trail.join(' → '))
      chainRefs.push(...trail)
    }
    if (chains.length >= 5) break
  }
  if (!chains.length) chains.push('No static flow identified. Check runtime evidence.')
  chapter(
    'Core workflow',
    about.flow?.text || 'Example dependency chain. Execution order is unverified. ' + chains[0],
    about.flow ? [approved('flow')] : refs(chainRefs),
    'partial'
  )
  const data = select(/(?:sql|storage|repository|migrat|data|cache|db[./]|\.proto)/i)
  chapter('Data lifecycle', about.data?.text || describePaths(data), about.data ? [approved('data')] : refs(data))
  const routes = graph.symbols.filter((s) => s.type === 'route')
  const contracts = graph.edges.filter((e) => e.type === 'contract' || e.type === 'route')
  chapter(
    'External contracts',
    about.contracts?.text ||
      describePaths([...routes.map((s) => s.name), ...contracts.map((e) => e.reason)].filter(Boolean)),
    about.contracts
      ? [approved('contracts')]
      : refs(distinct([...routes.map((r) => r.path), ...contracts.map((e) => e.from)])),
    'partial'
  )
  const config = select(/config|\.ya?ml$|toml$|package(-lock)?\.json$|\.ini$/i)
  chapter('Configuration and environment', describePaths(config) || 'Runtime unverified', refs(config, 'config'), 'partial')
  const tests = fileNames.filter((p) => graph.nodes[p].test)
  chapter(
    'Testing and release',
    tests.length ? 'Test candidates include ' + describePaths(tests) + '. Execution is unverified.' : null,
    refs(tests, 'test'),
    'partial'
  )
  const decisions = select(/changelog|decisions?|adr[-./]|work_log|handoff|history/i)
  chapter(
    'Decisions and history',
    t?.decisions?.at(-1) || describePaths(decisions),
    [...refs(decisions, 'document'), ...(t?.decisions?.length ? [cite(t.task_id, 'history')] : [])],
    'partial'
  )
  const rules = select(/agents\.md|contributing|security|risk/i)
  chapter(
    'Risks and restrictions',
    t?.constraints?.join('. ') || describePaths(rules) || 'Write scope unconfirmed',
    [...refs(rules, 'document'), ...(t ? [cite(t.task_id, 'history')] : [])],
    'partial'
  )
  const dirty = snap.git ? distinct([...snap.git.staged, ...snap.git.unstaged, ...snap.git.untracked]) : []
  chapter(
    'Current work',
    t
      ? t.goal + '. Next step — ' + t.next
      : dirty.length
        ? 'Unattributed workspace changes in ' + describePaths(dirty)
        : 'No task selected',
    t ? [cite(t.task_id, 'history')] : [src],
    t ? 'confirmed' : 'partial'
  )
  chapter(
    'Evidence and gaps',
    'Found ' +
      fileNames.length +
      ' objects, ' +
      graph.gaps.length +
      ' analysis gaps and ' +
      snap.excluded.length +
      ' excluded directories. Verify external claims and historical intent separately.',
    [src],
    'partial'
  )
  return {
    project: {
      purpose,
      boundary:
        about.boundary?.text || 'Authorized root ' + path.basename(state?.root || '.') + '. Static material does not authorize execution.',
      architecture,
      chains,
      chapters,
    },
    sources: [...sourceMap.values()],
  }
}

export function resumePacket(env, state, task, snap, g, result) {
  const { project, sources } = describe(snap, g, state, task)
  const evidence = Object.values(state.evidence).filter((e) => !task || e.task === task.task_id)
  const obligations = Object.values(state.obligations)
  const scope = task?.task_id || state.project_id
  const instructions = task?.instructions || []
  for (const item of instructions)
    sources.push({
      id: item.id,
      kind: 'user',
      locator: task.task_id,
      version: String(item.rev),
      scope: 'User-recorded constraint or decision',
    })
  for (const e of evidence)
    sources.push({ id: e.id, kind: 'history', locator: e.id, version: e.snapshot_id, scope: e.method })
  const latest = task?.checkpoint || state.last_checkpoint
  const cp = state.checkpoints[latest]
  const checks = obligations.map((x) => ({
    id: x.id,
    generation: x.generation,
    task: x.task,
    object: x.object,
    requirement: x.claim,
    state: x.state,
    causes: x.causes.map((c) => c.id),
    covered: x.causes.filter((c) => !x.remaining.some((q) => q.id === c.id)).map((c) => c.id),
    proofs: x.proofs,
  }))
  const roots = new Map()
  for (const item of obligations)
    for (const cause of item.causes) {
      if (!roots.has(cause.root)) roots.set(cause.root, new Set())
      roots.get(cause.root).add(item.id)
    }
  const must = distinct([
    'K01',
    'K11',
    'K12',
    'K13',
    ...instructions.filter((i) => i.status === 'active').map((i) => i.id),
    ...evidence.filter((e) => e.result === 'fail' && !e.revoked && !e.resolved).map((e) => e.id),
    ...result.in_flight,
    ...result.failed_tests.map((x) => x.receipt_id),
    ...result.open_risks.map((x) => x.id),
    ...result.effects.map((x) => x.op_id),
  ])
  const own =
    !env.unsafeClock &&
    !env.compatibility &&
    env.mode !== 'inspect' &&
    (!env.authenticated || env.roles.includes('worker')) &&
    !!task &&
    env.actor === task.owner &&
    (task.writerBinding ?? null) === (env.writerBinding ?? null) &&
    task.until > Date.now() &&
    !task.offer
  const next = task?.next || 'Check the project, edit boundaries and unattributed changes before selecting a task.'
  const graphBasis = result.basis_id
  const risk = result.open_risks
  const seq = state.seq
  const pending = state.changesets.find((x) => state.unsettled.includes(x.id))
  const nodeChanges = state.changesets.flatMap((c) =>
    c.initial.map((o) => ({
      id: c.id + '-' + o.path,
      target: o.path,
      layer:
        o.layer === 'index'
          ? 'index'
          : o.layer
            ? 'mixed'
            : o.type === 'deleted'
              ? 'deleted'
              : o.type === 'added'
                ? 'untracked'
                : 'working',
      origin: 'unattributed',
      before_ref: o.before_ref || o.before || null,
      after_ref: o.after_ref || o.after || null,
      summary: o.type,
    }))
  )
  const cv = { stable: !result.dirty, full_comparison: 'pending', status: result.status, decision_id: null }
  const critical = distinct(g.gaps.map((x) => x.kind + ' ' + x.path))
  const profile = env.mode === 'demo' ? 'simulation' : 'read_only'
  const data = {
    schema_version: '2.0',
    required_features: [
      'impact_state',
      'collaboration',
      'scope_binding',
      'retention',
      'effect_keys',
      'authority_lookup',
      'risk_scope',
      'proof_binding',
      'knowledge_layer',
    ],
    profile,
    view_id: digest([seq, graphBasis, scope, env.actor]),
    identity: {
      package_id: id('packet'),
      project_id: state.project_id,
      workspace_id: state.workspace_id,
      task_id: task?.task_id || null,
      run_id: env.run,
      issued_at: new Date().toISOString(),
      policy_version: state.policy,
      origin: result.dirty ? 'drift' : task?.offer ? 'planned' : task ? 'recovered' : 'first_open',
    },
    versions: {
      snapshot_id: g.snapshot_id,
      knowledge_rev: state.knowledge_rev || 0,
      task_rev: task?.rev || 0,
      event_seq: seq,
      checkpoint_id: latest || null,
      lease_epoch: task?.epoch || 0,
    },
    project,
    knowledge: knowledgeSummary(state),
    instructions: instructions.map(({ rev: _rev, ...q }) => q),
    work: {
      goal: task?.goal || 'Inspect the current project',
      acceptance: task?.criteria || [],
      done: distinct(task?.done || []),
      in_progress: distinct(task?.notes || []),
      failed_attempts: distinct(task?.failures || []),
      decisions: distinct(task?.decisions || []),
      blockers: result.reasons,
      next_action: next,
      stop_conditions: task?.constraints || [],
    },
    changes: nodeChanges,
    verification: {
      predictions: distinct(
        Object.values(state.plans)
          .filter((p) => p.task === scope)
          .flatMap((p) => p.predictions)
      ),
      required: result.required.map((r) => r.id + ' ' + r.object + ' ' + r.claim),
      hints: result.hints.map((r) => r.id + ' ' + r.object),
      historical: state.historical || [],
      unmapped: critical,
      failed: distinct([
        ...evidence.filter((e) => e.result === 'fail' && !e.revoked && !e.resolved).map((e) => e.id),
        ...result.failed_tests.map((x) => x.receipt_id),
      ]),
      expired: evidence.filter((e) => e.revoked || e.invalidated).map((e) => e.id),
      waivers: result.waivers.map((w) => w.id),
      evidence: evidence.map((e) => ({
        id: e.id,
        subject: e.claim,
        result: e.revoked || e.invalidated ? 'invalidated' : e.result === 'note' ? 'unknown' : e.result,
        scope: e.detail,
        snapshot_id: e.snapshot_id,
        source_ids: [e.id],
      })),
      bindings: evidence.flatMap((e) =>
        (e.requirements.length ? e.requirements : [null]).map((k) => ({
          evidence_id: e.id,
          claim_id: e.claim,
          subject_id: e.snapshot_id,
          basis_id: e.basis,
          obligation_id: k,
          cause_ids: distinct(e.cause_ids),
          method: e.method,
          environment: e.environment || 'local',
          input_digest: digest(e.input_hashes),
          disposition:
            e.invalidated || e.revoked
              ? 'stale'
              : e.resolved
                ? 'historical'
                : e.result === 'fail'
                  ? 'failed'
                  : e.result === 'note'
                    ? 'historical'
                    : 'current',
        }))
      ),
    },

    sources,
    paging: { total_chapters: 13, returned_chapters: 13, more: [], cursor: null },
    recovery: {
      requested: 'local',
      achieved: cp ? 'local' : 'observed',
      committed_seq: seq,
      replicated_seq: 0,
      manifest_ref: cp?.manifest || null,
      included: cp ? [cp.checkpoint_id] : [],
      excluded: distinct([...(cp?.excluded || snap.excluded), ...(state.origin?.excluded || [])]),
      gaps: cp
        ? distinct([
            ...cp.gaps,
            ...(state.origin?.gaps || []),
            ...(state.latest_capture && state.last_checkpoint !== state.latest_capture
              ? ['The latest capture was incomplete. Using working snapshot ' + state.last_checkpoint]
              : []),
          ])
        : ['No recoverable checkpoint is available.'],
    },
    operations: Object.values(state.effects).map((x) => ({
      op_id: x.op_id,
      effect: x.effect || 'local',
      status: x.state,
      description: x.description,
      query_key: x.effect_key,
      safe_next: 'Verify the receipt and actual state first.',
    })),
    readiness: {
      understanding: 'partial',
      continuation: own ? 'limited' : 'inspect',
      gate: result.status,
      holder: !env.unsafeClock && task?.until > Date.now() && !task?.offer ? task.owner : null,
      must_read: must,
      unread: must.filter((x) => !own || !task?.ack?.includes(x)),
      allowed_actions: own ? ['read', 'plan', 'inspect_changes', 'local_review'] : ['read', 'inspect_changes'],
      first_safe_action: next,
      risks: distinct([
        ...result.reasons,
        ...facts(state, g)
          .filter((x) => x.status === 'stale')
          .map((x) => 'STALE_FACT ' + x.topic + ' ' + x.mismatched.join(', ')),
        ...risk.map((r) => r.title),
        ...(env.unsafeClock ? ['CLOCK_ROLLBACK'] : []),
      ]),
    },

    impact_state: {
      scope_id: scope,
      basis_id: graphBasis,
      graph_version: g.graph_version,
      policy_version: state.policy,
      root_events: [...roots.keys()],
      frontier: {
        target_seq: seq,
        processed_seq: pending ? Math.max(0, (pending.seq || 1) - 1) : seq,
        missing_ranges: pending ? [(pending.seq || 1) + '-' + seq] : [],
        queued: state.unsettled,
        in_flight: [...result.in_flight, ...result.effects.map((e) => e.op_id)],
        undelivered: [],
      },
      unknown_critical: critical,
      stale_proofs: evidence.filter((e) => e.invalidated || e.revoked).map((e) => e.id),
      obligations: checks,
      recheck: obligations.filter((o) => o.state === 'reopened').map((x) => x.id),
      convergence: cv,
    },
    collaboration: {
      mode: Object.keys(state.teams).length ? 'managed' : task ? 'single' : 'observe',
      team_id: task?.team_id || null,
      parent_task_id: task?.parent || null,
      base_id: task?.baseline || state.initial || null,
      candidate_id: g.snapshot_id,
      assignments: Object.values(state.tasks).map((t) => ({
        task: t.task_id,
        owner: t.owner,
        write_scope: t.scope,
        protected: t.protected,
        reviewers: t.reviewers,
        epoch: t.epoch,
        tree_id: state.workspace_id,
      })),
      conflicts: Object.values(state.reviews)
        .filter((r) => r.status === 'changes_requested')
        .map((x) => x.id),
      needs_review: Object.values(state.reviews)
        .filter((r) => r.status === 'pending')
        .map((x) => x.id),
      notices: distinct((task?.notices || []).map((n) => n.id + ' ' + n.path)),
      reviews: Object.values(state.reviews).map((r) => ({
        review_id: r.id,
        reviewer: r.reviewer,
        authors: r.authors,
        scope: r.scope,
        candidate_id: r.candidate,
        basis_id: r.basis,
        verdict: r.status,
        evidence_ids: r.evidence,
      })),
      integration: 'not_applicable',
      protection: env.mode === 'demo' ? 'isolated_preview' : 'observation',
    },
    subject: {
      subject_id: g.snapshot_id,
      kind: 'workspace',
      environment: 'local',
      content_ref: state.graph_ref || g.snapshot_id,
      basis_id: graphBasis,
      scope: 'Static review of the working directory',
      source_subjects: [],
    },
    authority_ref: env.policyHash,
    audit: {
      op_ids: Object.values(state.effects).map((e) => e.op_id),
      change_ids: state.changesets.map((x) => x.id),
      feature_ids: Object.keys(state.features),
      event_head: seq,
      unresolved_ops: result.effects.map((x) => x.op_id),
      capture: env.mode === 'demo' ? 'isolated' : 'observed',
      history_ref: state.project_id,
      external_effects: [],
    },
    retention: {
      required: env.mode === 'demo' ? 'demo' : env.strict ? 'strict' : 'observation',
      sealed_seq: 0,
      receipt_refs: [],
      policy_ref: state.policy,
      independent_lock: 'unknown',
      drill: 'unverified',
      drill_ref: null,
      recoverable_through: cp?.seq || 0,
      missing_objects: [],
      exception_refs: [],
    },
    decision: {
      subject_id: g.snapshot_id,
      action: 'inspect',
      authorization: env.mode === 'demo' ? 'simulation_only' : 'limited',
      scope: 'Static review of the working directory',
      validation: result.status,
      integration: 'not_applicable',
      delivery: 'not_requested',
      production_permitted: false,
      required_review_count: task?.domains?.length || 0,
      required_review_domains: task?.domains || [],
      decision_ref: null,
    },
    root_dispositions: [...roots].map(([root, set]) => ({
      root_event: root,
      state: checks.some((r) => set.has(r.id) && r.state !== 'closed') ? 'active' : 'covered',
      obligations: [...set],
      reason_ref: 'history:' + root,
    })),
    risk_scope: {
      assessment: 'not_checked',
      scope: 'Static project analysis',
      residual_ids: risk.map((r) => r.id),
      critical_unknown: critical,
      evidence_refs: [],
      check_limit: 'Operational and production safety require separate verification.',
      owner: task?.owner || null,
      review_trigger: 'Before merging',
    },
  }
  return data
}

// All sections of a large handoff stay addressable on the same project, actor, revision and task.
const pageable = [
  'changes',
  'instructions',
  'work.acceptance',
  'work.done',
  'work.in_progress',
  'work.failed_attempts',
  'work.decisions',
  'work.stop_conditions',
  'verification.predictions',
  'verification.required',
  'verification.hints',
  'verification.historical',
  'verification.unmapped',
  'verification.failed',
  'verification.expired',
  'verification.evidence',
  'verification.bindings',
  'recovery.excluded',
  'recovery.gaps',
  'operations',
  'readiness.must_read',
  'readiness.unread',
  'readiness.risks',
  'impact_state.root_events',
  'impact_state.unknown_critical',
  'impact_state.stale_proofs',
  'impact_state.obligations',
  'impact_state.recheck',
  'collaboration.assignments',
  'collaboration.conflicts',
  'collaboration.needs_review',
  'collaboration.notices',
  'collaboration.reviews',
  'audit.op_ids',
  'audit.change_ids',
  'audit.feature_ids',
  'audit.unresolved_ops',
  'root_dispositions',
  'risk_scope.residual_ids',
  'risk_scope.critical_unknown',
  'sources',
]
function packetField(packet, field) {
  ensure(pageable.includes(field), 'INVALID_INPUT', 'This handoff field is unavailable.')
  const [top, sub] = field.split('.')
  return sub ? [packet[top], sub] : [packet, top]
}
export function packetPage(packet, a) {
  ensure(a.view === packet.view_id, 'STALE_REVISION', 'The handoff changed. Call resume again.')
  const [obj, key] = packetField(packet, a.field)
  return { view: packet.view_id, section: 'packet', field: a.field, ...page(obj[key], a.offset, a.limit) }
}
export function compactPacket(packet) {
  for (const field of pageable) {
    const [obj, key] = packetField(packet, field)
    const list = obj[key]
    if (!list?.length) continue
    let size = 0,
      n = 0
    for (const item of list) {
      size += JSON.stringify(item).length
      if (size > 12000 || n >= 64) break
      n++
    }
    if (n < list.length) {
      packet.paging.more.push(field)
      obj[key] = list.slice(0, n)
    }
  }
  if (packet.paging.more.length) {
    packet.paging.cursor = packet.view_id
    packet.readiness.risks.push(
      'More pages are available. Call read with section=packet, field, view=paging.cursor and offset=0, then follow next.'
    )
    if (packet.paging.more.includes('readiness.must_read') || packet.paging.more.includes('instructions'))
      packet.readiness.continuation = 'inspect'
  }
  return packet
}
