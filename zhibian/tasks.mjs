import { id, distinct, ensure, required, projectPath, utc } from './common.mjs'
import { hasRole } from './authority.mjs'
import { installRequirements, invalidateReviews, matches } from './tracking.mjs'

export const normalScopes = (paths = []) => distinct(paths.map((p) => (p === '*' ? '*' : projectPath(p))))
export const active = (t) => t?.owner && t.until > Date.now() && !t.offer
export function version(t) {
  return {
    task_id: t.task_id,
    task_rev: t.rev,
    lease_epoch: t.epoch,
    status: t.status,
    owner: t.owner,
    expires_at: t.until ? new Date(t.until).toISOString() : null,
    expired: Boolean(t.status === 'active' && t.until && t.until <= Date.now()),
  }
}
const instruction = (t, kind, text, supersedes = []) => {
  const key = id('instruction')
  const rec = {
    id: key,
    kind,
    text: required(text, 'text'),
    source_ids: [key],
    rev: t.rev,
    status: 'active',
    supersedes,
  }
  t.instructions.push(rec)
  return rec
}

export function ensureWriter(t, input, env) {
  ensure(t, 'UNKNOWN_TASK', 'Specify a task.')
  ensure(!t.team_id || !t.revoked, 'ACCESS_DENIED', 'Task authorization was revoked.')
  ensure(
    t.owner === env.actor &&
      active(t) &&
      t.epoch === input.lease_epoch &&
      (t.writerBinding ?? null) === (env.writerBinding ?? null),
    'NOT_OWNER',
    'Invalid holder, expiration or lease epoch. Check takeover status.'
  )
  ensure(input.task_rev === t.rev, 'STALE_REVISION', 'Task requirements or progress changed.')
}
function allocate(s, t, owner, env) {
  ensure(!t.boundClient || env.boundClient, 'ACCESS_DENIED', 'This task requires a separate client key.')
  t.writerBinding = env.writerBinding
  t.boundClient = env.boundClient
  t.epoch = ++s.nextEpoch
  t.owner = owner
  t.until = Date.now() + env.ttl * 1000
  t.offer = null
}
export function createTask(s, input, env, g) {
  const title = required(input.goal, 'goal')
  const task = {
    task_id: id('task'),
    goal: title,
    rev: 1,
    baseline: g.snapshot_id,
    baseline_ref: s.graph_ref,
    status: 'active',
    owner: null,
    scope: normalScopes(input.paths),
    protected: normalScopes(input.protected),
    criteria: distinct(input.criteria || []),
    constraints: distinct(input.constraints || []),
    epoch: 0,
    until: 0,
    instructions: [],
    decisions: [],
    failures: [],
    notes: [],
    done: [],
    watch: [],
    ack: [],
    notices: [],
    contributors: [],
    reviewers: [],
    resources: normalScopes(input.resources),
    next: input.next || 'Check constraints, impact and existing edits.',
    at: utc(),
    blockedBy: [],
  }
  ensure(
    !task.scope.some((p) => task.protected.some((k) => overlaps(p, k))),
    'PROTECTED_WRITE',
    'The target overlaps protected resources.'
  )
  s.tasks[task.task_id] = task
  instruction(task, 'goal', title)
  for (const text of task.constraints) instruction(task, 'constraint', text)
  if (input.parent_task_id) {
    ensure(s.tasks[input.parent_task_id], 'UNKNOWN_TASK', 'Parent task not found.')
    const parent = s.tasks[input.parent_task_id]
    ensure(!['done', 'cancelled'].includes(parent.status), 'NOT_READY', 'Reopen the parent task first.')
    ensure(parent.owner === env.actor || env.admin, 'ACCESS_DENIED', 'Only the parent owner or a coordinator can create subtasks.')
    task.parent = input.parent_task_id
  }
  if (input.team_id) {
    ensure(s.teams[input.team_id]?.members.includes(env.actor), 'ACCESS_DENIED', 'You are not a member of this team.')
    task.team_id = input.team_id
  }
  if (task.scope.length || task.resources.length) checkScope(s, task, task.scope, env)
  allocate(s, task, env.actor, env)
  installRequirements(s, task, task.criteria)
  return { ...version(task), goal: title }
}
export function updateTask(s, t, a, env, gate, graph) {
  const act = a.action
  if (act === 'complete') {
    ensure(gate.completion_allowed && a.basis === gate.basis_id, 'BLOCK', 'The current scope has not passed review.', gate.reasons)
    ensure(t.criteria.length, 'MISSING_CRITERIA', 'Define acceptance criteria first.')
    ensure(
      t.constraints.length === 0 ||
        t.instructions.filter((x) => x.status === 'active').every((x) => t.ack.includes(x.id)),
      'CONTEXT_UNREAD',
      'Acknowledge the current task constraints.'
    )
    ensure(!t.offer, 'NOT_READY', 'Handoff in progress')
    t.status = 'done'
    t.disposition = gate.hints.length || gate.waivers.length ? 'advisories_retained' : 'verified_in_scope'
    t.retained_reviews = gate.waivers.map((x) => x.id)
    t.completed_basis = gate.basis_id
    t.until = 0
    t.next = 'Local review complete. Recheck any new changes.'
  } else if (act === 'ack') {
    const expected = t.instructions.filter((x) => x.status === 'active').map((x) => x.id)
    ensure(
      expected.every((x) => a.ack?.includes(x)),
      'CONTEXT_UNREAD',
      'Some active instructions remain unacknowledged.'
    )
    t.ack = distinct(a.ack)
  } else if (['decision', 'failure', 'note', 'step'].includes(act)) {
    const key = { decision: 'decisions', failure: 'failures', note: 'notes', step: 'done' }[act]
    t[key].push(required(a.text, 'text'))
  } else if (act === 'correct' || act === 'constraint') {
    const text = required(a.text, 'text')
    const replaces = distinct(a.supersedes || [])
    for (const key of replaces) {
      const prior = t.instructions.find((x) => x.id === key && x.status === 'active')
      ensure(prior, 'UNKNOWN_INSTRUCTION', 'The original requirement is missing or superseded.')
      prior.status = 'superseded'
      t.constraints = t.constraints.filter((x) => x !== prior.text)
      t.criteria = t.criteria.filter((x) => x !== prior.text)
      for (const item of Object.values(s.obligations)) {
        if (item.task !== t.task_id || item.object !== '@task' || item.claim !== prior.text) continue
        item.state = 'closed'
        item.remaining = []
        item.superseded_by = a.op_id
      }
      if (prior.kind === 'goal' || t.goal === prior.text) t.goal = text
    }
    instruction(t, act === 'correct' ? 'correction' : 'constraint', text, replaces)
    t.constraints = distinct([...t.constraints, text])
    t.ack = []
    installRequirements(s, t, distinct([...t.criteria, text]))
    t.criteria = distinct([...t.criteria, text])
    invalidateReviews(s)
  } else if (act === 'criterion') {
    const text = required(a.text, 'text')
    t.criteria = distinct([...t.criteria, text])
    installRequirements(s, t, [text])
  } else if (act === 'knowledge') {
    ensure(
      ['purpose', 'boundary', 'architecture', 'rules', 'contracts', 'data', 'flow'].includes(a.topic),
      'INVALID_INPUT',
      'Unsupported topic.'
    )
    const citations = distinct(a.paths || []).map((p) => {
      const path = projectPath(p)
      ensure(
        Object.hasOwn(graph.nodes, path) && graph.nodes[path].scope === 'text',
        'UNKNOWN_PATH',
        'Knowledge sources must be existing, authorized text files.'
      )
      return { path, hash: graph.nodes[path].hash }
    })
    s.knowledge ??= {}
    s.facts ??= Object.entries(s.knowledge).map(([topic, x]) => ({ ...x, topic }))
    s.knowledge[a.topic] = {
      actor: env.actor,
      task: t.task_id,
      topic: a.topic,
      citations,
      snapshot: graph.snapshot_id,
      supersedes: s.knowledge[a.topic]?.id || null,
      text: required(a.text, 'text'),
      id: id('fact'),
      source: required(a.reason, 'reason'),
      seq: s.seq,
    }
    s.facts.push(s.knowledge[a.topic])
    s.knowledge_rev = (s.knowledge_rev || 0) + 1
    invalidateReviews(s)
  } else if (['pause', 'cancel', 'block', 'resume'].includes(act)) {
    t.status = { pause: 'paused', cancel: 'cancelled', block: 'blocked', resume: 'active' }[act]
    t.notes.push(required(a.reason, 'reason'))
    if (act === 'cancel') t.until = 0
  } else ensure(false, 'INVALID_INPUT', 'Unsupported task action.')
  if (a.next) t.next = required(a.next, 'next')
  return { ...version(t), disposition: t.disposition || null }
}

