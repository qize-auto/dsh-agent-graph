import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  canonicalPath,
  digest,
  distinct,
  ensure,
  id,
  inside,
  projectPath,
  required,
  sensitiveText,
  safeLabel,
  utc,
  page,
} from './common.mjs'
import { authenticate, authorize, checkAuthority, bindWrite } from './authority.mjs'
import { boundaries, boundaryReview, gapList } from './boundaries.mjs'
import { submitRisk, riskView, refreshRisks } from './risk.mjs'
import { makeRecord, updateFeature, trace, amend, eventSession } from './records.mjs'
import { registerRetirements, confirmRetirement, refreshRetirements, featureLookup } from './records.mjs'
import { validateAssertions, assertionsFor } from './assertions.mjs'
import {
  prepareOrStage,
  applyIsolated,
  combination,
  queueCombination,
  reviewCombined,
} from './candidates.mjs'
import { configureWitness, requestWitness, inspectWitness } from './witness.mjs'
import { attestors, attest, assurance } from './attestations.mjs'
import { importLegacy, previewLegacy, queryLegacy } from './legacy.mjs'
import { Ledger, emptyState } from './store.mjs'
import { inventory, scan, stableScan, rootIdentity } from './snapshot.mjs'
import { searchProject } from './retrieval.mjs'
import { facts, modules, entrypoints, testCases, flow } from './intelligence.mjs'
import { checkPacket } from './packet-check.mjs'
import { analyze, detectRuntimeBlindSpots, impact, changes } from './analysis.mjs'
import {
  decisionBasis,
  appendDelta,
  evaluate,
  recordProof,
  refreshParents,
  verificationJob,
  replayPropagation,
} from './tracking.mjs'
import { describe, resumePacket, compactPacket, packetPage } from './knowledge.mjs'
import { claim, createTask, ensureWriter, pruneExpiredTasks, transfer, updateTask, version } from './tasks.mjs'
import { assign, teamChange, review, expireReviews } from './cooperation.mjs'
import { checkpoint, recoverView, restoreOperation } from './archive.mjs'
import { appendRefusal, refusals } from './refusals.mjs'
import { knowledgeQuery, knowledgeMutate, runKnowledgeLint, compileProjectKnowledge, releasePreflight } from './wiki.mjs'

