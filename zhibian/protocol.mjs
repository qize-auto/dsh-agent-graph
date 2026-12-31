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
  op_id: key.describe('Required for writes. Generate a unique ID, preferably a UUID, and reuse it for identical retries.').optional(),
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
  'Inspect the authorized project, its coverage and 13 project topics. Use identity for a quick root check. Use enroll with an op_id only when external retention is authorized.',
  { mode: action('identity', 'inspect', 'enroll') }
)
tool(
  'resume',
  'Resume registered work. Check current instructions, open checks, versions and next steps. Select a task_id if multiple tasks exist.',
  {},
  true
)
tool(
  'read',
  'Read a section, source file or pending check. Supply path for file. Reuse the previous view and pass next as offset.',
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
  'Find candidate files by symptom, route, path or symbol. Use read for context.',
  { ...page, query: string.max(300) },
  true
)
tool(
  'impact',
  'Trace consumers, dependencies, tests and gaps from relative paths. Specify symbol for one export or target for a path explanation. Set focus or priority for ranked matches and compact to omit the full downstream list.',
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
tool('plan', 'Preview impact with draft or save the expected scope and reason for a task. A plan leaves verification obligations open.', {
  action: action('draft', 'save'),
  priority: z.boolean().optional(),
  paths: list.min(1),
  symbol: value,
  ...page,
})
tool('changes', 'Compare against a recorded, initial or task baseline. Record changes and reopen stale checks. Use isolate_git_drift for unrelated commits and sync_git_commit only when the recorded bytes match the commit and index.', {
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
  'Check for unplanned edits, untouched paths, reopened checks and unknowns. Use compact for a summary.',
  { ...page, compact: z.boolean().optional() },
  true
)
tool(
  'task',
  'Create a task with a goal, scope and criteria. Supply project_id, task_id, task_rev, lease_epoch and op_id for updates. Completion also requires the current gate basis.',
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
tool('claim', 'Acquire, renew, release or extend a lease against the current revision. Earlier epochs expire.', {
  action: action('list', 'acquire', 'renew', 'release', 'extend', 'takeover', 'reopen'),
  next: value,
  ack: paths,
  paths,
})
tool('checkpoint', 'Save authorized files and Git layers to external storage with a reason. Check exclusions, gaps and the manifest.', {
  reason: string,
})
tool(
  'evidence',
  'Record evidence with paths, detail and current basis. Supply details per path for multiple objects. Use @task with the exact criterion as requirement. Failures and revocations reopen checks.',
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
  'Read the decision for the current snapshot, outstanding reasons and basis_id. Results are scoped. Set compact for a summary.',
  { ...page, compact: z.boolean().optional() },
  true
)
tool(
  'handoff',
  'Offer a task with to and next. The recipient must resume, acknowledge the must_read items actually read and provide impact_state.basis_id as basis.',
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
  'Find receipts by lookup_op, task, feature or events after a sequence number. Verify uncertain operations before retrying.',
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
  'Preview a recovery manifest. Restore requires the manifest and a new isolated directory configured at launch. Select working, index or head.',
  {
    action: action('preview', 'restore', 'reconcile'),
    lookup_op: key.optional(),
    checkpoint_id: key.optional(),
    layer: action('working', 'index', 'head'),
    manifest: value,
    ...page,
  }
)
tool('audit', 'Verify local history and stored objects or trace changes.', {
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
  'Record and review issues by task_id and basis. Bind evidence to scope, environment and revision. Retest after treatment.',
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
tool('seal', 'Check retention receipts. Requests require an independent retention policy.', {
  action: action('status', 'verify', 'request'),
  seal_id: key.optional(),
  checkpoint_id: key.optional(),
})

tool('source', 'Register, inspect and invalidate knowledge sources. Source changes reopen dependent claims.', {
  action: action('list', 'register', 'read', 'invalidate'),
  source_id: key.optional(),
  path: value,
  kind: value,
  scope: value,
  batch_size: count.min(1).max(500).optional(),
})
tool('knowledge', 'Manage versioned project claims and pages with their provenance and review status.', {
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
tool('knowledge_lint', 'Find stale or missing sources, conflicting claims, broken links and orphan pages.', {
  action: action('run', 'list', 'release'),
  ...page,
}, true)

tool('team', 'Create teams and manage members. Revocation invalidates relevant leases and handoffs.', {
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
  'Preview, create or reassign work. Supply paths or resources, assignee, team_id, reason, reviewers and domains. Acquire a lease before editing.',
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
  'Request independent review by reviewer and domain. Bind decisions to review_id, review_basis and detail. The original reviewer resolves disputes.',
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
  'Prepare scope and an effect key. Stage complete text or null for deletion. Apply only to a new isolated copy. Reconcile uncertain results.',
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
  'Combine candidates against one baseline and recalculate impact and JSON contracts. Preview returns a combination ID. Record saves results and conflict notices.',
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
  ensure(['lite', 'full'].includes(profile), 'INVALID_INPUT', 'Choose lite or full for the tool profile.')
  const list = [...catalog.values()]
  return profile === 'lite' ? list.filter((x) => LITE_TOOLS.has(x.name)) : list
}
export async function invoke(api, name, input) {
  const short = name.replace(/^zhibian_/, '')
  const entry = catalog.get(short)
  ensure(entry, 'UNKNOWN_TOOL', 'Unknown tool')
  const result = entry.schema.safeParse(input)
  ensure(
    result.success,
    'INVALID_INPUT',
    'Check the tool arguments.',
    result.error?.issues.map((x) => ({ path: x.path, code: x.code }))
  )
  return api.call(short, result.data)
}
export function failure(error) {
  if (error instanceof Problem)
    return { error: { code: error.code, message: error.message, detail: error.detail } }
  const reason = {
    ENOENT: 'A path or dependency is missing.',
    EACCES: 'Permission denied.',
    EPERM: 'The operating system denied access.',
    ENOSPC: 'Insufficient storage space.',
    EEXIST: 'The destination already exists.',
    ERR_SQLITE_ERROR: 'Storage is busy or inconsistent. Check the operation history.',
  }[error.code]
  return {
    error: {
      code: reason ? error.code : 'INTERNAL_ERROR',
      message: reason || 'The request failed. Check the configuration and operation receipt.',
    },
  }
}