const sharedAppendDocs = /(?:^|\/)(?:work_log|changelog|history|release_notes)\.md$/i
export const isSharedAppendDoc = (p, extraPatterns = []) => {
  const norm = String(p || '').replaceAll('\\', '/')
  if (sharedAppendDocs.test(norm)) return true
  if (!extraPatterns?.length) return false
  const lower = norm.toLowerCase()
  const base = lower.split('/').at(-1) || ''
  for (const pat of extraPatterns) {
    const rule = String(pat || '').replaceAll('\\', '/').toLowerCase()
    if (!rule) continue
    if (rule.includes('/')) {
      if (matches(rule, lower)) return true
    } else if (rule.includes('*')) {
      const prefix = rule.slice(0, rule.indexOf('*'))
      const suffix = rule.slice(rule.lastIndexOf('*') + 1)
      if (base.startsWith(prefix) && base.endsWith(suffix) && base.length >= prefix.length + suffix.length) return true
    } else if (base === rule || lower === rule) {
      return true
    }
  }
  return false
}

function overlaps(a, b) {
  const normalize = (x) =>
    process.platform === 'win32' ? x.normalize('NFC').toLowerCase() : x.normalize('NFC')
  return matches(normalize(a), normalize(b)) || matches(normalize(b), normalize(a))
}
export function checkScope(s, t, paths, env = null) {
  const extraShared = env?.sharedAppendDocs || []
  for (const k of paths) ensure(!t.protected.some((p) => overlaps(p, k)), 'PROTECTED_WRITE', 'A protected resource is involved.')
  for (const other of Object.values(s.tasks)) {
    if (other.task_id === t.task_id || (!active(other) && !other.offer && !other.reserved)) continue
    for (const [wanted, held, allowShared] of [
      [paths, other.scope, true],
      [t.resources || [], other.resources || [], false],
    ]) {
      const hit = wanted.find(
        (p) =>
          !(allowShared && isSharedAppendDoc(p, extraShared)) &&
          held.some((k) => !(allowShared && isSharedAppendDoc(k, extraShared)) && overlaps(p, k))
      )
      ensure(!hit, 'WRITE_CONFLICT', 'Another task holds overlapping resources.', { task: other.task_id, resource: hit })
    }
  }
}
export function pruneExpiredTasks(s, a, env) {
  const now = Date.now()
  const pruned = []
  for (const t of Object.values(s.tasks)) {
    if (t.status !== 'active' || !t.until || t.until > now || t.offer) continue
    t.status = 'paused'
    t.until = 0
    t.rev++
    t.notes.push(a.reason || `${env.actor} paused this task after its lease expired.`)
    pruned.push(version(t))
  }
  const remaining_active = Object.values(s.tasks).filter((t) => t.status === 'active' && active(t)).length
  return { pruned_count: pruned.length, pruned_tasks: pruned, remaining_active }
}
export function claim(s, t, a, env, view) {
  ensure(t.rev === a.task_rev, 'STALE_REVISION', 'Task revision changed.')
  if (a.action === 'reopen') {
    ensure(['cancelled', 'done'].includes(t.status), 'NOT_READY', 'Only closed tasks can be reopened.')
    ensure(t.owner === env.actor || env.admin, 'ACCESS_DENIED', 'Only the previous holder or a coordinator can reopen this task.')
    ensure(!t.team_id || s.teams[t.team_id].members.includes(env.actor), 'ACCESS_DENIED', 'Team membership expired.')
    checkScope(s, t, t.scope, env)
    t.notes.push(required(a.reason, 'reason'))
    allocate(s, t, env.actor, env)
    t.ack = []
    t.status = 'active'
    t.disposition = null
    t.next = a.next || 'Review the task and acceptance criteria again.'
    installRequirements(s, t, t.criteria)
    invalidateReviews(s)
  } else if (a.action === 'takeover') {
    const h = s.handoffs[t.offer]
    ensure(h && t.until <= Date.now(), 'WRITE_CONFLICT', 'The handoff is active or no interrupted handoff exists.')
    ensure(
      h.to === env.actor && (!t.team_id || s.teams[t.team_id].members.includes(env.actor)),
      'ACCESS_DENIED',
      'Only the designated eligible recipient can continue.'
    )
    ensure(
      a.lease_epoch === t.epoch && a.basis === view.impact_state.basis_id,
      'STALE_REVISION',
      'Acquire the current view again.'
    )
    ensure(
      view.readiness.must_read.every((k) => a.ack?.includes(k)),
      'CONTEXT_UNREAD',
      'Check constraints, risks and changes since the interruption.'
    )
    checkScope(s, t, t.scope, env)
    h.status = 'expired'
    h.closed_at = utc()
    h.reason = required(a.reason, 'reason')
    allocate(s, t, env.actor, env)
    t.assigned = env.actor
    t.ack = distinct(a.ack)
    t.status = 'active'
    t.notes.push('Expired handoff taken over. Check unrecorded changes and pending operations first.')
  } else if (a.action === 'acquire') {
    ensure(!t.offer && !active(t), 'WRITE_CONFLICT', 'The task is active or awaiting handoff.')
    ensure(t.status !== 'cancelled' && t.status !== 'done', 'NOT_READY', 'Task closed.')
    ensure(!t.assigned || t.assigned === env.actor || env.admin, 'ACCESS_DENIED', 'You are not the designated successor.')
    ensure(!t.team_id || s.teams[t.team_id].members.includes(env.actor), 'ACCESS_DENIED', 'A team member must take over.')
    checkScope(s, t, t.scope, env)
    allocate(s, t, env.actor, env)
    t.reserved = false
    t.revoked = false
    t.ack = []
    t.status = 'active'
  } else {
    ensureWriter(t, a, env)
    if (a.action === 'release') {
      t.until = 0
      t.epoch = ++s.nextEpoch
      t.status = 'paused'
    } else if (a.action === 'renew') t.until = Date.now() + env.ttl * 1000
    else if (a.action === 'extend') {
      const scope = distinct([...t.scope, ...normalScopes(a.paths)])
      checkScope(s, t, scope, env)
      t.scope = scope
      allocate(s, t, env.actor, env)
    } else ensure(false, 'INVALID_INPUT', 'Invalid lease action.')
  }
  if (a.action !== 'renew') t.rev++
  return { ...version(t), scope: t.scope }
}