const pure = new Set(['resume', 'read', 'locate', 'impact', 'gate', 'omissions'])
export function isQuery(tool, a) {
  if (pure.has(tool)) return true
  if (tool === 'handoff' && a.action === 'check') return true
  if (tool === 'open') return a.mode !== 'enroll'
  return {
    task: ['list'],
    plan: ['draft'],
    changes: ['diff'],
    evidence: ['list'],
    history: ['list', 'operation', 'legacy'],
    audit: ['lookup', 'trace', 'verify', 'rejections', 'assurance'],
    seal: ['status', 'verify'],
    recover: ['preview'],
    team: ['list'],
    risk: ['list'],
    review: ['list'],
    assign: ['list', 'preview'],
    claim: ['list'],
    integrate: ['preview'],
    change: ['list'],
    source: ['list', 'read'],
    knowledge: ['list', 'claims', 'read', 'causality'],
    knowledge_lint: ['list'],
  }[tool]?.includes(
    a.action ||
      {
        plan: 'draft',
        changes: 'diff',
        audit: 'lookup',
        recover: 'preview',
        seal: 'status',
        integrate: 'preview',
      }[tool] ||
      'list'
  )
}
function space(project, workspace, root, policy) {
  return { root, project_id: project, workspace_id: workspace, policy, knowledge_rev: 0 }
}
function initConfig(settings) {
  const root = fs.realpathSync.native(required(settings.root, '--root'))
  ensure(
    fs.statSync(root).isDirectory() && root !== path.parse(root).root,
    'NO_PROJECT',
    'Choose a project directory below the filesystem root.'
  )
  const state = canonicalPath(
    settings.state || path.join(os.homedir(), '.zhibian', 'local', digest(root).slice(0, 24))
  )
  const restore = settings.restore ? canonicalPath(settings.restore) : null
  const gitCommon = settings.gitCommon || settings['git-common']
  const identity = required(settings.identity || 'local', 'identity', 128)
  ensure(!inside(root, state) && !inside(state, root), 'OUT_OF_SCOPE', 'Keep project and state directories separate.')
  if (restore)
    for (const other of [state, root]) {
      ensure(
        !inside(other, restore) && !inside(restore, other),
        'OUT_OF_SCOPE',
        'Keep the restore directory separate from the project and state.'
      )
    }
  const sandbox = settings.sandbox ? canonicalPath(settings.sandbox) : null
  if (sandbox) {
    ensure(fs.statSync(sandbox).isDirectory(), 'OUT_OF_SCOPE', 'Choose an existing parent directory for the sandbox.')
    for (const dir of [root, state, restore].filter(Boolean))
      ensure(!inside(dir, sandbox) && !inside(sandbox, dir), 'OUT_OF_SCOPE', 'The sandbox must be separate from other directories.')
  }
  let policy = { excludeRootDirs: [], edges: [] }
  const ruleFiles = [settings.contracts, settings.witness, settings.attestors].filter(Boolean).map((p) => {
    const file = canonicalPath(p)
    ensure(fs.statSync(file).size <= 2 * 1024 * 1024, 'BAD_POLICY', 'The policy file is too large.')
    return { name: p, file, hash: digest(fs.readFileSync(file)) }
  })
  if (settings.contracts) {
    policy = JSON.parse(fs.readFileSync(settings.contracts, 'utf8').replace(/^\uFEFF/, ''))
    ensure([1, 2].includes(policy.schemaVersion) && Array.isArray(policy.edges), 'BAD_POLICY', 'Unrecognized policy format.')
    ensure(
      Array.isArray(policy.excludeRootDirs || []) && policy.edges.length <= 50000,
      'BAD_POLICY',
      'Invalid exclusions or number of contracts.'
    )
    for (const p of policy.excludeRootDirs || []) projectPath(p)
    for (const e of policy.edges) {
      projectPath(e.from)
      projectPath(e.to)
      required(e.reason, 'reason')
      ensure(
        e.from !== e.to &&
          (!e.fields || (Array.isArray(e.fields) && e.fields.every((f) => typeof f === 'string'))),
        'BAD_POLICY',
        'A contract cannot reference itself.'
      )
    }
  }
  const terminology = policy.terminology || {}
  ensure(
    Object.keys(terminology).length <= 500 &&
      Object.values(terminology).every(
        (list) =>
          Array.isArray(list) &&
          list.length <= 24 &&
          list.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 80)
      ),
    'BAD_POLICY',
    'Use a bounded list of synonyms for each term.'
  )
  const focusStopwords = policy.focusStopwords || []
  ensure(
    Array.isArray(focusStopwords) &&
      focusStopwords.length <= 200 &&
      focusStopwords.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 64),
    'BAD_POLICY',
    'Provide up to 200 short strings in focusStopwords.'
  )
  const sharedAppendDocs = policy.sharedAppendDocs || []
  ensure(
    Array.isArray(sharedAppendDocs) &&
      sharedAppendDocs.length <= 100 &&
      sharedAppendDocs.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 160),
    'BAD_POLICY',
    'Provide up to 100 path or filename patterns in sharedAppendDocs.'
  )
  const env = {
    ...settings,
    root,
    state,
    restore,
    sandbox,
    ruleFiles,
    boundaries: boundaries(settings, policy, root, state),
    gitCommon: gitCommon ? canonicalPath(gitCommon) : null,
    terminology,
    focusStopwords,
    sharedAppendDocs,
    assertions: validateAssertions(policy.assertions || []),
    actor: identity,
    run: id('run'),
    ttl: settings.ttl || 1800,
    mode: settings.mode || 'local',
    contracts: policy.edges,
    exclude: policy.excludeRootDirs || [],
    cache: new Map(),
    syntaxCache: new Map(),
    strict: !!settings.strict,
    admin: false,
  }
  authenticate(env)
  env.verifier = configureWitness(settings, [root, state, restore, sandbox])
  env.attestors = attestors(settings.attestors, env)
  env.policyHash = digest({
    policy,
    identityPolicy: env.binding,
    version: 1,
    witness: env.verifier?.hash,
    attestors: env.attestors?.hash,
    strict: env.strict || undefined,
  })
  return env
}
function assertRules(env) {
  for (const { name, file, hash } of env.ruleFiles) {
    let unchanged = false
    try {
      unchanged =
        canonicalPath(name) === file &&
        fs.statSync(file).size <= 2 * 1024 * 1024 &&
        digest(fs.readFileSync(file)) === hash
    } catch {}
    ensure(unchanged, 'POLICY_DRIFT', 'Authorization or witness settings changed. Review the policy and reconnect.')
  }
}
function sanitize(a) {
  ensure(a && typeof a === 'object' && !Array.isArray(a), 'INVALID_INPUT', 'Arguments must be an object.')
  const content = JSON.stringify(a)
  ensure(content.length <= 1024 * 1024, 'INVALID_INPUT', 'The request is too large.')
  ensure(!sensitiveText(content), 'SENSITIVE_DATA', 'Remove sensitive values and use approved references instead.')
  const stack = [a]
  while (stack.length) {
    const item = stack.pop()
    if (typeof item === 'string') ensure(!sensitiveText(item), 'SENSITIVE_DATA', 'A request string may contain sensitive data.')
    else if (item && typeof item === 'object') for (const value of Object.values(item)) stack.push(value)
  }
  for (const k of [
    'task_id',
    'team_id',
    'parent_task_id',
    'feature_id',
    'checkpoint_id',
    'evidence_id',
    'handoff_id',
    'review_id',
    'risk_id',
    'change_id',
    'candidate_id',
    'op_id',
  ]) {
    if (a[k] !== undefined)
      ensure(
        /^[a-zA-Z0-9._:-]{1,160}$/.test(a[k]) && !Object.hasOwn(Object.prototype, a[k]),
        'INVALID_INPUT',
        'Invalid identifier for ' + k
      )
  }
  if (a.paths)
    ensure(Array.isArray(a.paths) && a.paths.length <= 500, 'INVALID_INPUT', 'Select at most 500 objects per call.')
}
function taskFor(s, a, auto = false) {
  if (a.task_id) {
    ensure(Object.hasOwn(s.tasks, a.task_id), 'UNKNOWN_TASK', 'Task not found.')
    return s.tasks[a.task_id]
  }
  return auto && Object.keys(s.tasks).length === 1 ? Object.values(s.tasks)[0] : null
}
function assertProject(s, env, a, write) {
  ensure(
    s.root === env.root && s.identity === rootIdentity(env.root, env),
    'WRONG_PROJECT',
    'Directory identity changed. Check enrollment and the snapshot.'
  )
  ensure(s.policy === env.policyHash, 'POLICY_DRIFT', 'Policy changed. Use the original enrollment configuration.')
  checkAuthority(s, env, write)
  if (write || a.project_id !== undefined)
    ensure(a.project_id === s.project_id, 'WRONG_PROJECT', 'Project ID mismatch. Call open to verify the project.')
}
function pageSections(result, keys, a) {
  const pages = {}
  for (const k of keys) {
    if (!Array.isArray(result[k])) continue
    const { items, ...info } = page(result[k], a.offset, a.limit ?? 500)
    result[k] = items
    pages[k] = info
  }
  return { ...result, pages }
}
export function createService(settings) {
  const env = initConfig(settings)
  let db = null,
    cache = null,
    reuse = null,
    previous = null
  const stateExists = () => fs.existsSync(path.join(env.state, 'zhibian.sqlite'))
  function connect(create = false) {
    if (!db) db = new Ledger(env.state, create, env.mode === 'inspect')
    env.compatibility = db.compatibility
    if (env.verifier)
      db.admit = (s, input, finalizing) => {
        if (!s.project_id || finalizing) return
        const report = inspectWitness(db, s, env)
        ensure(report.status !== 'invalid', 'WITNESS_MISMATCH', 'External witness verification failed before the transaction.')
        const resolving = ['recover', 'change'].includes(input.tool) && input.action === 'reconcile'
        ensure(
          !report.backpressure || input.tool === 'seal' || resolving,
          'BACKPRESSURE',
          'The witness backlog is full. Seal the pending event prefix first.',
          { pending: report.pending_count, through: report.through }
        )
      }
    return db
  }
  function current(stable = false, capture = false) {
    const snapshot = (stable ? stableScan : scan)(env.root, {
      ...env,
      capture,
      reuse: stable ? undefined : reuse,
      previous: stable ? null : previous,
    })
    const { identity, excluded, gaps, snapshot_id } = snapshot
    previous = { identity, excluded, gaps, snapshot_id, git: !!snapshot.git }
    if (!snapshot.unchanged)
      reuse = new Map(
        snapshot.files.map((f) => {
          if (!f.bytes) return [f.rel, f]
          const metadata = { ...f }
          delete metadata.bytes
          return [f.rel, metadata]
        })
      )
    if (!cache || cache.snapshot_id !== snapshot.snapshot_id) {
      cache = analyze(snapshot, env)
      cache.assertions = assertionsFor(env.assertions, snapshot.files)
    }
    return { snap: snapshot, g: cache }
  }
  function overview(s, snap, g, task, hasState) {
    return {
      project_id: s.project_id,
      workspace_id: s.workspace_id,
      registered: hasState,
      root: env.root,
      actor: env.actor,
      legacy: env.legacy ? previewLegacy(env, snap) : s.legacy?.[s.latest_legacy] || null,
      snapshot_id: g.snapshot_id,
      basis_id: decisionBasis(s, g, task),
      inventory: inventory(snap),
      capabilities: {
        mode: env.mode,
        schema: db?.schema ?? null,
        state_write:
          env.mode !== 'inspect' &&
          !db?.compatibility &&
          (!env.authenticated || env.roles.some((r) => r !== 'reader')),
        project_write: false,
        independent_lock: false,
        authorization: env.authenticated ? 'project_credentials' : 'local_identity_label',
        roles: env.roles,
        production_permitted: false,
      },
      tasks: Object.values(s.tasks).map((t) => ({ ...version(t), goal: t.goal, offer: t.offer || null })),
      ...describe(snap, g, s, task),
    }
  }
  async function call(name, a = {}) {
    try {
      return await dispatch(name, a)
    } catch (error) {
      const tool = String(name).replace(/^zhibian_/, '')
      const excluded = [
        'INTEGRITY',
        'STATE_CONFLICT',
        'WRONG_PROJECT',
        'WITNESS_MISMATCH',
        'CLOCK_ROLLBACK',
        'POLICY_DRIFT',
        'POLICY_ROLLBACK',
        'SENSITIVE_DATA',
        'INVALID_INPUT',
        'UNKNOWN_TOOL',
      ]
      if (
        db &&
        !db.compatibility &&
        env.mode !== 'inspect' &&
        a?.project_id &&
        a.op_id &&
        typeof error.code === 'string' &&
        !excluded.includes(error.code) &&
        !isQuery(tool, a)
      ) {
        try {
          appendRefusal(db, env, tool, a, error.code, (s) => {
            assertRules(env)
            authenticate(env)
            assertProject(s, env, a, true)
            ensure(inspectWitness(db, s, env).status !== 'invalid', 'WITNESS_MISMATCH', 'Witness verification failed.')
          })
        } catch {
          // Never replace the original denial with a successful response if recording it failed.
          error.detail = { cause: error.detail, refusal_recorded: false }
        }
      }
      throw error
    }
  }
  async function dispatch(name, a = {}) {
    const tool = name.replace(/^zhibian_/, '')
    sanitize(a)
    assertRules(env)
    ensure(a.project_key === undefined, 'WRONG_PROJECT', 'A single-project server accepts only its bound root.')
    const write = !isQuery(tool, a)
    ensure(!write || env.mode !== 'inspect', 'ACCESS_DENIED', 'This server is read-only.')
    authorize(env, tool, a, write)
    const enrollment = tool === 'open' && a.mode === 'enroll'
    const op = write ? required(a.op_id, 'op_id', 160) : null
    ensure(!op?.startsWith('internal-'), 'INVALID_INPUT', 'Operation IDs cannot start with a reserved prefix.')
    const req = { ...a, tool }
    const noState = !db && !stateExists()
    if (tool === 'open' && a.mode === 'identity') {
      const s = noState ? null : connect().read(() => db.data())
      if (s) assertProject(s, env, a, false)
      return {
        root: env.root,
        registered: !!s,
        project_id: s?.project_id || null,
        workspace_id: s?.workspace_id || null,
        actor: env.actor,
        index: {
          progress: s ? 'previous_snapshot' : 'not_started',
          snapshot_id: s?.current || null,
          current_verified: false,
        },
        next: s ? 'resume' : 'open/inspect',
      }
    }
    if (noState && !enrollment) {
      ensure(
        !write && ['open', 'resume', 'read', 'impact', 'locate', 'plan'].includes(tool),
        'NOT_ENROLLED',
        'Use open with mode enroll to create external records first.'
      )
      const { snap, g } = current(tool === 'read' && a.section === 'file')
      ensure(
        !a.project_id || a.project_id === 'preview-' + snap.identity.slice(0, 12),
        'WRONG_PROJECT',
        'The project is not enrolled or the identity does not match.'
      )
      const s = {
        ...emptyState(),
        ...space('preview-' + snap.identity.slice(0, 12), 'preview', env.root, env.policyHash),
        seq: 0,
        tasks: {},
      }
      if (tool === 'open') return overview(s, snap, g, null, false)
      if (tool === 'resume' || (tool === 'read' && a.section === 'packet')) {
        const result = evaluate(s, g, null)
        result.status = 'unknown'
        result.reasons.push('NOT_ENROLLED')
        const packet = resumePacket(env, s, null, snap, g, result)
        return tool === 'resume' ? compactPacket(packet) : packetPage(packet, a)
      }
      return queryGraph(tool, a, s, snap, g, null)
    }
    if (enrollment) {
      const { snap, g } = current(true, true)
      ensure(snap.files.length, 'EMPTY', 'No recognizable project files were found.')
      const l = connect(true)
      const known = l.read(() => l.data())
      if (known.project_id) {
        assertProject(known, env, a, false)
        ensure(
          inspectWitness(l, known, env).status !== 'invalid',
          'WITNESS_MISMATCH',
          'External verification failed. Enrollment is paused.'
        )
      }
      return l.commit(
        env.actor,
        op,
        req,
        (s) => {
          bindWrite(s, env, tool, a)
          if (!s.project_id) {
            Object.assign(s, space(id('project'), id('workspace'), env.root, env.policyHash), {
              identity: snap.identity,
              authority: env.binding,
              excluded_paths: env.exclude,
              initial: g.snapshot_id,
              current: g.snapshot_id,
              graph_version: g.graph_version,
              created: utc(),
              graph_ref: l.save(g),
            })
            s.initial_ref = s.graph_ref
            const first = checkpoint(l, snap, s, null, env, { reason: 'Initial enrollment snapshot' })
            s.initial_checkpoint = s.current_checkpoint = first.checkpoint_id
            s.protected = distinct([
              ...(snap.git?.staged || []),
              ...(snap.git?.unstaged || []),
              ...(snap.git?.untracked || []),
            ])
          } else assertProject(s, env, a, false)
          return {
            project_id: s.project_id,
            workspace_id: s.workspace_id,
            registered: true,
            snapshot_id: g.snapshot_id,
            basis_id: decisionBasis(s, g, null),
            inventory: inventory(snap),
            checkpoint_id: s.current_checkpoint,
          }
        },
        eventSession(env)
      )
    }
    const l = connect()
    const initial = l.read(() => l.data())
    assertProject(initial, env, a, write)
    if (write && env.verifier)
      ensure(
        inspectWitness(l, initial, env).status !== 'invalid',
        'WITNESS_MISMATCH',
        'External verification failed. Writes are paused.'
      )
    if (write) {
      const replay = l.replay(op, req)
      if (replay) return replay
    }
    if (tool === 'audit' && a.action === 'rejections') {
      ensure(!env.authenticated || env.admin, 'ACCESS_DENIED', 'Only authorized coordinators can read rejection records.')
      return l.read(() => refusals(l.db, a))
    }
    if (tool === 'audit' && a.action === 'verify')
      return l.read(() => {
        const result = l.audit()
        if (env.verifier) {
          result.witness = inspectWitness(l, l.data(), env)
          if (result.witness.status === 'invalid') {
            result.failures.push('WITNESS_MISMATCH')
            result.valid = false
          }
        }
        return result
      })
    if (tool === 'seal' && !write) return l.read(() => inspectWitness(l, l.data(), env, a.seal_id))
    if (tool === 'history' && a.action === 'legacy') return l.read(() => queryLegacy(l, l.data(), a))
    if (tool === 'history' && a.action !== 'cancel')
      return l.read(() => {
        const history = l.history({
          op_id: a.lookup_op,
          task_id: a.task_id,
          feature_id: a.feature_id,
          after: a.after,
          limit: a.limit,
        })
        if (a.lookup_op) {
          const effect = Object.values(l.data().effects).find((e) => e.op_id === a.lookup_op)
          if (effect) {
            history.effect = effect
            if (['pending', 'unknown'].includes(effect.state)) history.pending = effect
          }
        }
        return history
      })
    if (tool === 'recover' && !write) {
      const { cp, entries, layer } = recoverView(l, initial, a)
      return { ...cp, layer, entries: page(entries, a.offset, a.limit) }
    }
    if (tool === 'recover')
      return restoreOperation(
        l,
        env,
        req,
        (s) => {
          assertProject(s, env, a, true)
          bindWrite(s, env, tool, a)
        },
        eventSession(env)
      )
    const capture =
      (tool === 'changes' && write) || tool === 'checkpoint' || (tool === 'handoff' && a.action === 'offer')
    const { snap, g } = current(
      write ||
        ['gate', 'omissions', 'integrate', 'handoff'].includes(tool) ||
        (tool === 'read' && a.section === 'file') ||
        (tool === 'changes' && a.full),
      capture
    )
    if (!write) {
      return l.read(() => {
        const s = l.data()
        assertProject(s, env, a, false)
        return query(tool, a, s, snap, g, l)
      })
    }
    if (tool === 'change' && ['apply', 'reconcile'].includes(a.action)) {
      return applyIsolated(l, env, req, snap, g, (s) => {
        assertProject(s, env, a, true)
        bindWrite(s, env, tool, a)
        const task = taskFor(s, a)
        if (a.action === 'apply')
          ensure(a.basis === decisionBasis(s, g, task), 'STALE_REVISION', 'Refresh the candidate basis.')
        return task
      })
    }
    return l.commit(
      env.actor,
      op,
      req,
      (s) => {
        assertProject(s, env, a, true)
        bindWrite(s, env, tool, a)
        expireReviews(s, g, env)
        const t = taskFor(s, a)
        const basis = decisionBasis(s, g, t)
        if (a.basis) ensure(a.basis === basis, 'STALE_REVISION', 'Refresh the workspace, obligations and task revision.')
        s.excluded_paths = env.exclude
        const result = mutate(tool, a, s, snap, g, l, t, basis)
        refreshRisks(s)
        refreshRetirements(s)
        refreshParents(s)
        const decisive =
          (tool === 'audit' && ['attest', 'adopt'].includes(a.action)) ||
          tool === 'integrate' ||
          tool === 'evidence' ||
          tool === 'review' ||
          tool === 'handoff' ||
          a.action === 'complete' ||
          a.action === 'retest' ||
          (tool === 'changes' && a.action === 'record')
        if (decisive) {
          env.beforeDecisionCommit?.()
          const checked = scan(env.root, { ...env, capture: false })
          ensure(
            checked.snapshot_id === g.snapshot_id && checked.identity === s.identity,
            'STALE_REVISION',
            'The workspace changed during confirmation. The write was cancelled.'
          )
          assertRules(env)
          const oldGrant = env.grant?.hash
          authorize(env, tool, a, true)
          ensure(oldGrant === env.grant?.hash, 'STALE_REVISION', 'Authorization changed during the operation.')
        }
        return result
      },
      eventSession(env)
    )
  }

  function queryGraph(tool, a, s, snap, g, t) {
    const version = digest([g.snapshot_id, g.graph_version, s.seq, t?.rev || 0])
    if (a.view) ensure(a.view === version, 'STALE_REVISION', 'Results changed. Start again at the first page.')
    if (tool === 'locate') {
      const q = required(a.query, 'query', 300)
      return {
        view: version,
        snapshot_id: g.snapshot_id,
        ...searchProject(snap, g, s, { ...a, query: q }, env),
      }
    }
    if (tool === 'impact' || tool === 'plan') {
      const compactImpact = tool === 'impact' && Boolean(a.compact)
      const result = impact(g, (a.paths || []).map(projectPath), {
        symbol: a.symbol,
        priority: a.priority,
        focus: compactImpact ? (a.focus ?? true) : a.focus,
        focusStopwords: env.focusStopwords,
        target: a.target,
        offset: a.offset,
        limit: a.limit,
      })
      if (compactImpact) {
        const sections = pageSections(result, ['tests', 'coverage', 'upstream'], a)
        return {
          roots: result.roots,
          compact: true,
          focused: result.focused || [],
          hubs: result.hubs || [],
          runtime_blind_spots: result.runtime_blind_spots || [],
          counts: {
            downstream: result.downstream.length,
            focused: (result.focused || []).length,
            hubs: (result.hubs || []).length,
            tests: result.tests.length,
            coverage: result.coverage.length,
            upstream: result.upstream.length,
            runtime_blind_spots: (result.runtime_blind_spots || []).length,
          },
          tests: sections.tests,
          coverage: sections.coverage,
          upstream: sections.upstream,
          trace: result.trace,
          incomplete: result.incomplete,
          snapshot_id: result.snapshot_id,
          pages: sections.pages,
          view: version,
          verification_mode: 'preview',
          basis_id: decisionBasis(s, g, t),
        }
      }
      const { items, ...info } = page(result.downstream, a.offset, a.limit || 500)
      const sections = pageSections(result, ['tests', 'coverage', 'upstream', 'reading_order'], a)
      return {
        ...sections,
        view: version,
        verification_mode: 'preview',
        downstream: items,
        page: info,
        predictions: items.map((r) => r.path),
        basis_id: decisionBasis(s, g, t),
      }
    }
    if (tool === 'read') {
      const section = a.section || 'inventory'
      if (section === 'file') {
        const p = projectPath(a.path)
        const f = snap.files.find((x) => x.rel === p)
        ensure(f?.scope === 'text', 'OUT_OF_SCOPE', 'The file is missing, unsupported or outside the authorized scope.')
        const lines = f.content.split(/\r?\n/).map((text, i) => ({ line: i + 1, text }))
        return { view: version, path: p, hash: f.hash, ...page(lines, a.offset, a.limit) }
      }
      const lists = {
        inventory: () => Object.values(g.nodes),
        symbols: () => g.symbols,
        facts: () => facts(s, g),
        modules: () => modules(g),
        entrypoints: () => entrypoints(snap, g),
        testcases: () => testCases(g, s, t),
        test_runs: () => (s.test_runs || []).filter((x) => !t || x.task_id === t.task_id),
        flow: () => flow(g, snap, a.path),
        edges: () => g.edges,
        tests: () => Object.values(g.nodes).filter((n) => n.test),
        gaps: () => gapList(g),
        waivers: () => (s.waivers || []).filter((x) => !t || x.task === t.task_id),
        excluded: () => snap.excluded,
        git: () => (snap.git ? [snap.git] : []),
        external: () => g.external,
        contracts: () => g.edges.filter((x) => ['route', 'contract'].includes(x.type)),
        chapters: () => describe(snap, g, s, t).project.chapters,
        obligations: () => Object.values(s.obligations || {}),
        plans: () => Object.values(s.plans || {}),
        checkpoints: () => Object.values(s.checkpoints || {}),
        handoffs: () => Object.values(s.handoffs || {}),
        features: () => Object.values(s.features || {}),
        retirements: () => s.retirements || [],
        transitions: () =>
          (s.changesets || [])
            .filter((c) => !t || c.task === t.task_id)
            .flatMap((c) =>
              (c.transitions || []).map((x) => ({ ...x, delta: c.id, task: c.task, seq: c.seq }))
            ),
        lineage: () =>
          (s.lineage || []).map(({ checkpoints, ...item }) => ({
            ...item,
            checkpoint_count: Object.keys(checkpoints).length,
          })),
        effects: () => Object.values(s.effects || {}),
        integrations: () => Object.values(s.integrations || {}),
        jobs: () => Object.values(s.jobs || {}).filter((j) => !t || j.task === t.task_id),
        observation: () => Object.values(s.observations || {}),
        notices: () => t?.notices || [],
        knowledge: () => Object.values(s.knowledge_pages || {}),
        claims: () => Object.values(s.claims || {}),
        sources: () => Object.values(s.sources || {}),
        lint_findings: () => s.lint_findings || [],
        knowledge_lineage: () => (s.knowledge_lineage ? [s.knowledge_lineage] : []),
      }
      ensure(Object.hasOwn(lists, section), 'INVALID_INPUT', 'Unknown section.')
      let list = lists[section]()
      if (a.path)
        list = list.filter(
          (x) =>
            x.path === a.path ||
            x.from === a.path ||
            x.to === a.path ||
            x.object === a.path ||
            (section === 'transitions' && (x.origins.includes(a.path) || x.destinations.includes(a.path)))
        )
      return { view: version, section, ...page(list, a.offset, a.limit) }
    }
    ensure(false, 'UNKNOWN_TOOL', 'Tool unavailable.')
  }
  function query(tool, a, s, snap, g, l) {
    // Use the live authorized policy for the next decision without writing during a read.
    if (env.authenticated) s.grantHash = env.grant.hash
    expireReviews(s, g, env)
    const packetRead = tool === 'read' && a.section === 'packet'
    const t = taskFor(s, a, tool === 'resume' || packetRead)
    if (tool === 'team') return page(Object.values(s.teams), a.offset, a.limit)
    if (tool === 'assign') {
      if (a.action === 'preview') {
        ensure(!env.authenticated || env.admin, 'ACCESS_DENIED', 'Preview requires coordinator permissions.')
        return { preview: true, assignment: assign(s, t, { ...a, action: t ? 'update' : 'create' }, env, g) }
      }
      return page(
        Object.values(s.assignments).map((x) => ({ ...x, ...version(s.tasks[x.task_id]) })),
        a.offset,
        a.limit
      )
    }
    if (tool === 'review')
      return page(
        Object.values(s.reviews).filter((x) => !t || x.task === t.task_id),
        a.offset,
        a.limit
      )
    if (tool === 'open') return overview(s, snap, g, t, true)
    if (tool === 'source')
      return a.action === 'read'
        ? knowledgeQuery(s, 'source', a)
        : knowledgeQuery(s, 'sources', a)
    if (tool === 'knowledge') {
      if (a.action === 'read') return knowledgeQuery(s, 'read', a)
      return knowledgeQuery(s, a.action === 'claims' ? 'claims' : a.action === 'causality' ? 'causality' : 'list', a)
    }
    if (tool === 'knowledge_lint') return knowledgeQuery(s, 'lint', a)
    if (
      !packetRead &&
      !(tool === 'read' && a.section === 'candidate') &&
      ['read', 'impact', 'locate', 'plan'].includes(tool)
    )
      return queryGraph(tool, a, s, snap, g, t)
    if (tool === 'task' || tool === 'claim') {
      const list = Object.values(s.tasks)
        .map((t) => ({ ...version(t), goal: t.goal, paths: t.scope }))
        .filter((item) => !a.active_only || (item.status === 'active' && !item.expired))
      return { tasks: list }
    }
    if (tool === 'evidence')
      return page(
        Object.values(s.evidence)
          .reverse()
          .filter((x) => (!a.task_id || x.task === a.task_id) && (!a.path || x.paths.includes(a.path))),
        a.offset,
        a.limit
      )
    if (tool === 'changes') {
      const base =
        a.compare === 'initial' ? s.initial_ref : a.compare === 'task' ? t?.baseline_ref : s.graph_ref
      ensure(base, 'UNKNOWN_BASELINE', 'Baseline not found.')
      const prior = l.json(base)
      return {
        ...changes(prior, g),
        before: prior.snapshot_id,
        after: g.snapshot_id,
        git: snap.git,
        protected: s.protected,
        basis_id: decisionBasis(s, g, t),
      }
    }
    if (tool === 'read' && a.section === 'candidate') {
      const item = Object.values(s.intents).find((x) => x.candidate_id === a.candidate_id && x.edits)
      ensure(item, 'UNKNOWN_CANDIDATE', 'Candidate not found.')
      const edits = l.json(item.edits)
      if (!a.path)
        return {
          subject: item.subject,
          ...page(
            edits.map((f) => ({ path: f.path, hash: f.content === null ? null : digest(f.content) })),
            a.offset,
            a.limit
          ),
        }
      const edit = edits.find((x) => x.path === a.path)
      ensure(edit, 'UNKNOWN_PATH', 'The selected file is outside this candidate.')
      const lines =
        edit.content === null ? [] : edit.content.split(/\r?\n/).map((text, i) => ({ line: i + 1, text }))
      return {
        path: edit.path,
        deleted: edit.content === null,
        subject: item.subject,
        ...page(lines, a.offset, a.limit),
      }
    }
    if (tool === 'change')
      return page(
        Object.values(s.intents).filter((x) => !t || x.task === t.task_id),
        a.offset,
        a.limit
      )
    if (tool === 'integrate') return combination(s, a, snap, g, env, l)
    if (tool === 'risk')
      return page(
        Object.values(s.issues)
          .filter((r) => (!t || r.task === t.task_id) && (!a.risk_id || r.id === a.risk_id))
          .map((r) => riskView(r, env, l)),
        a.offset,
        a.limit
      )
    if (tool === 'audit' && a.action === 'assurance') return assurance(s, l, env, g, a)
    if (tool === 'audit' && a.action === 'trace') return trace(l, a)
    if (tool === 'audit') return featureLookup(s, l, a)
    const dirty = s.current !== g.snapshot_id || (!!s.graph_version && s.graph_version !== g.graph_version)
    const basis = decisionBasis(s, g, t)
    if (dirty) {
      const copy = structuredClone(s)
      copy.seq++
      appendDelta(copy, l.json(s.graph_ref), g, t, 'unattributed', 'Preview only. No changes were saved.', null)
      Object.assign(s, {
        obligations: copy.obligations,
        changesets: copy.changesets,
        evidence: copy.evidence,
        reviews: copy.reviews,
        unsettled: copy.unsettled,
      })
    }
    refreshRisks(s)
    const opts = {
      dirty,
      strict: env.strict,
      witness: inspectWitness(l, s, env),
      integrity: tool === 'gate' ? l.audit().valid : l.checkedView(s.seq),
    }
    const gate = evaluate(s, g, t, opts)
    if (
      t &&
      (env.mode === 'inspect' ||
        (env.authenticated && !env.roles.includes('worker')) ||
        env.compatibility ||
        env.unsafeClock ||
        t.owner !== env.actor ||
        (t.writerBinding ?? null) !== env.writerBinding)
    )
      gate.completion_allowed = false
    gate.global_status = t ? evaluate(s, g, null, opts).status : gate.status
    if (env.compatibility) {
      gate.reasons.push('UPGRADE_REQUIRED')
      if (gate.status !== 'block') gate.status = 'unknown'
      if (gate.global_status !== 'block') gate.global_status = 'unknown'
      gate.completion_allowed = false
    }
    gate.basis_id = basis
    if (tool === 'gate' || tool === 'omissions') {
      const planned = distinct(
        Object.values(s.plans)
          .filter((x) => !t || x.task === t.task_id)
          .flatMap((x) => x.paths)
      )
      const actual = distinct(
        s.changesets.filter((x) => !t || x.task === t.task_id).flatMap((x) => x.initial.map((d) => d.path))
      )
      const view = digest([basis, s.seq, gate.status, gate.reasons, gate.counts, Boolean(a.compact)])
      ensure(!a.view || a.view === view, 'STALE_REVISION', 'The review scope changed. Read the first page again.')
      const compactItem = (item) => ({
        id: item.id,
        object: item.object,
        claim: item.claim,
        hard: item.hard,
        state: item.state,
        task: item.task,
        remaining_count: item.remaining?.length || 0,
        remaining_causes: (item.remaining || []).map((c) => ({
          id: c.id,
          type: c.type,
          root: c.root,
          via: c.via,
          distance: c.distance,
          hard: c.hard,
        })),
      })
      const compactEffect = (e) => ({
        path: e.path,
        hard: e.hard,
        distance: e.distance,
        root: e.root,
        via: e.via,
      })
      const gateBody = a.compact
        ? {
            ...gate,
            compact: true,
            required: (gate.required || []).map(compactItem),
            hints: (gate.hints || []).map((h) => ({
              id: h.id,
              object: h.object,
              claim: h.claim,
              state: h.state,
              remaining_count: h.remaining?.length || 0,
            })),
            effects: (gate.effects || []).map(compactEffect),
          }
        : gate
      return pageSections(
        {
          ...gateBody,
          view,
          verification_mode: 'full_content',
          source_checkpoint: s.origin?.checkpoint_id || null,
          task: t ? version(t) : null,
          unplanned: actual.filter((p) => !planned.includes(p)),
          planned_untouched: planned.filter((p) => !actual.includes(p)),
          protected: s.protected,
        },
        [
          'required',
          'hints',
          'failed_tests',
          'gaps',
          'effects',
          'open_risks',
          'unplanned',
          'planned_untouched',
          'protected',
          'outside_scope',
          'unsettled',
        ],
        a
      )
    }
    if (tool === 'resume' || packetRead || tool === 'handoff') {
      if (!t && Object.keys(s.tasks).length > 1) {
        return {
          selection_required: true,
          project_id: s.project_id,
          reason: 'Select a task_id by matching its goal.',
          tasks: Object.values(s.tasks).map((x) => ({ ...version(x), goal: x.goal, next: x.next })),
        }
      }
      const packet = resumePacket(env, s, t, snap, g, gate)
      if (tool === 'handoff') return checkPacket(a.packet, compactPacket(packet))
      return packetRead ? packetPage(packet, a) : compactPacket(packet)
    }
    ensure(false, 'UNKNOWN_TOOL', 'Unknown read action.')
  }

  function mutate(tool, a, s, snap, g, l, t, basis) {
    if (tool === 'source') return knowledgeMutate(s, a.action, a, env, g)
    if (tool === 'knowledge') {
      ensure(t, 'UNKNOWN_TASK', 'Select a task before writing knowledge.')
      ensure(a.action === 'propose' || a.basis === basis, 'STALE_REVISION', 'The knowledge basis changed.')
      if (a.action === 'compile') {
        const summary = describe(snap, g, s, t)
        return compileProjectKnowledge(s, summary.project, summary.sources, g, env)
      }
      return knowledgeMutate(s, a.action, { ...a, task_id: t.task_id }, env, g)
    }
    if (tool === 'knowledge_lint') return a.action === 'release' ? releasePreflight(s, g) : runKnowledgeLint(s, g)
    if (tool === 'seal') return requestWitness(s, a, env, l)
    if (tool === 'change') return prepareOrStage(s, t, a, env, snap, g, l, basis)
    if (tool === 'integrate') return queueCombination(s, a, snap, g, env, l)
    if (tool === 'audit' && a.action === 'import') return importLegacy(s, a, env, snap, l)
    if (tool === 'audit' && a.action === 'attest') return attest(s, l, env, a, g)
    if (tool === 'audit') return amend(l, s, t, a, env, g)
    if (tool === 'team') return teamChange(s, a, env, g)
    if (tool === 'assign') return assign(s, t, a, env, g)
    if (tool === 'review' && a.action === 'combination') return reviewCombined(s, a, snap, g, env, l)
    if (tool === 'review' && a.action === 'boundary') return boundaryReview(s, t, a, g, env, basis)
    if (tool === 'review') return review(s, t, a, env, g)
    if (tool === 'task' && a.action === 'create') return createTask(s, a, env, g)
    if (tool === 'task' && a.action === 'prune_expired') return pruneExpiredTasks(s, a, env)
    if (tool === 'claim') {
      ensure(t, 'UNKNOWN_TASK', 'Select a task to claim.')
      const view =
        a.action === 'takeover'
          ? resumePacket(env, s, t, snap, g, evaluate(s, g, t, { dirty: s.current !== g.snapshot_id }))
          : null
      return claim(s, t, a, env, view)
    }
    if (tool === 'handoff') {
      ensure(t, 'UNKNOWN_TASK', 'Select a task to hand off.')
      if (a.action !== 'withdraw')
        ensure(s.current === g.snapshot_id, 'STALE_REVISION', 'Record actual changes before handing off the task.')
      const view = resumePacket(env, s, t, snap, g, evaluate(s, g, t))
      return transfer(s, t, a, env, g, view, () =>
        checkpoint(l, snap, s, t, env, { reason: 'Checkpoint before handoff. ' + a.next })
      )
    }
    if (tool === 'checkpoint') {
      if (t) ensureWriter(t, a, env)
      const cp = checkpoint(l, snap, s, t, env, a)
      return cp
    }
    ensureWriter(t, a, env)
    if (tool === 'risk') {
      ensure(s.current === g.snapshot_id && a.basis === basis, 'STALE_REVISION', 'Record and verify current changes first.')
      const result = submitRisk(s, t, a, g, env, l)
      const publicInput = result.restricted ? { op_id: a.op_id, reason: 'Restricted issue status changed' } : a
      l.attach(
        makeRecord(s, t, { ...publicInput, feature_id: result.feature_id }, env, g, {
          type: 'security',
          stage: 'risk_update',
        })
      )
      return result
    }
    if (tool === 'changes') {
      if (['watch_start', 'watch_end'].includes(a.action)) {
        s.observations ??= {}
        if (a.action === 'watch_start')
          s.observations[a.session] = {
            session: a.session,
            task: t.task_id,
            actor: env.actor,
            started: utc(),
            max_poll_interval_ms: a.interval,
            continuous: false,
            status: 'open',
          }
        else Object.assign(s.observations[a.session], { end: utc(), status: 'closed' })
        return s.observations[a.session]
      }
      if (a.action === 'replay') {
        required(a.reason, 'reason')
        return { ...version(t), ...replayPropagation(s, t, l, a.batch_size) }
      }
      ensure(a.action === 'record', 'INVALID_INPUT', 'Use changes with record or replay.')
      const beforeGraph = l.json(s.graph_ref)
      const incomplete = snap.gaps.filter(
        (x) =>
          ['max_files', 'depth', 'unreadable_directory', 'unreadable_or_unstable'].includes(x.kind) ||
          (['size_limit', 'link_or_special', 'hardlink'].includes(x.kind) &&
            Object.hasOwn(beforeGraph.nodes, x.path) &&
            beforeGraph.nodes[x.path].scope === 'text')
      )
      ensure(
        !incomplete.length,
        'PARTIAL_INVENTORY',
        'Inventory is incomplete. The previous baseline was retained. Check gaps for access and capacity problems.',
        incomplete.slice(0, 20)
      )
      const c = appendDelta(s, beforeGraph, g, t, env.actor, required(a.reason, 'reason'), l, {
        budget: env.budget,
        isolate_git_drift: Boolean(a.isolate_git_drift),
        sync_git_commit: Boolean(a.sync_git_commit),
      })
      ensure(
        !c?.initial.some((x) => x.type === 'unobserved'),
        'PARTIAL_INVENTORY',
        'The file may still exist. No deletion was recorded.'
      )
      const before = s.checkpoints[s.current_checkpoint]
      let feature, after
      if (c) {
        after = checkpoint(l, snap, s, t, env, { reason: a.reason })
        s.current_checkpoint = after.checkpoint_id
        const kinds = distinct(c.initial.map((x) => x.type))
        const type =
          a.change_type ||
          (kinds.length === 1 && kinds[0] === 'deleted'
            ? 'delete'
            : kinds.length === 1 && kinds[0] === 'added'
              ? 'add'
              : 'modify')
        feature = updateFeature(
          s,
          t,
          a,
          type,
          c.initial.map((x) => x.path)
        )
        c.feature_id = feature.id
        c.before_checkpoint = before?.checkpoint_id || null
        c.after_checkpoint = after.checkpoint_id
        registerRetirements(s, t, c, beforeGraph, before, feature, l)
        l.attach(makeRecord(s, t, a, env, g, { feature, type, before, after, change: c, observed: true }))
        t.contributors = distinct([...t.contributors, env.actor])
        t.authorPeople = distinct([...(t.authorPeople || []), env.person])
        t.watch = distinct([...t.watch, ...c.initial.map((x) => x.path)])
        t.rev++
      }
      return {
        ...version(t),
        delta: c?.id || null,
        incomplete: !!c?.incomplete,
        feature_id: feature?.id || null,
        before_checkpoint: before?.checkpoint_id || null,
        after_checkpoint: after?.checkpoint_id || null,
        affected_count: c?.affected_count || 0,
        changes: c?.initial || [],
        pre_existing_git: c?.pre_existing_git || [],
        synced_git_commit: c?.synced_git_commit || [],
        transitions: c?.transitions || [],
        basis_id: decisionBasis(s, g, t),
      }
    }
    if (tool === 'plan') {
      ensure(a.action === 'save', 'INVALID_INPUT', 'Use plan with action save.')
      const q = impact(g, (a.paths || []).map(projectPath), { symbol: a.symbol })
      const plan = {
        id: id('plan'),
        task: t.task_id,
        at: utc(),
        reason: required(a.reason, 'reason'),
        symbol: a.symbol || null,
        paths: q.roots,
        snapshot_id: g.snapshot_id,
        predictions: q.downstream.map((r) => r.path),
      }
      s.plans[plan.id] = plan
      t.watch = distinct([...t.watch, ...plan.paths, ...plan.predictions])
      t.rev++
      return {
        ...version(t),
        plan_id: plan.id,
        predictions: plan.predictions,
        incomplete: q.incomplete,
        basis_id: decisionBasis(s, g, t),
      }
    }
    if (tool === 'evidence' || a.action === 'complete') {
      ensure(
        basis === a.basis && s.current === g.snapshot_id,
        'STALE_REVISION',
        'Review actual changes and use the current revision.'
      )
    }
    if (tool === 'evidence') {
      if (['pass', 'finish'].includes(a.action) && a.result !== 'fail')
        ensure(!s.unsettled.length, 'PENDING_REPLAY', 'Replay pending impact analysis first.')
      if (['start', 'finish', 'reissue'].includes(a.action))
        return { ...version(t), ...verificationJob(s, t, a, g, env), basis_id: decisionBasis(s, g, t) }
      const answer = recordProof(s, t, a, g, env.actor)
      confirmRetirement(s, t, a, answer, env, g, l)
      return { ...answer, ...version(t), basis_id: decisionBasis(s, g, t) }
    }
    if (tool === 'task') {
      const gate = evaluate(s, g, t, {
        dirty: s.current !== g.snapshot_id,
        strict: env.strict,
        integrity: l.audit().valid,
      })
      gate.basis_id = basis
      t.rev++
      const result = updateTask(s, t, a, env, gate, g)
      return { ...result, basis_id: decisionBasis(s, g, t) }
    }
    ensure(false, 'UNKNOWN_TOOL', 'Unsupported write action.')
  }
  function report(task_id) {
    assertRules(env)
    authorize(env, 'read', {}, false)
    const { snap, g } = current(true)
    const registered = stateExists()
    const l = registered ? connect() : null
    function build(s) {
      if (registered) assertProject(s, env, {}, false)
      const t = taskFor(s, { task_id }, true)
      const summary = describe(snap, g, s, t)
      const gate = registered
        ? query('gate', { task_id: t?.task_id, limit: 500 }, s, snap, g, l)
        : evaluate(s, g, null)
      if (!registered) {
        gate.status = 'unknown'
        gate.reasons.push('NOT_ENROLLED')
      }
      const paths = Object.values(g.nodes)
        .filter((n) => n.scope !== 'restricted')
        .map((n) => n.path)
      const available = new Set(paths)
      const edges = g.edges.filter((e) => available.has(e.from) && available.has(e.to))
      const history = l ? l.history({ after: Math.max(0, s.seq - 200), limit: 200 }).items : []
      const refusalInfo = l ? refusals(l.db, { limit: 500 }) : null
      const runtime_blind_spots = detectRuntimeBlindSpots(g, paths)
      const degIn = new Map(),
        degOut = new Map()
      for (const e of edges) {
        degIn.set(e.to, (degIn.get(e.to) || 0) + 1)
        degOut.set(e.from, (degOut.get(e.from) || 0) + 1)
      }
      const hubs = paths
        .filter((p) => {
          const inc = degIn.get(p) || 0
          const out = degOut.get(p) || 0
          return (inc >= 8 && out >= 8) || inc + out >= 22
        })
        .sort()
      const roi = {
        events_recorded: s.seq || 0,
        changesets_recorded: (s.changesets || []).length,
        cross_lang_contracts: edges.filter((e) => e.type === 'route' || e.type === 'contract').length,
        verified_evidence: Object.values(s.evidence || {}).filter(
          (e) => e.result === 'pass' && !e.revoked && !e.invalidated
        ).length,
        reopened_obligations: Object.values(s.obligations || {}).filter((o) => (o.generation || 1) > 1).length,
        rejections_blocked: refusalInfo?.total ?? refusalInfo?.items?.length ?? 0,
        runtime_blind_spot_files: distinct(runtime_blind_spots.map((x) => x.path)).length,
      }
      const requirements = Object.values(s.obligations).filter(
        (r) => (!t || r.task === t.task_id || r.task === s.project_id) && r.state !== 'closed'
      )
      return {
        title: path.basename(env.root),
        registered,
        exported_at: utc(),
        snapshot_id: g.snapshot_id,
        seq: s.seq,
        roi,
        hubs,
        runtime_blind_spots,
        project: summary.project,
        sources: summary.sources,
        inventory: inventory(snap),
        task: t
          ? {
              goal: t.goal,
              owner: t.owner,
              next: t.next,
              status: t.status,
              criteria: t.criteria,
              constraints: t.constraints,
              notes: t.notes,
              decisions: t.decisions,
              failures: t.failures,
            }
          : null,
        tasks: Object.values(s.tasks).map((x) => ({
          id: x.task_id,
          goal: x.goal,
          owner: x.owner,
          status: x.status,
          expired: Boolean(x.status === 'active' && x.until && x.until <= Date.now()),
        })),
        paths,
        edges: edges.map((x) => [x.to, x.from, x.provenance === 'inferred' ? 0 : 1, x.line, x.type]),
        tests: paths.filter((p) => g.nodes[p].test),
        gate: {
          status: gate.status,
          global: gate.global_status || gate.status,
          reasons: gate.reasons,
          counts: gate.counts,
          dirty: gate.dirty,
          risks: gate.open_risks.map((x) => ({ title: x.title, owner: x.owner, severity: x.severity })),
          oscillation: gate.oscillation,
        },
        gaps: g.gaps.map((x) => ({ kind: x.kind, path: x.path, line: x.line || null })),
        queue: requirements.map((o) => ({
          object: o.object,
          claim: o.claim,
          state: o.state,
          generation: o.generation,
          hard: o.hard,
          roots: distinct(o.remaining.map((c) => c.root)),
          remaining: o.remaining.length,
        })),
        history: history.reverse().map((x) => ({
          seq: x.seq,
          tool: x.tool,
          action: x.action,
          at: x.at,
          by: x.actor,
          op: x.op_id,
          reason: safeLabel(x.reason, 400),
          hash: x.event_digest,
          feature: x.feature_id,
        })),
        checkpoints: Object.values(s.checkpoints).map((cp) => ({
          at: cp.at,
          reason: cp.reason,
          files: cp.files,
          id: cp.checkpoint_id,
          gaps: cp.gaps.length,
          excluded: cp.excluded.length,
        })),
      }
    }
    if (l) return l.read(() => build(l.data()))
    return build({ ...emptyState(), ...space('preview', 'preview', env.root, env.policyHash) })
  }
  return {
    call,
    report,
    close() {
      db?.close()
      db = null
    },
    env,
  }
}
