import fs from 'node:fs'
import { createPublicKey, verify } from 'node:crypto'
import { z } from 'zod'
import { addRun } from './case-runs.mjs'
import { canonical, canonicalPath, digest, ensure, fileAt, inside, required, sensitiveText } from './common.mjs'

const field = z
  .string()
  .regex(/^[a-zA-Z0-9._-]{1,160}$/)
  .refine((x) => !Object.hasOwn(Object.prototype, x))
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const config = z.strictObject({
  version: z.literal(1),
  directory: z.string().min(1),
  datasets: z.array(field).max(1000),
  issuers: z
    .array(
      z.strictObject({
        name: field,
        domain: field,
        key: z.string().max(16000),
        roles: z.array(z.enum(['checkpoint', 'replay', 'drill', 'build', 'deployment', 'tests'])).min(1),
      })
    )
    .min(1)
    .max(128),
})
const base = {
  version: z.literal(1),
  receipt_id: field,
  issuer: field,
  issued_at: z.string().datetime({ offset: true }),
  expires_at: z.string().datetime({ offset: true }),
  project_id: field,
  workspace_id: field,
  checkpoint_id: field,
  snapshot_id: sha,
  manifest: sha,
  proof_ref: z.string().regex(/^[a-zA-Z0-9._/-]{1,480}$/),
}
const data = { ...base, dataset: field, restore_id: field }
const schema = z.discriminatedUnion('type', [
  z.strictObject({
    ...base,
    type: z.literal('tests'),
    task_id: field,
    run_id: field,
    suite: field,
    environment: field,
    report_hash: sha,
    results: z
      .array(
        z.strictObject({
          path: z.string().min(1),
          name: z.string().min(1).max(500),
          line: cursor.optional(),
          status: z.enum(['pass', 'fail', 'error', 'skip']),
          covered: z.array(z.string().min(1)).max(500),
        })
      )
      .min(1)
      .max(500),
  }),
  z.strictObject({
    ...data,
    type: z.literal('checkpoint'),
    from_cursor: cursor,
    target_cursor: cursor,
    backup_hash: sha,
  }),
  z.strictObject({
    ...data,
    type: z.literal('replay'),
    previous: field,
    from_cursor: cursor,
    to_cursor: cursor,
    result_hash: sha,
  }),
  z.strictObject({
    ...data,
    type: z.literal('drill'),
    previous: field,
    cursor,
    result_hash: sha,
    integrity: z.boolean(),
    constraints: z.boolean(),
  }),
  z.strictObject({ ...base, type: z.literal('build'), release_id: field, artifact_hash: sha }),
  z.strictObject({
    ...base,
    type: z.literal('deployment'),
    build_id: field,
    environment: field,
    instance: field,
    loaded_hash: sha,
  }),
])
export function attestors(file, env) {
  if (!file) return null
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  const parsed = config.safeParse(JSON.parse(raw))
  ensure(env.authenticated && parsed.success, 'BAD_POLICY', '外部证明须启用凭据，并提供签发方规则')
  const defs = parsed.data
  const directory = canonicalPath(defs.directory)
  ensure(fs.statSync(directory).isDirectory(), 'BAD_POLICY', '证明目录无效')
  for (const dir of [env.root, env.state, env.sandbox, env.restore].filter(Boolean)) {
    ensure(
      !inside(dir, canonicalPath(file)) && !inside(dir, directory) && !inside(directory, dir),
      'OUT_OF_SCOPE',
      '签发方策略及回执目录必须由独立宿主管理'
    )
  }
  const authorities = new Map(),
    seen = new Set()
  for (const item of defs.issuers) {
    ensure(!item.key.includes('PRIVATE KEY'), 'BAD_POLICY', '只能配置公钥')
    const key = createPublicKey(item.key)
    const fp = digest(key.export({ format: 'der', type: 'spki' }))
    ensure(
      key.asymmetricKeyType === 'ed25519' && !authorities.has(item.name) && !seen.has(fp),
      'BAD_POLICY',
      '签发方编号和公钥必须唯一'
    )
    authorities.set(item.name, { ...item, key })
    seen.add(fp)
  }
  return { directory, authorities, datasets: defs.datasets, hash: digest(defs) }
}
function checked(raw, env, s, expected) {
  const receipt = JSON.parse(raw)
  const parsed = schema.safeParse(receipt.payload)
  ensure(parsed.success && typeof receipt.signature === 'string', 'BAD_RECEIPT', '外部证明格式无效')
  const p = parsed.data
  const authority = env.attestors.authorities.get(p.issuer)
  ensure(
    p.receipt_id === expected &&
      authority?.roles.includes(p.type) &&
      verify(null, Buffer.from(canonical(p)), authority.key, Buffer.from(receipt.signature, 'base64')),
    'BAD_RECEIPT',
    '签名、签发人或用途不匹配'
  )
  const cp = s.checkpoints[p.checkpoint_id]
  ensure(
    cp &&
      p.project_id === s.project_id &&
      p.workspace_id === s.workspace_id &&
      p.snapshot_id === cp.snapshot_id &&
      p.manifest === cp.manifest,
    'STALE_REVISION',
    '证明与当前项目的指定恢复点不一致'
  )
  return {
    ...p,
    domain: authority.domain,
    valid: Date.parse(p.issued_at) <= Date.now() && Date.parse(p.expires_at) > Date.now(),
  }
}
function stored(s, l, env, checkpoint) {
  ensure(env.attestors, 'NOT_CONFIGURED', '请配置工程外的签发方和回执目录')
  const rows = []
  for (const entry of Object.values(s.attestations || {}).sort((a, b) => a.seq - b.seq)) {
    if (entry.checkpoint !== checkpoint || entry.project !== s.project_id) continue
    rows.push(checked(l.get(entry.object).toString('utf8'), env, s, entry.id))
  }
  return rows
}
function dataStatus(rows, dataset) {
  const history = rows.filter((r) => r.dataset === dataset)
  const first = history.findLast((r) => r.type === 'checkpoint')
  if (!first) return { dataset, status: 'missing' }
  const selected = history.filter((r) => r.restore_id === first.restore_id)
  const last = selected.findLast((x) => x.type !== 'drill')
  const actual = last.to_cursor ?? first.from_cursor
  const hash = last.result_hash ?? first.backup_hash
  const drill = selected.findLast((x) => x.type === 'drill' && x.previous === last.receipt_id)
  const valid = selected.filter((x) => x.type !== 'drill').every((x) => x.valid)
  let status = 'replay_missing'
  if (!valid) status = 'expired'
  else if (actual === first.target_cursor) {
    if (!drill) status = 'drill_missing'
    else if (!drill.valid) status = 'expired'
    else status = drill.integrity && drill.constraints ? 'attested_in_scope' : 'drill_failed'
  }
  return {
    dataset,
    restore_id: first.restore_id,
    status,
    actual,
    hash,
    target: first.target_cursor,
    previous: last.receipt_id,
    provider_domains: [...new Set(selected.filter((x) => x.type !== 'drill').map((x) => x.domain))],
    drill_id: drill?.receipt_id || null,
  }
}
function requireSequence(p, history, env) {
  if (p.type === 'build') return
  if (p.type === 'deployment') {
    const build = history.find((r) => r.type === 'build' && r.receipt_id === p.build_id)
    ensure(build?.valid && build.domain !== p.domain, 'BAD_RECEIPT', '缺少同一检查点的独立构建证明')
    ensure(Date.parse(p.issued_at) >= Date.parse(build.issued_at), 'DISCONTINUITY', '部署证明早于构建')
    return
  }
  ensure(env.attestors.datasets.includes(p.dataset), 'BAD_RECEIPT', '未声明的数据集')
  if (p.type === 'checkpoint') {
    ensure(
      p.from_cursor <= p.target_cursor &&
        !history.some((x) => x.dataset === p.dataset && x.restore_id === p.restore_id),
      'DISCONTINUITY',
      '重复恢复点或增量位置不合法'
    )
    return
  }
  const data = dataStatus(history, p.dataset)
  ensure(
    data.previous === p.previous && data.restore_id === p.restore_id && data.status !== 'expired',
    'DISCONTINUITY',
    '增量区间必须承接同一个有效的一致性点'
  )
  if (p.type === 'replay') {
    ensure(
      p.from_cursor === data.actual && p.to_cursor > p.from_cursor && p.to_cursor <= data.target,
      'DISCONTINUITY',
      '增量存在缺口、重叠或越界'
    )
  } else {
    ensure(
      p.cursor === data.actual && p.cursor === data.target && p.result_hash === data.hash,
      'INTEGRITY',
      '恢复演练的终点或结果摘要不匹配'
    )
    ensure(!data.provider_domains.includes(p.domain), 'BAD_RECEIPT', '演练需独立于备份与增量签发方')
  }
}
export function attest(s, l, env, a, g) {
  ensure(env.attestors && env.admin, 'ACCESS_DENIED', '须启用外部证明并使用协调者凭据')
  const id = required(a.receipt_id, 'receipt_id')
  required(a.reason, 'reason')
  ensure(
    field.safeParse(id).success && canonicalPath(env.attestors.directory) === env.attestors.directory,
    'BAD_RECEIPT',
    '回执编号或目录无效'
  )
  const file = fileAt(env.attestors.directory, id + '.json')
  const st = fs.lstatSync(file)
  ensure(st.isFile() && st.nlink === 1 && st.size <= 65536, 'BAD_RECEIPT', '回执非普通小文件')
  const raw = fs.readFileSync(file)
  ensure(!sensitiveText(raw.toString('utf8')), 'SENSITIVE_DATA', '回执中不得存入凭据或敏感业务内容')
  const p = checked(raw.toString('utf8'), env, s, id)
  ensure(p.valid, 'BAD_RECEIPT', '回执尚未生效或已过期')
  s.attestations ??= {}
  const existing = s.attestations[id]
  if (existing) {
    ensure(existing.object === digest(raw), 'IDEMPOTENCY_CONFLICT', '同一回执编号不能替换材料')
    return { receipt_id: id, already_recorded: true }
  }
  const rows = stored(s, l, env, p.checkpoint_id)
  if (p.type === 'tests') addRun(s, p, g)
  else requireSequence(p, rows, env)
  s.attestations[id] = {
    id,
    object: l.put(raw),
    project: s.project_id,
    checkpoint: p.checkpoint_id,
    seq: s.seq,
  }
  return {
    receipt_id: id,
    checkpoint_id: p.checkpoint_id,
    task_id: p.task_id || null,
    kind: p.type,
    issuer: p.issuer,
    production_permitted: false,
  }
}
export function assurance(s, l, env, g, a) {
  const cp = s.checkpoints[a.checkpoint_id || s.current_checkpoint]
  ensure(cp, 'UNKNOWN_CHECKPOINT', '请选择恢复点')
  const rows = stored(s, l, env, cp.checkpoint_id)
  const data = env.attestors.datasets.map((name) => dataStatus(rows, name))
  const outputs = rows.filter((r) => r.type === 'build')
  const deployments = rows
    .filter((r) => r.type === 'deployment')
    .map((d) => {
      const build = outputs.find((b) => b.receipt_id === d.build_id)
      const status =
        !build?.valid || !d.valid
          ? 'expired'
          : build.artifact_hash === d.loaded_hash
            ? 'attested_match'
            : 'different_artifact'
      return { ...d, status }
    })
  const builds = outputs.map((b) => ({
    ...b,
    status: !b.valid
      ? 'expired'
      : deployments.some((d) => d.build_id === b.receipt_id)
        ? 'observations_present'
        : 'build_only',
  }))
  return {
    checkpoint_id: cp.checkpoint_id,
    snapshot: cp.snapshot_id,
    current_workspace: g.snapshot_id === cp.snapshot_id,
    data,
    builds,
    deployments,
    joint_point:
      data.length && data.every((r) => r.status === 'attested_in_scope') ? 'attested_in_scope' : 'unverified',
    checked_receipts: rows.map((r) => r.receipt_id),
    production_permitted: false,
  }
}
