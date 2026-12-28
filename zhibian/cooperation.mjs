import { distinct, digest, ensure, id, required, utc } from './common.mjs'
import { createTask, ensureWriter, checkScope, normalScopes, version } from './tasks.mjs'
import { hasRole, person } from './authority.mjs'

export function teamChange(s, a, env, g) {
  let team
  if (a.action === 'create') {
    const members = distinct([env.actor, ...(a.members || [])])
    ensure(
      members.every((m) => person(env, m)),
      'ACCESS_DENIED',
      '存在未登记的成员'
    )
    team = {
      team_id: id('team'),
      name: required(a.name, 'name'),
      team_rev: 1,
      coordinator: env.actor,
      members,
      baseline: g.snapshot_id,
      authority: env.authenticated ? 'local_credentials' : 'advisory',
    }
    s.teams[team.team_id] = team
  } else {
    team = s.teams[a.team_id]
    ensure(team && team.coordinator === env.actor, 'ACCESS_DENIED', '仅协调者可更改成员')
    ensure(team.team_rev === a.team_rev, 'STALE_REVISION', '团队版本已变化')
    const who = required(a.member, 'member')
    required(a.reason, 'reason')
    if (a.action === 'add') {
      ensure(person(env, who), 'ACCESS_DENIED', '主体无效')
      team.members = distinct([...team.members, who])
    } else {
      ensure(
        a.action === 'revoke' && team.members.includes(who) && who !== team.coordinator,
        'INVALID_INPUT',
        '成员或操作无效'
      )
      team.members = team.members.filter((x) => x !== who)
      for (const t of Object.values(s.tasks)) {
        if (t.team_id !== team.team_id) continue
        if (t.offer) {
          const h = s.handoffs[t.offer]
          if (h.to === who || h.from === who) h.status = 'invalidated'
        }
        if (t.owner === who || t.assigned === who) {
          t.owner = null
          t.epoch = ++s.nextEpoch
          t.until = 0
          t.rev++
          t.revoked = true
          t.offer = null
          t.reserved = false
          if (t.status !== 'done') t.status = 'blocked'
        }
        t.reviewers = t.reviewers.filter((x) => x !== who)
      }
    }
    team.team_rev++
    s.review_seq = s.seq
  }
  return team
}
function waitCycle(s, t) {
  const q = [[t.task_id]],
    visited = new Set()
  for (let i = 0; i < q.length; i++) {
    const route = q[i],
      node = s.tasks[route.at(-1)]
    if (visited.has(node.task_id)) continue
    visited.add(node.task_id)
    const children = Object.values(s.tasks)
      .filter((child) => child.parent === node.task_id)
      .map((child) => child.task_id)
    for (const key of [...node.blockedBy, ...children]) {
      ensure(Object.hasOwn(s.tasks, key), 'UNKNOWN_TASK', '依赖的任务不存在')
      if (key === t.task_id) return [...route, key]
      if (!visited.has(key)) q.push([...route, key])
    }
  }
  return null
}
function releaseForAssignment(s, t, assignee) {
  if (t.offer) s.handoffs[t.offer].status = 'invalidated'
  t.offer = null
  t.assigned = assignee
  t.owner = null
  t.reserved = true
  t.until = 0
  t.epoch = ++s.nextEpoch
  t.ack = []
  t.status = 'assigned'
}
export function assign(s, t, a, env, g) {
  const team = s.teams[a.team_id]
  ensure(team && team.coordinator === env.actor, 'ACCESS_DENIED', '需要本团队协调者')
  const assignee = a.assignee || t?.assigned || t?.owner
  ensure(
    team.members.includes(assignee) && hasRole(env, assignee, 'worker'),
    'ACCESS_DENIED',
    '领取人须有团队写入角色'
  )
  const reason = required(a.reason, 'reason')
  if (a.action === 'create') {
    ensure(!t, 'INVALID_INPUT', '创建分工时请勿复用已有任务号')
    const result = createTask(s, a, env, g)
    t = s.tasks[result.task_id]
    releaseForAssignment(s, t, assignee)
  } else {
    ensure(a.action === 'update' && t && t.team_id === team.team_id, 'INVALID_INPUT', '找不到待调整的工作单')
    ensure(t.rev === a.task_rev && t.epoch === a.lease_epoch, 'STALE_REVISION', '请先读取最新工作单')
    ensure(!['done', 'cancelled'].includes(t.status), 'NOT_READY', '请为结束的任务创建新工作单')
    if (a.paths) t.scope = normalScopes(a.paths)
    if (a.protected) t.protected = normalScopes(a.protected)
    if (a.resources) t.resources = normalScopes(a.resources)
    if (a.assignee || a.paths || a.protected || a.resources) releaseForAssignment(s, t, assignee)
    t.rev++
  }
  ensure(t.scope.length || t.resources.length, 'INVALID_INPUT', '请划分写入范围或共享资源')
  t.reviewers = distinct(a.reviewers || t.reviewers)
  t.domains = distinct(a.domains || t.domains || (t.reviewers.length ? ['engineering'] : []))
  ensure(
    t.reviewers.every((r) => team.members.includes(r) && hasRole(env, r, 'reviewer')),
    'ACCESS_DENIED',
    '指定的审核者缺少角色'
  )
  t.blockedBy = distinct(a.blocked_by || t.blockedBy)
  const cycle = waitCycle(s, t)
  ensure(!cycle, 'WAIT_CYCLE', '存在循环等待，请先调整依赖或提取共同任务', { cycle })
  checkScope(s, t, t.scope)
  const assignment = {
    ...version(t),
    assigned: t.assigned,
    paths: t.scope,
    resources: t.resources,
    blocked_by: t.blockedBy,
    reviewers: t.reviewers,
    domains: t.domains,
    reason,
    seq: s.seq,
    team_id: team.team_id,
  }
  s.assignments[t.task_id] = assignment
  return assignment
}
export function reviewBasis(s, t, g, env) {
  return digest([
    s.workspace_id,
    g.snapshot_id,
    g.graph_version,
    s.policy,
    s.knowledge_rev,
    env.grant?.hash,
    t.task_id,
    t.epoch,
    t.owner,
    t.reviewers,
    t.domains,
    t.criteria,
    t.instructions,
    t.contributors,
    t.scope,
    t.resources,
    t.team_id ? s.teams[t.team_id].team_rev : 0,
    s.impact_seq,
    Object.values(s.evidence).filter((e) => e.task === t.task_id),
    Object.values(s.issues),
    Object.values(s.obligations).filter((o) => o.task === t.task_id),
  ])
}
function checkReviewer(s, t, env, reviewer) {
  const authors = distinct([t.owner, ...t.contributors].filter(Boolean))
  const whom = person(env, reviewer)
  ensure(
    whom && !authors.some((a) => a === reviewer || whom === person(env, a) || t.authorPeople?.includes(whom)),
    'SELF_REVIEW',
    '作者与同一主体的其他账号不得自审'
  )
  ensure(
    hasRole(env, reviewer, 'reviewer') &&
      (!t.team_id || s.teams[t.team_id].members.includes(reviewer)) &&
      (!t.reviewers.length || t.reviewers.includes(reviewer)),
    'ACCESS_DENIED',
    '未授予该审核范围'
  )
  return authors
}
export function expireReviews(s, g, env) {
  const keys = new Map()
  for (const r of Object.values(s.reviews)) {
    if (!['approved', 'pending'].includes(r.status)) continue
    const t = s.tasks[r.task]
    if (!keys.has(r.task)) keys.set(r.task, reviewBasis(s, t, g, env))
    if (r.basis !== keys.get(r.task) || !hasRole(env, r.reviewer, 'reviewer')) r.status = 'expired'
  }
}

