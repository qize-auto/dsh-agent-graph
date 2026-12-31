import { z } from 'zod'
import { ensure, Problem } from './common.mjs'

const string = z.string().trim().min(1).max(8192)
const key = z.string().regex(/^[a-zA-Z0-9._:-]{1,160}$/)
const value = string.optional()
const list = z.array(string).max(500)
const paths = list.optional()
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const action = (...values) => z.enum(values).optional()
const resource = { project_key: value, project_id: key.optional(), task_id: key.optional() }
const page = { offset: count.optional(), limit: count.min(1).max(500).optional(), view: value }
const mutation = {
  op_id: key.describe('写操作必填。由调用者生成且重试保持不变，建议 UUID。').optional(),
  reason: value,
  basis: value,
  task_rev: count.optional(),
  lease_epoch: count.optional(),
}
const history = {
  feature_id: key.optional(),
  lookup_op: key.optional(),
  after: count.optional(),
  limit: page.limit,
}
const retirement = z
  .strictObject({
    id: key.optional(),
    last_good: string,
    reason: string,
    consumer_check: string,
    data: string,
    replacement: value,
    scope: value,
    restore_conditions: value,
  })
  .optional()
const feature = {
  feature_id: key.optional(),
  feature_name: value,
  change_type: action(
    'add',
    'modify',
    'fix',
    'rename',
    'move',
    'replace',
    'split',
    'merge',
    'deprecate',
    'disable',
    'delete',
    'restore',
    'rollback',
    'config',
    'migration',
    'build',
    'release',
    'security'
  ),
  requirement_ref: value,
  expected: value,
  retirement,
  rollback: value,
  data_checkpoint: value,
}
const catalog = new Map()

