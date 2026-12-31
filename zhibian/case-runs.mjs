import { distinct, ensure, digest } from './common.mjs'
import { invalidateReviews } from './tracking.mjs'

const definition = (path, name, line) => JSON.stringify([path, name, line])
export function addRun(s, p, g) {
  const t = s.tasks[p.task_id]
  ensure(
    t && p.snapshot_id === g.snapshot_id && s.current === g.snapshot_id,
    'STALE_REVISION',
    'A test receipt requires the current task and a recorded workspace snapshot.'
  )
  const recent = (s.test_runs ??= [])
  ensure(
    !recent.some((x) => x.issuer === p.issuer && x.run_id === p.run_id),
    'IDEMPOTENCY_CONFLICT',
    'Test run ID already used.'
  )
  const names = new Set()
  const results = p.results.map((x) => {
    const matches = g.symbols.filter(
      (sym) =>
        sym.type === 'test' && sym.path === x.path && sym.name === x.name && (!x.line || x.line === sym.line)
    )
    ensure(
      matches.length === 1 &&
        x.covered.every((k) => g.nodes[k]?.scope === 'text') &&
        (x.status !== 'skip' || x.covered.length === 0),
      'BAD_RECEIPT',
      'Match each case to a unique test definition in this source version. Skipped cases cannot claim coverage.'
    )
    const line = matches[0].line
    const key = definition(x.path, x.name, line)
    ensure(!names.has(key), 'BAD_RECEIPT', 'A receipt cannot list the same test twice.')
    names.add(key)
    return { ...x, line }
  })
  recent.push({ ...p, results, seq: s.seq })
  s.test_seq = s.seq
  invalidateReviews(s)
}
function current(p, g, s) {
  return (
    p.project_id === s.project_id &&
    p.workspace_id === s.workspace_id &&
    p.snapshot_id === g.snapshot_id &&
    Date.parse(p.issued_at) <= Date.now() &&
    Date.parse(p.expires_at) > Date.now()
  )
}
export function testIndex(s, graph, task) {
  const entries = new Map()
  for (const p of s.test_runs || []) {
    if (task && p.task_id !== task.task_id) continue
    const fresh = current(p, graph, s)
    for (const x of p.results) {
      const key = definition(x.path, x.name, x.line)
      if (!entries.has(key)) entries.set(key, [])
      entries.get(key).push({
        receipt_id: p.receipt_id,
        run_id: p.run_id,
        suite: p.suite,
        environment: p.environment,
        status: x.status,
        covered: x.covered,
        report_hash: p.report_hash,
        current: fresh,
        issuer: p.issuer,
      })
    }
  }
  return (x) => {
    const runs = entries.get(definition(x.path, x.name, x.line)) || []
    const applicable = runs.filter((r) => r.current && r.status !== 'skip')
    return {
      runs,
      executed: applicable.length > 0,
      covered: distinct(applicable.flatMap((r) => r.covered)),
      coverage_source: applicable.length ? 'attestor_claim' : null,
    }
  }
}
export function failedCases(s, g, task) {
  const failed = new Map()
  for (const p of s.test_runs || []) {
    if (task && p.task_id !== task.task_id) continue
    for (const x of p.results) {
      const key = digest([p.task_id, p.issuer, p.suite, p.environment, x.path, x.name, x.line])
      if (x.status === 'fail' || x.status === 'error') {
        failed.set(key, {
          key,
          receipt_id: p.receipt_id,
          task_id: p.task_id,
          path: x.path,
          name: x.name,
          line: x.line,
          environment: p.environment,
          suite: p.suite,
          at: p.issued_at,
        })
      } else if (
        x.status === 'pass' &&
        current(p, g, s) &&
        failed.has(key) &&
        Date.parse(p.issued_at) >= Date.parse(failed.get(key).at)
      ) {
        failed.delete(key)
      }
    }
  }
  return [...failed.values()]
}