export function review(s, t, a, env, g) {
  ensure(t, 'UNKNOWN_TASK', '请选择需要审核的工作单')
  ensure(s.current === g.snapshot_id, 'STALE_REVISION', '先登记现场差异')
  const basis = reviewBasis(s, t, g, env)
  let r
  if (a.action === 'request') {
    ensureWriter(t, a, env)
    const reviewer = required(a.reviewer, 'reviewer')
    const authors = checkReviewer(s, t, env, reviewer)
    const domain = a.domain || 'engineering'
    ensure(!t.domains?.length || t.domains.includes(domain), 'INVALID_INPUT', '不属于约定审核领域')
    ensure(
      !Object.values(s.reviews).some(
        (x) =>
          x.task === t.task_id &&
          x.domain === domain &&
          x.reviewer === reviewer &&
          x.status === 'pending' &&
          x.basis === basis
      ),
      'DUPLICATE_REVIEW',
      '该审核已发起'
    )
    r = {
      id: id('review'),
      task: t.task_id,
      authors,
      scope: t.task_id,
      domain,
      reviewer,
      candidate: g.snapshot_id,
      basis,
      status: 'pending',
      at: utc(),
      evidence: [],
      opinions: [],
      person: person(env, reviewer),
      credentialed: env.authenticated,
    }
    s.reviews[r.id] = r
  } else {
    r = s.reviews[a.review_id]
    ensure(r && r.task === t.task_id && r.reviewer === env.actor, 'ACCESS_DENIED', '仅原指派的审核者可提交意见')
    checkReviewer(s, t, env, env.actor)
    const detail = required(a.detail, 'detail')
    const ids = distinct(a.evidence_ids || [])
    for (const key of ids) {
      const e = s.evidence[key]
      ensure(
        e && e.task === t.task_id && e.snapshot_id === g.snapshot_id && !e.invalidated && !e.revoked,
        'STALE_REVISION',
        '意见关联的证据已失效'
      )
    }
    if (a.action === 'revoke') {
      ensure(r.status === 'approved', 'NOT_READY', '只能撤销自己的批准')
      r.status = 'expired'
    } else {
      ensure(
        a.review_basis === r.basis && r.basis === basis && r.status === 'pending',
        'STALE_REVISION',
        '受审版本已变化或此单已有结论'
      )
      ensure(['approve', 'reject', 'changes_requested'].includes(a.action), 'INVALID_INPUT', '无效的评审动作')
      r.status = a.action === 'approve' ? 'approved' : 'changes_requested'
      if (r.status === 'approved') {
        for (const prev of Object.values(s.reviews)) {
          if (
            prev.task === t.task_id &&
            prev.reviewer === env.actor &&
            prev.domain === r.domain &&
            prev.status === 'changes_requested'
          ) {
            ensure(a.resolves?.includes(prev.id), 'UNRESOLVED_DISPUTE', '请逐项指明已处理的原修改意见')
            prev.resolved_by = r.id
            prev.status = 'expired'
          }
        }
      }
      r.evidence = ids
    }
    r.opinions.push({ at: utc(), action: a.action, detail, evidence: ids })
  }
  s.review_seq = s.seq
  return {
    review_id: r.id,
    review_basis: r.basis,
    verdict: r.status,
    domain: r.domain,
    credentialed: r.credentialed,
  }
}

export function reviewStatus(s, task) {
  const tasks = task ? [task] : Object.values(s.tasks).filter((t) => t.status !== 'cancelled')
  const missing = [],
    conflicts = [],
    pending = []
  for (const t of tasks) {
    const entries = Object.values(s.reviews).filter((r) => r.task === t.task_id)
    for (const r of entries) {
      if (r.status === 'changes_requested') conflicts.push(r.id)
      if (r.status === 'pending') pending.push(r.id)
    }
    // One human can cover at most one required domain. Match domains to people, independent of request order.
    const assigned = new Map()
    function match(domain, visited) {
      for (const r of entries) {
        if (!r.credentialed || r.domain !== domain || r.status !== 'approved' || visited.has(r.person)) continue
        visited.add(r.person)
        if (!assigned.has(r.person) || match(assigned.get(r.person), visited)) {
          assigned.set(r.person, domain)
          return true
        }
      }
      return false
    }
    for (const domain of t.domains || [])
      if (!match(domain, new Set())) missing.push({ task: t.task_id, domain })
  }
  return { missing, conflicts, pending, ready: !missing.length && !conflicts.length && !pending.length }
}