function tool(name, description, fields = {}, readOnly = false) {
  catalog.set(name, {
    name,
    description,
    readOnly,
    schema: z.strictObject({ ...resource, ...(readOnly ? {} : mutation), ...fields }),
  })
}
tool(
  'open',
  '首先检查当前已授权工程，返回身份、覆盖和 13 章全景。大型工程可先用 identity 核实目录。默认 inspect。明确需要留存时用 enroll 和 op_id 在工程外登记。',
  { mode: action('identity', 'inspect', 'enroll') }
)
tool(
  'resume',
  '新 Agent 首先读取当前任务。核对有效指令、未结影响、待查结果、版本和下一步。多个任务时请指定 task_id。',
  {},
  true
)
tool(
  'read',
  '按节取回清单、原文或待办。file 需 path。后续页传入上一页的 view 与 next 作为 offset。',
  {
    ...page,
    path: value,
    field: value,
    candidate_id: key.optional(),
    section: action(
      'message',
      'candidate',
      'integrations',
      'packet',
      'inventory',
      'file',
      'symbols',
      'facts',
      'modules',
      'entrypoints',
      'testcases',
      'test_runs',
      'flow',
      'edges',
      'tests',
      'gaps',
      'waivers',
      'excluded',
      'git',
      'external',
      'contracts',
      'chapters',
      'obligations',
      'plans',
      'checkpoints',
      'handoffs',
      'features',
      'retirements',
      'transitions',
      'lineage',
      'effects',
      'notices',
      'observation',
      'jobs'
      ,
      'knowledge',
      'claims',
      'sources',
      'lint_findings'
      ,
      'knowledge_lineage'
    ),
  },
  true
)
tool(
  'locate',
  '按症状、路由、文件或符号定位候选位置。通过 read 查看上下文。',
  { ...page, query: string.max(300) },
  true
)
tool(
  'impact',
  '以相对路径为起点，查多层下游消费者、上游依赖、测试与覆盖缺口。可指定单一起点的导出 symbol，或用 target 指定要解释的终点。focus=true 或 priority=true 返回去噪后的高置信焦点清单 focused；compact=true 省略冗长原始 downstream 列表以大幅节省上下文。',
  {
    paths: list.min(1),
    symbol: value,
    target: value,
    priority: z.boolean().optional(),
    focus: z.boolean().optional(),
    compact: z.boolean().optional(),
    ...page,
  },
  true
)
tool('plan', 'draft 推演影响。save 绑定任务与原因，记录预期范围，计划本身不抵消待办。', {
  action: action('draft', 'save'),
  priority: z.boolean().optional(),
  paths: list.min(1),
  symbol: value,
  ...page,
})
tool('changes', '比较现场与已登记、首次或任务基线。record 持久化本轮差异，追加义务并重新打开过期复核。isolate_git_drift=true 可自动分离任务外历史 Git 提交漂移；sync_git_commit=true 在工作区字节未变且仅将已登记内容提交至 HEAD/index 时避免无意义重开已验义务。', {
  action: action('diff', 'record', 'replay'),
  batch_size: count.min(1).max(500).optional(),
  full: z.boolean().optional(),
  isolate_git_drift: z.boolean().optional(),
  sync_git_commit: z.boolean().optional(),
  compare: action('initial', 'task', 'latest'),
  ...feature,
  ...page,
})
tool(
  'omissions',
  '查计划遗漏、未触及范围、重新打开的义务以及无法判明的对象。支持 compact=true 输出精简摘要。',
  { ...page, compact: z.boolean().optional() },
  true
)
tool(
  'task',
  'create 新建带目标、验收条件和范围的任务。后续变动传 project_id、task_id、task_rev、lease_epoch、op_id。complete 还需当前 gate 的 basis。',
  {
    action: action(
      'list',
      'create',
      'ack',
      'decision',
      'failure',
      'note',
      'step',
      'correct',
      'constraint',
      'criterion',
      'knowledge',
      'pause',
      'cancel',
      'block',
      'resume',
      'complete',
      'prune_expired'
    ),
    goal: value,
    paths,
    resources: paths,
    protected: paths,
    criteria: paths,
    constraints: paths,
    team_id: key.optional(),
    parent_task_id: key.optional(),
    next: value,
    text: value,
    ack: paths,
    supersedes: paths,
    topic: value,
    active_only: z.boolean().optional(),
  }
)
tool('claim', '按版本领取、续租、释放或扩展资源。旧代次失效。', {
  action: action('list', 'acquire', 'renew', 'release', 'extend', 'takeover', 'reopen'),
  next: value,
  ack: paths,
  paths,
})
tool('checkpoint', '按原因保存授权普通文件和 Git 三层内容到外置库。检查 excluded、gaps 与清单。', {
  reason: string,
})
tool(
  'evidence',
  '核对依据。pass 传 paths、detail 和当前 basis，多对象逐项给 details。@task 表示验收条件，requirement 填原文。撤销和失败会重开。',
  {
    action: action('list', 'pass', 'fail', 'note', 'revoke', 'start', 'finish', 'reissue'),
    job_id: key.optional(),
    checkpoint_id: key.optional(),
    ticket: key.optional(),
    result: action('pass', 'fail'),
    paths,
    path: value,
    detail: value,
    method: value,
    requirement: value,
    details: z.record(string, string).optional(),
    retirement,
    inputs: paths,
    depends_on: paths,
    retests: paths,
    violates: paths,
    environment: value,
    cause_ids: paths,
    evidence_id: key.optional(),
    ...page,
  }
)
tool(
  'gate',
  '按当前快照检查整体收敛，返回未结原因及 basis_id。只读，结果受 scope 限制。支持 compact=true 输出精简摘要。',
  { ...page, compact: z.boolean().optional() },
  true
)
tool(
  'handoff',
  'offer 指定 to、next 并保存检查点。接收人 resume 后将实际已读的 must_read 标识传给 ack，basis 传 impact_state.basis_id。',
  {
    action: z.enum(['offer', 'accept', 'withdraw', 'check']),
    packet: z.record(z.string(), z.unknown()).optional(),
    to: value,
    next: value,
    ack: paths,
    handoff_id: key.optional(),
  }
)
tool(
  'history',
  '按操作号 lookup_op、任务、功能或事件序号 after 追查回执。重试前先核对原操作。',
  {
    action: action('list', 'operation', 'legacy'),
    section: action('nodes', 'edges', 'events', 'evidence', 'errors', 'locks'),
    path: value,
    offset: page.offset,
    import_id: key.optional(),
    ...history,
  },
  true
)
tool(
  'recover',
  '默认 preview 校验清单。restore 需 manifest 与启动时预设的全新隔离目录，按 working、index、head 分层。',
  {
    action: action('preview', 'restore', 'reconcile'),
    lookup_op: key.optional(),
    checkpoint_id: key.optional(),
    layer: action('working', 'index', 'head'),
    manifest: value,
    ...page,
  }
)
tool('audit', '核对本地事件链和原件或追溯变更历史。', {
  action: action(
    'lookup',
    'trace',
    'verify',
    'correct',
    'attribute',
    'import',
    'rejections',
    'adopt',
    'attest',
    'assurance'
  ),
  receipt_id: key.optional(),
  checkpoint_id: key.optional(),
  query: value,
  manifest: value,
  ...history,
  through: count.optional(),
  text: value,
  change_id: key.optional(),
  paths,
  origin: action('pre_existing', 'shared', 'current'),
})
tool(
  'risk',
  '记录和复查功能问题或漏洞。需 task_id、basis。按 scope、environment、版本绑定证据。处置后仍需 retest。',
  {
    action: action('list', 'record', 'assess', 'treat', 'retest', 'reopen'),
    risk_id: key.optional(),
    risk_rev: count.optional(),
    visibility: action('project', 'restricted'),
    title: value,
    category: action('security', 'functional', 'compatibility', 'data', 'operational', 'unknown'),
    severity: action('critical', 'high', 'medium', 'low', 'unknown'),
    scope: value,
    owner: value,
    environment: value,
    feature_id: key.optional(),
    next: value,
    due: value,
    impact_status: action('affected', 'not_affected', 'investigating', 'unknown'),
    treatment: action('mitigated', 'open', 'accepted_until'),
    evidence_ids: paths,
    ...page,
  }
)
tool('seal', '检查保留回执能力。独立保留未配置时拒绝 request。', {
  action: action('status', 'verify', 'request'),
  seal_id: key.optional(),
  checkpoint_id: key.optional(),
})