export function transfer(s, t, input, env, g, view, save) {
  ensure(t.rev === input.task_rev, 'STALE_REVISION', 'Task changed.')
  if (input.action === 'offer') {
    ensureWriter(t, input, env)
    const to = required(input.to, 'to')
    ensure(to !== env.actor, 'INVALID_INPUT', 'Choose a different recipient.')
    ensure(
      hasRole(env, to, 'worker') && (!t.team_id || s.teams[t.team_id].members.includes(to)),
      'ACCESS_DENIED',
      'The recipient is outside the team.'
    )
    t.next = required(input.next, 'next')
    const cp = save()
    const h = {
      handoff_id: id('handoff'),
      task_id: t.task_id,
      from: env.actor,
      to,
      snapshot: g.snapshot_id,
      knowledge: s.knowledge_rev || 0,
      checkpoint_id: cp.checkpoint_id,
      status: 'offered',
      at: utc(),
    }
    t.offer = h.handoff_id
    t.rev++
    s.handoffs[h.handoff_id] = h
    return { ...h, ...version(t), handoff_status: h.status }
  }
  const h = s.handoffs[input.handoff_id]
  ensure(h && h.task_id === t.task_id && h.handoff_id === t.offer, 'NOT_READY', 'The original handoff is unavailable.')
  if (input.action === 'withdraw') {
    ensure(h.from === env.actor || env.admin, 'ACCESS_DENIED', 'You cannot withdraw this handoff.')
    ensure(h.status !== 'claimed', 'NOT_OWNER', 'Another principal took over.')
    h.status = 'withdrawn'
    checkScope(s, t, t.scope, env)
    if (h.from === env.actor) {
      ensure((t.writerBinding ?? null) === (env.writerBinding ?? null), 'NOT_OWNER', 'This handoff belongs to another client.')
      allocate(s, t, h.from, env)
    } else {
      t.owner = null
      t.offer = null
      t.until = 0
      t.epoch = ++s.nextEpoch
      t.status = 'paused'
    }
  } else {
    ensure(
      input.action === 'accept' &&
        h.to === env.actor &&
        (!t.team_id || s.teams[t.team_id].members.includes(env.actor)),
      'ACCESS_DENIED',
      'You are not the recipient of this handoff.'
    )
    ensure(
      h.status === 'offered' &&
        h.snapshot === g.snapshot_id &&
        h.knowledge === (s.knowledge_rev || 0) &&
        input.basis === view.impact_state.basis_id,
      'STALE_REVISION',
      'The workspace changed after the offer. The original owner must review changes and issue a new offer.'
    )
    ensure(
      view.readiness.must_read.every((x) => input.ack?.includes(x)),
      'CONTEXT_UNREAD',
      'Review current instructions and risks first.'
    )
    checkScope(s, t, t.scope, env)
    h.status = 'claimed'
    allocate(s, t, env.actor, env)
    t.ack = distinct(input.ack || [])
    t.assigned = env.actor
  }
  h.closed_at = utc()
  t.rev++
  return { ...version(t), handoff_status: h.status }
}
