import { z } from 'zod'
import { canonicalPath, digest, distinct, ensure, id, inside, projectPath, required, utc } from './common.mjs'
import { person } from './authority.mjs'
import { indexEdges } from './analysis.mjs'

const rule = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_.-]{1,120}$/),
  scope: z.array(z.string()).min(1).max(64),
  unrelated: z.array(z.string()).min(1).max(64),
  kinds: z.array(z.enum(['dynamic', 'unsupported_language'])).min(1),
  authority: z.string().trim().min(1).max(400),
})
function covers(prefix, p) {
  const a = prefix.normalize('NFC').toLowerCase(),
    b = p.normalize('NFC').toLowerCase()
  return a === b || b.startsWith(a + '/')
}
export function boundaries(settings, policy, root, state) {
  if (policy.boundaries === undefined) return []
  const parsed = z.array(rule).max(64).safeParse(policy.boundaries)
  ensure(parsed.success, 'BAD_POLICY', '独立范围策略格式错误')
  const list = parsed.data
  if (!list.length) return list
  const trusted = canonicalPath(settings.contracts)
  ensure(
    settings.access && !inside(root, trusted) && !inside(state, trusted),
    'BAD_POLICY',
    '独立范围须由使用身份凭据的工程外规则明确指定'
  )
  ensure(distinct(list.map((r) => r.id)).length === list.length, 'BAD_POLICY', '独立范围编号重复')
  for (const r of list) {
    r.scope = r.scope.map(projectPath)
    r.unrelated = r.unrelated.map(projectPath)
    ensure(
      !r.scope.some((p) => r.unrelated.some((q) => covers(p, q) || covers(q, p))),
      'BAD_POLICY',
      '责任范围与独立范围相交'
    )
  }
  return list
}
export function gapList(g) {
  return g.gaps.map((x) => ({
    ...x,
    gap_id: 'gap-' + digest([g.snapshot_id, g.graph_version, x]).slice(0, 32),
  }))
}
function boundaryBasis(s, t, g) {
  return digest([
    s.project_id,
    s.policy,
    s.workspace_id,
    s.knowledge_rev,
    s.grantHash,
    g.snapshot_id,
    g.graph_version,
    t.task_id,
    t.scope,
    t.watch,
    t.constraints,
    t.criteria,
    t.owner,
    t.contributors,
    t.epoch,
    t.reviewers,
    t.team_id ? s.teams[t.team_id].team_rev : null,
  ])
}
function connected(g, from) {
  const index = indexEdges(g)
  const reachable = new Set(from)
  for (const current of reachable) {
    for (const edge of index.incoming.get(current) || []) reachable.add(edge.from)
    for (const edge of index.outgoing.get(current) || []) reachable.add(edge.to)
  }
  return reachable
}
export function boundaryReview(s, t, a, g, env, basis) {
  ensure(
    env.authenticated && t && t.task_id === a.task_id && !env.strict,
    'ACCESS_DENIED',
    '必须由独立的项目审核人处理本地范围'
  )
  ensure(
    a.basis === basis && s.current === g.snapshot_id && a.task_rev === t.rev && a.lease_epoch === t.epoch,
    'STALE_REVISION',
    '任务与当前版本必须完全一致'
  )
  if (a.verdict === 'revoke') {
    const record = s.waivers?.find((w) => w.id === a.review_id && w.task === t.task_id)
    ensure(
      record?.actor === env.actor && record.person === env.person && !record.revoked,
      'ACCESS_DENIED',
      '仅当前有效审核人可撤回本人结论'
    )
    record.revoked = true
    record.revoked_by = env.actor
    record.revoked_reason = required(a.detail, 'detail')
    record.revoked_at = utc()
    s.review_seq = s.seq
    return { review_id: record.id, status: 'revoked' }
  }
  ensure(!a.verdict || a.verdict === 'approve', 'INVALID_INPUT', '仅支持明确签认或撤回')
  const policy = env.boundaries.find((r) => r.id === a.rule_id)
  ensure(policy, 'ACCESS_DENIED', '缺少预先批准的独立范围规则')
  ensure(
    ![t.owner, ...t.contributors].some((x) => x === env.actor || person(env, x) === env.person) &&
      !t.authorPeople?.includes(env.person),
    'SELF_REVIEW',
    '实现主体不能审核自己的范围'
  )
  ensure(
    a.owner === env.actor &&
      (!t.team_id || s.teams[t.team_id].members.includes(env.actor)) &&
      (!t.reviewers.length || t.reviewers.includes(env.actor)),
    'ACCESS_DENIED',
    '请由有资格的实际责任人签认'
  )
  const until = Date.parse(a.expires)
  ensure(Number.isFinite(until) && until > Date.now(), 'INVALID_INPUT', '需要明确将来的到期时间')
  const within = (p) => policy.scope.some((base) => covers(base, p))
  ensure(
    t.scope.length && [...t.scope, ...t.watch].every(within),
    'CONNECTED_SCOPE',
    '实际任务范围不能超出原先指定的边界'
  )
  const tasks = Object.values(s.obligations).filter(
    (x) => x.task === t.task_id && x.hard && x.object !== '@task'
  )
  ensure(
    tasks.every((x) => within(x.object)),
    'CONNECTED_SCOPE',
    '已发现的必要检查跨越当前边界'
  )
  const current = new Map(gapList(g).map((x) => [x.gap_id, x]))
  const ids = distinct(a.gap_ids || [])
  ensure(ids.length, 'PROTECTED_GAP', '请选择明确需要定界的缺口')
  const linked = connected(g, Object.keys(g.nodes).filter(within))
  for (const k of ids) {
    const gap = current.get(k)
    ensure(
      gap &&
        policy.kinds.includes(gap.kind) &&
        policy.unrelated.some((p) => covers(p, gap.path)) &&
        g.nodes[gap.path]?.scope === 'text',
      'PROTECTED_GAP',
      '仅允许核查明确列出的独立动态或未支持语言区域'
    )
    ensure(!linked.has(gap.path), 'CONNECTED_SCOPE', '目标与任务具有可追溯的联系')
  }
  ensure(
    a.evidence_ids?.length &&
      a.evidence_ids.every((k) => {
        const e = s.evidence[k]
        return (
          e?.task === t.task_id &&
          e.result === 'pass' &&
          e.snapshot_id === g.snapshot_id &&
          !e.revoked &&
          !e.invalidated
        )
      }),
    'MISSING_EVIDENCE',
    '请附加同一任务当前版本的有效证据'
  )
  s.waivers ??= []
  const approval = {
    id: id('boundary'),
    task: t.task_id,
    actor: env.actor,
    person: env.person,
    rule: policy.id,
    authority: policy.authority,
    evidence: distinct(a.evidence_ids),
    basis: boundaryBasis(s, t, g),
    gaps: ids,
    issued: utc(),
    expires: a.expires,
    condition: required(a.trigger, 'trigger'),
    justification: required(a.detail, 'detail'),
  }
  s.waivers.push(approval)
  s.review_seq = s.seq
  return { review_id: approval.id, expires: a.expires, scope: 'local_task_review', production_permitted: false }
}
export function activeBoundaries(s, g, t) {
  if (!t || !s.waivers?.length) return []
  const basis = boundaryBasis(s, t, g)
  return s.waivers.filter(
    (w) =>
      w.task === t.task_id &&
      !w.revoked &&
      w.basis === basis &&
      Date.parse(w.expires) > Date.now() &&
      w.evidence.every((k) => s.evidence[k] && !s.evidence[k].revoked && !s.evidence[k].invalidated)
  )
}