tool('source', '登记、查看和失效项目知识的原始来源。来源变化会重开引用它的知识声明。', {
  action: action('list', 'register', 'read', 'invalidate'),
  source_id: key.optional(),
  path: value,
  kind: value,
  scope: value,
  batch_size: count.min(1).max(500).optional(),
})
tool('knowledge', '管理带来源、版本和状态的项目知识声明与知识页。', {
  action: action('list', 'claims', 'read', 'causality', 'compile', 'propose', 'commit', 'correct', 'review_request', 'review', 'combine', 'replay'),
  page_id: key.optional(),
  candidate_id: key.optional(),
  topic: value,
  title: value,
  text: value,
  source_ids: paths,
  model: value,
  reviewer: value,
  domain: value,
  review_id: key.optional(),
  review_basis: value,
  verdict: action('approve', 'reject', 'revoke'),
  artifact_ref: value,
  detail: value,
  review_domains: paths,
  candidate_ids: paths,
  invalidation_id: key.optional(),
  batch_size: count.min(1).max(500).optional(),
  depends_on_claims: paths,
  code_candidate_ids: paths,
  ...page,
})
tool('knowledge_lint', '检查项目知识的断源、过期、冲突、断链和孤立页面。', {
  action: action('run', 'list', 'release'),
  ...page,
}, true)

tool('team', '协调者创建团队、管理成员。revoke 使对应租约和待交接失效。', {
  action: action('list', 'create', 'add', 'revoke'),
  team_id: key.optional(),
  team_rev: count.optional(),
  members: paths,
  member: value,
  name: value,
  ...page,
})
tool(
  'assign',
  '预演、创建、改派分工。指定 paths 或 resources、assignee、team_id、reason、reviewers 和 domains。领取前要 claim acquire。',
  {
    action: action('list', 'preview', 'create', 'update'),
    goal: value,
    team_id: key.optional(),
    assignee: value,
    paths,
    protected: paths,
    criteria: paths,
    constraints: paths,
    resources: paths,
    reviewers: paths,
    domains: paths,
    blocked_by: paths,
    parent_task_id: key.optional(),
    next: value,
    ...page,
  }
)
tool(
  'review',
  '独立互查。request 需 reviewer 和 domain。批准或退回须绑定 review_id、review_basis 和 detail。原审核者逐条处置争议。',
  {
    action: action(
      'list',
      'request',
      'approve',
      'reject',
      'changes_requested',
      'revoke',
      'combination',
      'boundary'
    ),
    owner: value,
    rule_id: key.optional(),
    gap_ids: paths,
    expires: value,
    trigger: value,
    combination_id: key.optional(),
    verdict: action('approve', 'reject', 'revoke'),
    artifact_ref: value,
    review_id: key.optional(),
    reviewer: value,
    domain: value,
    review_basis: value,
    detail: value,
    evidence_ids: paths,
    resolves: paths,
    ...page,
  }
)
tool(
  'change',
  'prepare 登记明确范围和效果键。stage 提交完整文本候选，null 表示删除。apply 仅输出外置新副本。效果不明时只可 reconcile。',
  {
    action: action('list', 'prepare', 'stage', 'apply', 'cancel', 'reconcile'),
    ...feature,
    paths,
    effect_key: key.optional(),
    change_id: key.optional(),
    candidate_id: key.optional(),
    files: z
      .array(z.strictObject({ path: string, content: z.string().max(1000000).nullable() }))
      .max(500)
      .optional(),
    ...page,
  }
)
tool(
  'integrate',
  '将不同工作单的候选按同一基线实际组合，重建影响与 JSON 契约。preview 返回组合编号，record 保存结果和冲突通知。',
  {
    action: action('preview', 'record', 'assemble'),
    review_basis: value,
    candidate_ids: z.array(key).min(2).max(32),
    combination_id: key.optional(),
  }
)
export const LITE_TOOLS = new Set([
  'open',
  'resume',
  'read',
  'locate',
  'impact',
  'task',
  'plan',
  'changes',
  'omissions',
  'evidence',
  'gate',
])
export function tools(profile = 'full') {
  ensure(['lite', 'full'].includes(profile), 'INVALID_INPUT', 'profile 仅支持 lite 或 full')
  const list = [...catalog.values()]
  return profile === 'lite' ? list.filter((x) => LITE_TOOLS.has(x.name)) : list
}
export async function invoke(api, name, input) {
  const short = name.replace(/^zhibian_/, '')
  const entry = catalog.get(short)
  ensure(entry, 'UNKNOWN_TOOL', '未知工具')
  const result = entry.schema.safeParse(input)
  ensure(
    result.success,
    'INVALID_INPUT',
    '请核对工具参数',
    result.error?.issues.map((x) => ({ path: x.path, code: x.code }))
  )
  return api.call(short, result.data)
}
export function failure(error) {
  if (error instanceof Problem)
    return { error: { code: error.code, message: error.message, detail: error.detail } }
  const reason = {
    ENOENT: '路径或依赖不存在',
    EACCES: '没有访问权限',
    EPERM: '操作系统拒绝访问',
    ENOSPC: '存储空间不足',
    EEXIST: '目标已存在',
    ERR_SQLITE_ERROR: '存储繁忙或完整性异常，请核验历史回执',
  }[error.code]
  return {
    error: {
      code: reason ? error.code : 'INTERNAL_ERROR',
      message: reason || '请求未能完成，请检查配置或查询操作回执',
    },
  }
}
